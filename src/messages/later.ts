import type { FastifyInstance, FastifyReply } from "fastify";
import { requireUser } from "../auth/guard.js";
import { canRead, requireMember } from "../conversations/access.js";
import { publish } from "../live/publish.js";
import { findMessage, messageCols } from "./query.js";
import type { PostInput } from "./routes.js";

type Post = (user: { id: number }, conversationId: number, input: PostInput) => Promise<{ code: number; body: unknown }>;
type Scheduled = { id: number; userId: number; conversationId: number; parentId: number | null; body: string; clientId: string };

const id = { type: "integer", minimum: 1 };
const idParams = { type: "object", required: ["id"], properties: { id } };
const at = { type: "string", format: "date-time" };
const MAX_AHEAD_MS = 120 * 86_400_000;
const NOT_FOUND = { error: "Not found" };
const BAD_TIME = { error: "Pick a time in the next 120 days" };
// A scheduled message as the sender needs it.
const row = `SELECT id::int AS id, user_id::int AS "userId", conversation_id::int AS "conversationId", parent_id::int AS "parentId", body, client_id AS "clientId"
  FROM scheduled_messages`;
const cols = `s.id::int AS id, s.conversation_id::int AS "conversationId", s.parent_id::int AS "parentId", s.body,
  s.send_at AS "sendAt", s.error, s.created_at AS "createdAt"`;

/** A time from now (a minute's clock difference allowed) to 120 days ahead. */
const okTime = (iso: string) => {
  const t = Date.parse(iso);
  return t > Date.now() - 60_000 && t < Date.now() + MAX_AHEAD_MS;
};

