import type { FastifyInstance } from "fastify";
import { requireUser } from "../auth/guard.js";
import { userColumns, type User } from "../auth/sessions.js";
import { publish } from "../live/publish.js";

const profileSchema = {
  body: {
    type: "object",
    additionalProperties: false,
    properties: {
      displayName: { type: "string", maxLength: 80 },
      title: { type: "string", maxLength: 100 },
      statusText: { type: "string", maxLength: 100 },
    },
  },
};

export async function userRoutes(app: FastifyInstance) {
  const { db } = app;

  app.get("/users", { preHandler: requireUser }, async () => {
    const { rows } = await db.query<User>(`SELECT ${userColumns} FROM users u ORDER BY lower(u.display_name), u.id`);
    return rows;
  });

  app.patch<{ Body: { displayName?: string; title?: string; statusText?: string } }>(
    "/me",
    { preHandler: requireUser, schema: profileSchema },
    async (req, reply) => {
      // Length is checked after trim, so "  x…" padding cannot sneak past the schema's raw limit.
      const b = req.body;
      const name = b.displayName?.trim();
      const title = b.title?.trim();
      const status = b.statusText?.trim();
      if (name !== undefined && !name) return reply.code(400).send({ error: "Name is required" });
      await db.query(
        `UPDATE users SET display_name = COALESCE($2, display_name), title = COALESCE($3, title), status_text = COALESCE($4, status_text) WHERE id = $1`,
        [req.user.id, name ?? null, title ?? null, status ?? null],
      );
      const { rows } = await db.query<User>(`SELECT ${userColumns} FROM users u WHERE u.id = $1`, [req.user.id]);
      return { ...rows[0], isAdmin: req.user.isAdmin };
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
      }
      return rows[0];
    });
  }
}
