import type { FastifyInstance, FastifyReply } from "fastify";
import type pg from "pg";
import { requireUser } from "../auth/guard.js";
import { publish } from "../live/publish.js";
import { canRead, requireMember } from "../conversations/access.js";
import { resolveMentions } from "../mentions.js";
import { findMessage, inChannel, messageCols, type Message } from "./query.js";
import { storage } from "../files/storage.js";
import { getConversation } from "../conversations/routes.js";
import { firstUrl, schedulePreview } from "./previews.js";
import { laterRoutes } from "./later.js";
import { startRetention } from "./retention.js";

export type { Message } from "./query.js";

const id = { type: "integer", minimum: 1 };
const idParams = { type: "object", properties: { id }, required: ["id"] };
const bodySchema = (extra: object = {}, required = ["body"]) => ({
  type: "object", required, additionalProperties: false, properties: { body: { type: "string", maxLength: 10000 }, ...extra },
});
const BAD_BODY = { error: "Message must be 1 to 10,000 characters" };
const ARCHIVED = { error: "This channel is archived" };
const validBody = (s: string, files = 0) => s.trim().length >= 1 || files > 0; // the schema caps the raw length at 10,000
class BadFiles extends Error {}
export type PostInput = { body: string; clientId: string; parentId?: number; alsoInChannel?: boolean; fileIds?: number[] };

