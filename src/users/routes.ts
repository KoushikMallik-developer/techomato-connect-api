import type { FastifyInstance } from "fastify";
import { requireUser } from "../auth/guard.js";
import { userColumns, type User } from "../auth/sessions.js";
import { publish } from "../live/publish.js";
import { setManualAway } from "../live/presence.js";
import { removeFromAllHuddles } from "../huddles/routes.js";
import { EMOJI } from "../messages/extras.js";

const time = { type: ["string", "null"], format: "date-time" };
const profileSchema = {
  body: {
    type: "object",
    additionalProperties: false,
    properties: {
      displayName: { type: "string", maxLength: 80 },
      title: { type: "string", maxLength: 100 },
      statusText: { type: "string", maxLength: 100 },
      statusEmoji: { type: ["string", "null"], maxLength: 16 },
      statusExpiresAt: time,
      awayManual: { type: "boolean" },
      pausedUntil: time,
    },
  },
};
type Profile = {
  displayName?: string; title?: string; statusText?: string; statusEmoji?: string | null;
  statusExpiresAt?: string | null; awayManual?: boolean; pausedUntil?: string | null;
};
const COLUMNS: Record<keyof Profile, string> = {
  displayName: "display_name", title: "title", statusText: "status_text", statusEmoji: "status_emoji",
  statusExpiresAt: "status_expires_at", awayManual: "away_manual", pausedUntil: "paused_until",
};

/** Re-reads someone's profile, tells everyone, and returns it as /me does. */
export async function profileChanged(app: FastifyInstance, me: { id: number; isAdmin: boolean }) {
  const { rows } = await app.db.query<User>(`SELECT ${userColumns} FROM users u WHERE u.id = $1`, [me.id]);
  await publish(app, null, { type: "user.updated", user: rows[0] });
  return { ...rows[0], isAdmin: me.isAdmin };
}

export async function userRoutes(app: FastifyInstance) {
  const { db } = app;

  app.get("/users", { preHandler: requireUser }, async () => {
    const { rows } = await db.query<User>(`SELECT ${userColumns} FROM users u ORDER BY lower(u.display_name), u.id`);
    return rows;
  });

  app.patch<{ Body: Profile }>(
    "/me",
    { preHandler: requireUser, schema: profileSchema },
    async (req, reply) => {
      // Only the fields sent change; an empty text or null clears one (the name excepted).
      const b: Record<string, unknown> = { ...req.body };
      for (const k of ["displayName", "title", "statusText", "statusEmoji"]) if (typeof b[k] === "string") b[k] = (b[k] as string).trim() || null;
      if ("displayName" in b && !b.displayName) return reply.code(400).send({ error: "Name is required" });
      if (typeof b.statusEmoji === "string" && !EMOJI.test(b.statusEmoji)) return reply.code(400).send({ error: "Pick one emoji for your status" });
      const vals: unknown[] = [req.user.id];
      const sets = (Object.keys(COLUMNS) as (keyof Profile)[]).filter((k) => k in b).map((k) => {
        vals.push(b[k]);
        return `${COLUMNS[k]} = $${vals.length}`;
      });
      if (sets.length) await db.query(`UPDATE users SET ${sets.join(", ")} WHERE id = $1`, vals);
      if (typeof req.body.awayManual === "boolean") await setManualAway(app, req.user.id, req.body.awayManual);
      return profileChanged(app, req.user);
    },
  );

  for (const action of ["deactivate", "reactivate"] as const) {
    app.post<{ Params: { id: string } }>(`/admin/users/:id/${action}`, { preHandler: requireUser }, async (req, reply) => {
      if (!req.user.isAdmin) return reply.code(403).send({ error: "Admins only" });
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id < 1 || id > 2_000_000_000) return reply.code(404).send({ error: "User not found" });
      if (action === "deactivate" && id === req.user.id) return reply.code(400).send({ error: "You cannot deactivate yourself" });
      const { rows } = await db.query<User>(
        `UPDATE users u SET deactivated_at = ${action === "deactivate" ? "now()" : "NULL"} WHERE u.id = $1 RETURNING ${userColumns}`,
        [id],
      );
      if (!rows[0]) return reply.code(404).send({ error: "User not found" });
      if (action === "deactivate") {
        await db.query("DELETE FROM sessions WHERE user_id = $1", [id]);
        await publish(app, null, { type: "user.deactivated", userId: id });
        await removeFromAllHuddles(app, id); // the call server keeps a joined person connected until removed
      }
      return rows[0];
    });
  }
}
