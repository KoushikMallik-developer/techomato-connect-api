import type { FastifyInstance, FastifyReply } from "fastify";
import { requireUser } from "../auth/guard.js";
import { canRead, requireMember } from "../conversations/access.js";
import { publish } from "../live/publish.js";
import { findMessage, messageCols, type Message } from "./query.js";

const id = { type: "integer", minimum: 1 };
const params = (...names: string[]) => ({
  type: "object",
  required: names,
  properties: Object.fromEntries(names.map((n) => [n, n === "emoji" ? { type: "string" } : id])),
});
// One emoji (possibly a ZWJ sequence or with a skin tone): no letters, digits, spaces or markup.
export const EMOJI = /^[^\sA-Za-z0-9<>&"'`]{1,16}$/u;
const NOT_FOUND = { error: "Not found" };

/** Threads, reactions, pins and saved messages: everything hanging off a message. */
export async function messageExtraRoutes(app: FastifyInstance) {
  const { db } = app;

  /** A live message in a conversation the user belongs to, or a 404 sent. */
  const visible = async (messageId: number, userId: number, reply: FastifyReply): Promise<Message | null> => {
    const m = await findMessage(db, messageId);
    if (!m || m.deletedAt || !(await canRead(db, userId, m.conversationId))) {
      reply.code(404).send(NOT_FOUND);
      return null;
    }
    return m;
  };

  app.get<{ Params: { id: number } }>("/messages/:id", { preHandler: requireUser, schema: { params: params("id") } }, async (req, reply) => {
    const m = await findMessage(db, req.params.id);
    if (!m || !(await canRead(db, req.user.id, m.conversationId))) return reply.code(404).send(NOT_FOUND);
    return m;
  });

  // ---- threads
  app.get<{ Params: { id: number }; Querystring: { after?: number } }>(
    "/messages/:id/replies",
    { preHandler: requireUser, schema: { params: params("id"), querystring: { type: "object", properties: { after: id } } } },
    async (req, reply) => {
      const m = await findMessage(db, req.params.id);
      if (!m || !(await canRead(db, req.user.id, m.conversationId))) return reply.code(404).send(NOT_FOUND);
      // shortcut: one page of 500 replies; page with `after` if threads ever get longer.
      const { rows } = await db.query<Message>(
        `SELECT ${messageCols} FROM messages m WHERE m.parent_id = $1 AND ($2::bigint IS NULL OR m.id > $2) ORDER BY m.id LIMIT 500`,
        [m.id, req.query.after ?? null],
      );
      return rows;
    },
  );

  app.get("/threads", { preHandler: requireUser }, async (req) => {
    const { rows } = await db.query<Message & { unreadReplies: number }>(
      `SELECT * FROM (
         SELECT ${messageCols},
           (SELECT count(*)::int FROM messages r WHERE r.parent_id = m.id AND r.deleted_at IS NULL
              AND r.user_id <> $1 AND r.id > f.last_read_reply_id) AS "unreadReplies"
         FROM thread_followers f
         JOIN messages m ON m.id = f.message_id
         JOIN members me ON me.conversation_id = m.conversation_id AND me.user_id = $1
         WHERE f.user_id = $1) t
       WHERE "unreadReplies" > 0 ORDER BY "lastReplyAt" DESC LIMIT 50`,
      [req.user.id],
    );
    return rows.map(({ unreadReplies, ...message }) => ({ message, unread: unreadReplies }));
  });

  app.post<{ Params: { id: number }; Body: { lastReadReplyId: number } }>(
    "/messages/:id/thread/read",
    {
      preHandler: requireUser,
      schema: { params: params("id"), body: { type: "object", required: ["lastReadReplyId"], additionalProperties: false, properties: { lastReadReplyId: id } } },
    },
    async (req, reply) => {
      const m = await visible(req.params.id, req.user.id, reply);
      if (!m) return;
      const { rows } = await db.query<{ v: number }>(
        "UPDATE thread_followers SET last_read_reply_id = GREATEST(last_read_reply_id, $3) WHERE message_id = $1 AND user_id = $2 RETURNING last_read_reply_id::int AS v",
        [m.id, req.user.id, req.body.lastReadReplyId],
      );
      const lastReadReplyId = rows[0]?.v ?? 0;
      await publish(app, null, { type: "thread.read", to: [req.user.id], messageId: m.id, lastReadReplyId });
      return { messageId: m.id, lastReadReplyId };
    },
  );

  app.put<{ Params: { id: number } }>("/messages/:id/follow", { preHandler: requireUser, schema: { params: params("id") } }, async (req, reply) => {
    const m = await visible(req.params.id, req.user.id, reply);
    if (!m) return;
    await db.query("INSERT INTO thread_followers (message_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [m.id, req.user.id]);
    return reply.code(204).send();
  });

  app.delete<{ Params: { id: number } }>("/messages/:id/follow", { preHandler: requireUser, schema: { params: params("id") } }, async (req, reply) => {
    const m = await visible(req.params.id, req.user.id, reply);
    if (!m) return;
    await db.query("DELETE FROM thread_followers WHERE message_id = $1 AND user_id = $2", [m.id, req.user.id]);
    return reply.code(204).send();
  });

  // ---- reactions
  const reaction = (add: boolean) => async (req: any, reply: FastifyReply) => {
    const emoji: string = req.params.emoji;
    if (!EMOJI.test(emoji)) return reply.code(400).send({ error: "Not an emoji" });
    const m = await visible(req.params.id, req.user.id, reply);
    if (!m) return;
    const { rowCount } = add
      ? await db.query("INSERT INTO reactions (message_id, user_id, emoji) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [m.id, req.user.id, emoji])
      : await db.query("DELETE FROM reactions WHERE message_id = $1 AND user_id = $2 AND emoji = $3", [m.id, req.user.id, emoji]);
    if (rowCount) {
      await publish(app, m.conversationId, {
        type: add ? "reaction.added" : "reaction.removed", conversationId: m.conversationId, messageId: m.id, emoji, userId: req.user.id,
      });
    }
    return reply.code(204).send();
  };
  const reactionOpts = { preHandler: requireUser, schema: { params: params("id", "emoji") } };
  app.put("/messages/:id/reactions/:emoji", reactionOpts, reaction(true));
  app.delete("/messages/:id/reactions/:emoji", reactionOpts, reaction(false));

  // ---- pins
  app.get<{ Params: { id: number } }>("/conversations/:id/pins", { preHandler: [requireUser, requireMember], schema: { params: params("id") } }, async (req) =>
    (await db.query<Message>(
      `SELECT ${messageCols} FROM pins p JOIN messages m ON m.id = p.message_id
       WHERE p.conversation_id = $1 AND m.deleted_at IS NULL ORDER BY p.created_at DESC`,
      [req.params.id],
    )).rows);

  const pin = (add: boolean) => async (req: any, reply: FastifyReply) => {
    const m = await findMessage(db, req.params.messageId);
    if (!m || m.deletedAt || m.conversationId !== req.params.id) return reply.code(404).send(NOT_FOUND);
    const { rowCount } = add
      ? await db.query("INSERT INTO pins (conversation_id, message_id, pinned_by) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [m.conversationId, m.id, req.user.id])
      : await db.query("DELETE FROM pins WHERE conversation_id = $1 AND message_id = $2", [m.conversationId, m.id]);
    if (rowCount) {
      await publish(app, m.conversationId, { type: add ? "pin.added" : "pin.removed", conversationId: m.conversationId, messageId: m.id, userId: req.user.id });
    }
    return reply.code(204).send();
  };
  const pinOpts = { preHandler: [requireUser, requireMember], schema: { params: params("id", "messageId") } };
  app.put("/conversations/:id/pins/:messageId", pinOpts, pin(true));
  app.delete("/conversations/:id/pins/:messageId", pinOpts, pin(false));

  // ---- saved
  app.get("/saved", { preHandler: requireUser }, async (req) =>
    (await db.query<Message>(
      `SELECT ${messageCols} FROM saved s JOIN messages m ON m.id = s.message_id
       JOIN members me ON me.conversation_id = m.conversation_id AND me.user_id = $1
       WHERE s.user_id = $1 AND m.deleted_at IS NULL ORDER BY s.created_at DESC LIMIT 200`,
      [req.user.id],
    )).rows);

  app.put<{ Params: { messageId: number } }>("/saved/:messageId", { preHandler: requireUser, schema: { params: params("messageId") } }, async (req, reply) => {
    const m = await visible(req.params.messageId, req.user.id, reply);
    if (!m) return;
    await db.query("INSERT INTO saved (user_id, message_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [req.user.id, m.id]);
    return reply.code(204).send();
  });

  app.delete<{ Params: { messageId: number } }>("/saved/:messageId", { preHandler: requireUser, schema: { params: params("messageId") } }, async (req, reply) => {
    await db.query("DELETE FROM saved WHERE user_id = $1 AND message_id = $2", [req.user.id, req.params.messageId]);
    return reply.code(204).send();
  });

  // ---- mentions of me, newest first
  app.get<{ Querystring: { before?: number } }>(
    "/mentions",
    { preHandler: requireUser, schema: { querystring: { type: "object", properties: { before: id } } } },
    async (req) =>
      (await db.query<Message>(
        `SELECT ${messageCols} FROM mentions x JOIN messages m ON m.id = x.message_id
         JOIN members me ON me.conversation_id = m.conversation_id AND me.user_id = $1
         WHERE x.user_id = $1 AND m.deleted_at IS NULL AND ($2::bigint IS NULL OR m.id < $2)
         ORDER BY m.id DESC LIMIT 50`,
        [req.user.id, req.query.before ?? null],
      )).rows,
  );
}