export async function messageRoutes(app: FastifyInstance) {
  const { db } = app;

  const archived = async (conversationId: number) =>
    (await db.query("SELECT 1 FROM conversations WHERE id = $1 AND archived_at IS NOT NULL", [conversationId])).rowCount === 1;
  const find = async (messageId: number) => (await findMessage(db, messageId))!;
  /** Mentions not yet recorded for this message; returns the people newly mentioned. */
  const recordMentions = async (q: pg.Pool | pg.PoolClient, message: { id: number; conversationId: number }, people: number[]) =>
    people.length
      ? (await q.query<{ id: number }>(
          "INSERT INTO mentions (message_id, user_id, conversation_id) SELECT $1, unnest($2::bigint[]), $3 ON CONFLICT DO NOTHING RETURNING user_id::int AS id",
          [message.id, people, message.conversationId],
        )).rows.map((r) => r.id)
      : [];
  const notifyMentioned = async (to: number[], message: Message) => {
    if (to.length) await publish(app, null, { type: "mention", to, message });
  };
  const advanceRead = (conversationId: number, userId: number, upTo: number) =>
    db.query(
      "UPDATE members SET last_read_id = GREATEST(last_read_id, $3) WHERE conversation_id = $1 AND user_id = $2 RETURNING last_read_id::int AS \"lastReadId\"",
      [conversationId, userId, upTo],
    );

  /** Posts a message as `user` (also used by scheduled sends); returns the HTTP status and reply body. */
  const postMessage = async (user: { id: number }, conversationId: number, input: PostInput): Promise<{ code: number; body: unknown }> => {
    const body = input.body; // stored as typed; only the not-empty rule looks at the trimmed text
    const fileIds = [...new Set(input.fileIds ?? [])];
    if (!validBody(body, fileIds.length)) return { code: 400, body: BAD_BODY };
    const parentId = input.parentId ?? null;
    const alsoInChannel = parentId !== null && input.alsoInChannel === true;
    if (await archived(conversationId)) return { code: 403, body: ARCHIVED };
    let parentAuthor: number | null = null;
    if (parentId !== null) {
      const p = (await db.query<{ c: number; u: number; top: boolean; gone: boolean }>(
        "SELECT conversation_id::int AS c, user_id::int AS u, parent_id IS NULL AS top, deleted_at IS NOT NULL AS gone FROM messages WHERE id = $1",
        [parentId],
      )).rows[0];
      if (!p || p.c !== conversationId || !p.top || p.gone) return { code: 400, body: { error: "You can reply only to a message in this conversation" } };
      parentAuthor = p.u;
    }
    const mentioned = await resolveMentions(app, db, conversationId, body, user.id);
    // Insert and read marker commit together; the event goes out after commit.
    const client = await db.connect();
    let messageId: number, created: boolean, newlyMentioned: number[] = [];
    try {
      await client.query("BEGIN");
      const ins = await client.query<{ id: number }>(
        `INSERT INTO messages (conversation_id, user_id, body, client_id, parent_id, also_in_channel) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (conversation_id, user_id, client_id) DO NOTHING RETURNING id::int AS id`,
        [conversationId, user.id, body, input.clientId, parentId, alsoInChannel],
      );
      created = ins.rowCount === 1;
      messageId = created
        ? ins.rows[0].id
        : (await client.query(
            "SELECT id::int AS id FROM messages WHERE conversation_id = $1 AND user_id = $2 AND client_id = $3",
            [conversationId, user.id, input.clientId],
          )).rows[0].id;
      if (created && parentId !== null) {
        await client.query("UPDATE messages SET reply_count = reply_count + 1, last_reply_at = now() WHERE id = $1", [parentId]);
        await client.query(
          "INSERT INTO thread_followers (message_id, user_id) SELECT $1, unnest($2::bigint[]) ON CONFLICT DO NOTHING",
          [parentId, [...new Set([parentAuthor!, user.id, ...mentioned])]],
        );
        await client.query(
          "UPDATE thread_followers SET last_read_reply_id = GREATEST(last_read_reply_id, $3) WHERE message_id = $1 AND user_id = $2",
          [parentId, user.id, messageId],
        );
      }
      if (created) newlyMentioned = await recordMentions(client, { id: messageId, conversationId }, mentioned);
      if (created && fileIds.length) {
        const { rowCount } = await client.query(
          "UPDATE files SET message_id = $1 WHERE id = ANY($2::bigint[]) AND uploader_id = $3 AND conversation_id = $4 AND message_id IS NULL",
          [messageId, fileIds, user.id, conversationId],
        );
        if (rowCount !== fileIds.length) throw new BadFiles();
      }
      // A replay repairs a half-finished first attempt too (GREATEST makes it idempotent).
      if (parentId === null || alsoInChannel) {
        await client.query(
          "UPDATE members SET last_read_id = GREATEST(last_read_id, $3) WHERE conversation_id = $1 AND user_id = $2",
          [conversationId, user.id, messageId],
        );
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      if (err instanceof BadFiles) return { code: 400, body: { error: "Attach only your own new uploads in this conversation" } };
      throw err;
    } finally {
      client.release();
    }
    const url = created ? firstUrl(body) : null;
    if (url) await db.query("UPDATE messages SET preview_url = $2 WHERE id = $1", [messageId, url]);
    const message = await find(messageId);
    // Replays publish again so a retry after a crash still delivers; clients dedupe by id.
    await publish(app, conversationId, { type: "message.created", message });
    if (url) schedulePreview(app, message);
    if (created && parentId !== null) {
      await publish(app, conversationId, { type: "thread.updated", message: await find(parentId) });
      const { rows } = await db.query<{ id: number }>(
        "SELECT user_id::int AS id FROM thread_followers WHERE message_id = $1 AND user_id <> $2 ORDER BY user_id", [parentId, user.id]);
      if (rows.length) await publish(app, null, { type: "thread.reply", to: rows.map((r) => r.id), message });
    }
    await notifyMentioned(newlyMentioned, message);
    return { code: created ? 201 : 200, body: message };
  };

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
        `SELECT * FROM (SELECT ${messageCols} FROM messages m WHERE m.conversation_id = $1 AND ${inChannel}
           AND ($2::bigint IS NULL OR m.id < $2) AND ($3::bigint IS NULL OR m.id > $3)
           ORDER BY CASE WHEN $3::bigint IS NULL THEN m.id END DESC, m.id ASC LIMIT $4) page ORDER BY id`,
        [req.params.id, before ?? null, after ?? null, limit],
      );
      return rows;
    },
  );

  app.post<{ Params: { id: number }; Body: { body: string; clientId: string; parentId?: number; alsoInChannel?: boolean; fileIds?: number[] } }>(
    "/conversations/:id/messages",
    {
      preHandler: [requireUser, requireMember],
      schema: {
        params: idParams,
        body: bodySchema({
          clientId: { type: "string", format: "uuid" }, parentId: id, alsoInChannel: { type: "boolean" },
          fileIds: { type: "array", items: id, maxItems: 10 },
        }, ["body", "clientId"]),
      },
    },
    async (req, reply) => {
      const r = await postMessage(req.user, req.params.id, req.body);
      return reply.code(r.code).send(r.body);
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
      if (m.userId !== req.user.id || m.kind !== "message") return reply.code(403).send({ error: "Only the author can edit a message" });
      const body = req.body.body;
      if (!validBody(body)) return reply.code(400).send(BAD_BODY);
      if (await archived(m.conversationId)) return reply.code(403).send(ARCHIVED);
      const url = firstUrl(body);
      await db.query("UPDATE messages SET body = $2, edited_at = now(), preview_url = $3 WHERE id = $1", [m.id, body, url]);
      const message = await find(m.id);
      await publish(app, m.conversationId, { type: "message.updated", message });
      if (url) schedulePreview(app, message);
      // Only people newly mentioned by the edit hear about it.
      await notifyMentioned(await recordMentions(db, m, await resolveMentions(app, db, m.conversationId, body, req.user.id)), message);
      return message;
    },
  );

  // ✕ on a link preview: the author removes it for everyone.
  app.delete<{ Params: { id: number } }>(
    "/messages/:id/preview",
    { preHandler: requireUser, schema: { params: idParams } },
    async (req, reply) => {
      const m = await load(req.params.id, req.user.id, reply);
      if (!m) return;
      if (m.userId !== req.user.id) return reply.code(403).send({ error: "Only the author can remove the preview" });
      await db.query("UPDATE messages SET preview_hidden = true WHERE id = $1", [m.id]);
      const message = await find(m.id);
      await publish(app, m.conversationId, { type: "message.updated", message });
      return message;
    },
  );

  // "Keep": anyone in the conversation can mark a message so the 30-day removal passes it by, or take the mark off.
  for (const [method, value] of [["PUT", "coalesce(kept_at, now())"], ["DELETE", "NULL"]] as const) {
    app.route<{ Params: { id: number } }>({
      method, url: "/messages/:id/keep", preHandler: requireUser, schema: { params: idParams },
      handler: async (req, reply) => {
        const m = await load(req.params.id, req.user.id, reply);
        if (!m) return;
        await db.query(`UPDATE messages SET kept_at = ${value} WHERE id = $1`, [m.id]);
        const message = await find(m.id);
        await publish(app, m.conversationId, { type: "message.updated", message });
        return message;
      },
    });
  }

  app.delete<{ Params: { id: number } }>(
    "/messages/:id",
    { preHandler: requireUser, schema: { params: idParams } },
    async (req, reply) => {
      const m = await load(req.params.id, req.user.id, reply);
      if (!m) return;
      if (m.userId !== req.user.id && !req.user.isAdmin) return reply.code(403).send({ error: "Only the author or an admin can delete a message" });
      const { rowCount } = await db.query("UPDATE messages SET deleted_at = now(), body = '' WHERE id = $1 AND deleted_at IS NULL", [m.id]);
      // The files go with the message: rows first (so nothing serves them), then the stored objects.
      const gone = (await db.query<{ key: string }>("DELETE FROM files WHERE message_id = $1 RETURNING storage_key AS key", [m.id])).rows;
      if (gone.length && app.config.s3) await storage(app).del(gone.map((f) => f.key)).catch((err) => req.log.error({ err }, "file cleanup failed"));
      await db.query("DELETE FROM reactions WHERE message_id = $1", [m.id]);
      const message = await find(m.id);
      await publish(app, m.conversationId, { type: "message.deleted", message });
      if (rowCount && m.parentId !== null) {
        await db.query("UPDATE messages SET reply_count = GREATEST(reply_count - 1, 0) WHERE id = $1", [m.parentId]);
        await publish(app, m.conversationId, { type: "thread.updated", message: await find(m.parentId) });
      }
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

  await laterRoutes(app, postMessage);
  startRetention(app);

  // "Mark unread": the read marker moves back to just before this message (ids only grow, so id - 1 works).
  app.post<{ Params: { id: number }; Body: { messageId: number } }>(
    "/conversations/:id/unread",
    {
      preHandler: [requireUser, requireMember],
      schema: { params: idParams, body: { type: "object", required: ["messageId"], additionalProperties: false, properties: { messageId: id } } },
    },
    async (req, reply) => {
      const conversationId = req.params.id;
      const { rowCount } = await db.query(`SELECT 1 FROM messages m WHERE m.id = $1 AND m.conversation_id = $2 AND ${inChannel}`, [req.body.messageId, conversationId]);
      if (!rowCount) return reply.code(404).send({ error: "Not found" });
      const lastReadId = req.body.messageId - 1;
      await db.query("UPDATE members SET last_read_id = $3 WHERE conversation_id = $1 AND user_id = $2", [conversationId, req.user.id, lastReadId]);
      const conversation = await getConversation(db, req.user.id, conversationId);
      await publish(app, null, { type: "read", conversationId, lastReadId, userId: req.user.id, unread: conversation.unread, mentions: conversation.mentions });
      return conversation;
    },
  );
}
