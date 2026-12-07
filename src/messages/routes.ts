import type { FastifyInstance, FastifyReply } from "fastify";
import { requireUser } from "../auth/guard.js";
import { publish } from "../live/publish.js";
import { canRead, requireMember } from "../conversations/access.js";

export type Message = {
  id: number;
  conversationId: number;
  userId: number;
  body: string;
  createdAt: string;
  editedAt: string | null;
  deletedAt: string | null;
  clientId: string | null;
};

const cols = `id::int AS id, conversation_id::int AS "conversationId", user_id::int AS "userId",
  CASE WHEN deleted_at IS NULL THEN body ELSE '' END AS body, created_at AS "createdAt",
  edited_at AS "editedAt", deleted_at AS "deletedAt", client_id AS "clientId"`;

const id = { type: "integer", minimum: 1 };
const idParams = { type: "object", properties: { id }, required: ["id"] };
const bodySchema = (extra: object = {}, required = ["body"]) => ({
  type: "object", required, additionalProperties: false, properties: { body: { type: "string", maxLength: 10000 }, ...extra },
});
const BAD_BODY = { error: "Message must be 1 to 10,000 characters" };
const ARCHIVED = { error: "This channel is archived" };
const validBody = (s: string) => s.trim().length >= 1; // the schema caps the raw length at 10,000

export async function messageRoutes(app: FastifyInstance) {
  const { db } = app;

  const archived = async (conversationId: number) =>
    (await db.query("SELECT 1 FROM conversations WHERE id = $1 AND archived_at IS NOT NULL", [conversationId])).rowCount === 1;
  const find = async (messageId: number) =>
    (await db.query<Message>(`SELECT ${cols} FROM messages WHERE id = $1`, [messageId])).rows[0];
  const advanceRead = (conversationId: number, userId: number, upTo: number) =>
    db.query(
      "UPDATE members SET last_read_id = GREATEST(last_read_id, $3) WHERE conversation_id = $1 AND user_id = $2 RETURNING last_read_id::int AS \"lastReadId\"",
      [conversationId, userId, upTo],
    );

  app.get<{ Params: { id: number }; Querystring: { before?: number; after?: number; limit: number } }>(
    "/conversations/:id/messages",
    {
      preHandler: [requireUser, requireMember],
      schema: {
        params: idParams,
        querystring: {
          type: "object",
          properties: { before: id, after: id, limit: { type: "integer", minimum: 1, maximum: 100, default: 50 } },
        },
      },
    },
    async (req) => {
      const { before, after, limit } = req.query;
      const { rows } = await db.query<Message>(
        // Newest page below `before` (or newest overall) is read descending then flipped; `after` reads ascending.
        `SELECT * FROM (SELECT ${cols} FROM messages WHERE conversation_id = $1
           AND ($2::bigint IS NULL OR id < $2) AND ($3::bigint IS NULL OR id > $3)
           ORDER BY CASE WHEN $3::bigint IS NULL THEN id END DESC, id ASC LIMIT $4) page ORDER BY id`,
        [req.params.id, before ?? null, after ?? null, limit],
      );
      return rows;
    },
  );

  app.post<{ Params: { id: number }; Body: { body: string; clientId: string } }>(
    "/conversations/:id/messages",
    {
      preHandler: [requireUser, requireMember],
      schema: { params: idParams, body: bodySchema({ clientId: { type: "string", format: "uuid" } }, ["body", "clientId"]) },
    },
    async (req, reply) => {
      const body = req.body.body; // stored as typed; only the not-empty rule looks at the trimmed text
      if (!validBody(body)) return reply.code(400).send(BAD_BODY);
      const conversationId = req.params.id;
      if (await archived(conversationId)) return reply.code(403).send(ARCHIVED);
      // Insert and read marker commit together; the event goes out after commit.
      const client = await db.connect();
      let messageId: number, created: boolean;
      try {
        await client.query("BEGIN");
        const ins = await client.query<{ id: number }>(
          `INSERT INTO messages (conversation_id, user_id, body, client_id) VALUES ($1, $2, $3, $4)
           ON CONFLICT (conversation_id, user_id, client_id) DO NOTHING RETURNING id::int AS id`,
          [conversationId, req.user.id, body, req.body.clientId],
        );
        created = ins.rowCount === 1;
        messageId = created
          ? ins.rows[0].id
          : (await client.query(
              "SELECT id::int AS id FROM messages WHERE conversation_id = $1 AND user_id = $2 AND client_id = $3",
              [conversationId, req.user.id, req.body.clientId],
            )).rows[0].id;
        // A replay repairs a half-finished first attempt too (GREATEST makes it idempotent).
        await client.query(
          "UPDATE members SET last_read_id = GREATEST(last_read_id, $3) WHERE conversation_id = $1 AND user_id = $2",
          [conversationId, req.user.id, messageId],
        );
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      } finally {
        client.release();
      }
      const message = await find(messageId);
      // Replays publish again so a retry after a crash still delivers; clients dedupe by id.
      await publish(app, conversationId, { type: "message.created", message });
      return reply.code(created ? 201 : 200).send(message);
    },
  );

  /** Shared by PATCH and DELETE: the message must exist, be live, and be in a conversation the caller belongs to. */
  const load = async (messageId: number, userId: number, reply: FastifyReply) => {
    const m = await find(messageId);
    if (!m || m.deletedAt || !(await canRead(db, userId, m.conversationId))) {
      reply.code(404).send({ error: "Not found" });
      return null;
    }
    return m;
  };

  app.patch<{ Params: { id: number }; Body: { body: string } }>(
    "/messages/:id",
    { preHandler: requireUser, schema: { params: idParams, body: bodySchema() } },
    async (req, reply) => {
      const m = await load(req.params.id, req.user.id, reply);
      if (!m) return;
      if (m.userId !== req.user.id) return reply.code(403).send({ error: "Only the author can edit a message" });
      const body = req.body.body;
      if (!validBody(body)) return reply.code(400).send(BAD_BODY);
      if (await archived(m.conversationId)) return reply.code(403).send(ARCHIVED);
      await db.query("UPDATE messages SET body = $2, edited_at = now() WHERE id = $1", [m.id, body]);
      const message = await find(m.id);
      await publish(app, m.conversationId, { type: "message.updated", message });
      return message;
    },
  );

  app.delete<{ Params: { id: number } }>(
    "/messages/:id",
    { preHandler: requireUser, schema: { params: idParams } },
    async (req, reply) => {
      const m = await load(req.params.id, req.user.id, reply);
      if (!m) return;
      if (m.userId !== req.user.id && !req.user.isAdmin) return reply.code(403).send({ error: "Only the author or an admin can delete a message" });
      await db.query("UPDATE messages SET deleted_at = now(), body = '' WHERE id = $1", [m.id]);
      const message = await find(m.id);
      await publish(app, m.conversationId, { type: "message.deleted", message });
      return message;
    },
  );

  app.post<{ Params: { id: number }; Body: { lastReadId: number } }>(
    "/conversations/:id/read",
    {
      preHandler: [requireUser, requireMember],
      schema: {
        params: idParams,
        body: { type: "object", required: ["lastReadId"], additionalProperties: false, properties: { lastReadId: id } },
      },
    },
    async (req) => {
      const { rows } = await advanceRead(req.params.id, req.user.id, req.body.lastReadId);
      const { lastReadId } = rows[0];
      // Only the reader's own sessions need this: conversationId null plus userId lets Task 7 route it to them.
      await publish(app, null, { type: "read", conversationId: req.params.id, lastReadId, userId: req.user.id });
      return { conversationId: req.params.id, lastReadId };
    },
  );
}