/** Scheduled messages and reminders: things that happen later, run by one timer on one instance at a time. */
export async function laterRoutes(app: FastifyInstance, post: Post) {
  const { db, redis } = app;
  const changed = (userId: number) => publish(app, null, { type: "scheduled.changed", to: [userId] });

  /** Sends one scheduled message as its author; a send that can never work keeps the row with the reason. */
  const sendOne = async (s: Scheduled) => {
    const member = (await db.query(
      "SELECT 1 FROM members m JOIN users u ON u.id = m.user_id WHERE m.conversation_id = $1 AND m.user_id = $2 AND u.deactivated_at IS NULL",
      [s.conversationId, s.userId],
    )).rowCount;
    const r = member
      ? await post({ id: s.userId }, s.conversationId, { body: s.body, clientId: s.clientId, parentId: s.parentId ?? undefined })
      : { code: 403, body: { error: "You're no longer in this conversation" } };
    if (r.code < 300) await db.query("DELETE FROM scheduled_messages WHERE id = $1", [s.id]);
    else if (r.code < 500) await db.query("UPDATE scheduled_messages SET error = $2 WHERE id = $1", [s.id, (r.body as { error?: string }).error ?? "Could not send"]);
    await changed(s.userId);
    return r;
  };

  const runDue = async () => {
    const { rows } = await db.query<Scheduled>(
      `${row} WHERE error IS NULL AND send_at <= now() ORDER BY send_at LIMIT 100`,
    );
    for (const s of rows) await sendOne(s).catch((err) => app.log.error({ err }, "scheduled send failed"));
    // Marking done and reading the due rows is one statement, so a reminder fires once even if two runs overlap.
    const due = await db.query<{ id: number; userId: number; messageId: number; remindAt: string; doneAt: string }>(
      `UPDATE reminders SET done_at = now() WHERE id IN (SELECT id FROM reminders WHERE done_at IS NULL AND remind_at <= now() ORDER BY remind_at LIMIT 500)
       RETURNING id::int AS id, user_id::int AS "userId", message_id::int AS "messageId", remind_at AS "remindAt", done_at AS "doneAt"`,
    );
    for (const r of due.rows) {
      const message = await findMessage(db, r.messageId);
      if (!message || message.deletedAt || !(await canRead(db, r.userId, message.conversationId))) continue;
      await publish(app, null, { type: "reminder", to: [r.userId], reminder: { id: r.id, remindAt: r.remindAt, doneAt: r.doneAt, message } });
    }
  };

  const every = app.config.laterMs ?? 30_000;
  const timer = setInterval(async () => {
    try {
      if (await redis.set("later-lock", "1", "PX", Math.max(every - 100, 100), "NX")) await runDue();
    } catch (err) {
      app.log.error(err);
    }
  }, every);
  timer.unref();
  app.addHook("onClose", async () => clearInterval(timer));

  // ---- scheduled messages
  const mine = async (scheduledId: number, userId: number, reply: FastifyReply) => {
    const s = (await db.query<Scheduled>(
      `${row} WHERE id = $1 AND user_id = $2`,
      [scheduledId, userId],
    )).rows[0];
    if (!s) reply.code(404).send(NOT_FOUND);
    return s;
  };

  app.get("/scheduled", { preHandler: requireUser }, async (req) =>
    (await db.query(`SELECT ${cols} FROM scheduled_messages s WHERE s.user_id = $1 ORDER BY s.send_at, s.id`, [req.user.id])).rows);

  app.post<{ Params: { id: number }; Body: { body: string; sendAt: string; parentId?: number } }>(
    "/conversations/:id/scheduled",
    {
      preHandler: [requireUser, requireMember],
      schema: {
        params: idParams,
        body: { type: "object", required: ["body", "sendAt"], additionalProperties: false, properties: { body: { type: "string", maxLength: 10000 }, sendAt: at, parentId: id } },
      },
    },
    async (req, reply) => {
      const { body, sendAt, parentId } = req.body;
      if (!body.trim()) return reply.code(400).send({ error: "Message must be 1 to 10,000 characters" });
      if (!okTime(sendAt)) return reply.code(400).send(BAD_TIME);
      if (parentId !== undefined) {
        const ok = (await db.query("SELECT 1 FROM messages WHERE id = $1 AND conversation_id = $2 AND parent_id IS NULL AND deleted_at IS NULL", [parentId, req.params.id])).rowCount;
        if (!ok) return reply.code(400).send({ error: "You can reply only to a message in this conversation" });
      }
      const { rows } = await db.query(
        `INSERT INTO scheduled_messages AS s (user_id, conversation_id, parent_id, body, send_at) VALUES ($1, $2, $3, $4, $5) RETURNING ${cols}`,
        [req.user.id, req.params.id, parentId ?? null, body, sendAt],
      );
      await changed(req.user.id);
      return reply.code(201).send(rows[0]);
    },
  );

  app.patch<{ Params: { id: number }; Body: { body?: string; sendAt?: string } }>(
    "/scheduled/:id",
    {
      preHandler: requireUser,
      schema: { params: idParams, body: { type: "object", minProperties: 1, additionalProperties: false, properties: { body: { type: "string", maxLength: 10000 }, sendAt: at } } },
    },
    async (req, reply) => {
      if (!(await mine(req.params.id, req.user.id, reply))) return;
      if (req.body.body !== undefined && !req.body.body.trim()) return reply.code(400).send({ error: "Message must be 1 to 10,000 characters" });
      if (req.body.sendAt !== undefined && !okTime(req.body.sendAt)) return reply.code(400).send(BAD_TIME);
      const { rows } = await db.query(
        `UPDATE scheduled_messages s SET body = coalesce($2, body), send_at = coalesce($3, send_at), error = NULL WHERE id = $1 RETURNING ${cols}`,
        [req.params.id, req.body.body ?? null, req.body.sendAt ?? null],
      );
      await changed(req.user.id);
      return rows[0];
    },
  );

  app.delete<{ Params: { id: number } }>("/scheduled/:id", { preHandler: requireUser, schema: { params: idParams } }, async (req, reply) => {
    if (!(await mine(req.params.id, req.user.id, reply))) return;
    await db.query("DELETE FROM scheduled_messages WHERE id = $1", [req.params.id]);
    await changed(req.user.id);
    return reply.code(204).send();
  });

  app.post<{ Params: { id: number } }>("/scheduled/:id/send", { preHandler: requireUser, schema: { params: idParams } }, async (req, reply) => {
    const s = await mine(req.params.id, req.user.id, reply);
    if (!s) return;
    const r = await sendOne(s);
    return reply.code(r.code).send(r.body);
  });

  // ---- reminders
  app.get("/reminders", { preHandler: requireUser }, async (req) =>
    (await db.query(
      `SELECT r.id::int AS id, r.remind_at AS "remindAt", r.done_at AS "doneAt", row_to_json(x) AS message
       FROM reminders r JOIN members me ON me.user_id = r.user_id
       CROSS JOIN LATERAL (SELECT ${messageCols} FROM messages m WHERE m.id = r.message_id AND m.deleted_at IS NULL) x
       WHERE r.user_id = $1 AND me.conversation_id = x."conversationId" AND (r.done_at IS NULL OR r.done_at > now() - interval '7 days')
       ORDER BY coalesce(r.done_at, r.remind_at) DESC LIMIT 200`,
      [req.user.id],
    )).rows);

  app.post<{ Params: { id: number }; Body: { at: string } }>(
    "/messages/:id/remind",
    { preHandler: requireUser, schema: { params: idParams, body: { type: "object", required: ["at"], additionalProperties: false, properties: { at } } } },
    async (req, reply) => {
      const m = await findMessage(db, req.params.id);
      if (!m || m.deletedAt || !(await canRead(db, req.user.id, m.conversationId))) return reply.code(404).send(NOT_FOUND);
      if (!okTime(req.body.at)) return reply.code(400).send(BAD_TIME);
      const { rows } = await db.query(
        `INSERT INTO reminders (user_id, message_id, remind_at) VALUES ($1, $2, $3) RETURNING id::int AS id, remind_at AS "remindAt", done_at AS "doneAt"`,
        [req.user.id, m.id, req.body.at],
      );
      return reply.code(201).send({ ...rows[0], message: m });
    },
  );

  app.delete<{ Params: { id: number } }>("/reminders/:id", { preHandler: requireUser, schema: { params: idParams } }, async (req, reply) => {
    const { rowCount } = await db.query("DELETE FROM reminders WHERE id = $1 AND user_id = $2", [req.params.id, req.user.id]);
    return rowCount ? reply.code(204).send() : reply.code(404).send(NOT_FOUND);
  });
}
