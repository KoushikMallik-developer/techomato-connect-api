import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { requireUser } from "../auth/guard.js";
import { publish } from "../live/publish.js";
import { requireMember } from "./access.js";
import { removeFromHuddle } from "../huddles/routes.js";

export type Conversation = {
  id: number;
  kind: "channel" | "dm";
  name: string | null;
  topic: string | null;
  isPrivate: boolean;
  archivedAt: string | null;
  createdBy: number | null;
  memberIds: number[];
  unread: number;
  lastReadId: number | null;
  lastMessageId: number | null;
  mentions: number;
  notify: "all" | "mentions" | "nothing";
  muted: boolean;
  starred: boolean;
  sectionId: number | null; // the person's own sidebar section
};

const select = `
  SELECT c.id::int AS id, c.kind, c.name, c.topic, c.is_private AS "isPrivate", c.archived_at AS "archivedAt",
    c.created_by::int AS "createdBy",
    (SELECT coalesce(array_agg(user_id::int ORDER BY user_id), '{}') FROM members WHERE conversation_id = c.id) AS "memberIds",
    (SELECT count(*)::int FROM messages m WHERE m.conversation_id = c.id AND m.deleted_at IS NULL
       AND (m.parent_id IS NULL OR m.also_in_channel) AND m.user_id <> $1 AND m.id > me.last_read_id) AS unread,
    me.last_read_id::int AS "lastReadId",
    (SELECT max(id)::int FROM messages m WHERE m.conversation_id = c.id AND (m.parent_id IS NULL OR m.also_in_channel)) AS "lastMessageId",
    -- unread mentions: in the channel by its read marker, in a thread by that thread's
    (SELECT count(*)::int FROM mentions x JOIN messages m ON m.id = x.message_id
       WHERE x.user_id = $1 AND x.conversation_id = c.id AND m.deleted_at IS NULL
         AND m.id > CASE WHEN m.parent_id IS NULL OR m.also_in_channel THEN me.last_read_id
           ELSE coalesce((SELECT last_read_reply_id FROM thread_followers f WHERE f.message_id = m.parent_id AND f.user_id = $1), 0) END) AS mentions,
    coalesce(me.notify, CASE WHEN c.kind = 'dm' THEN 'all' ELSE 'mentions' END) AS notify,
    coalesce(me.muted, false) AS muted, coalesce(me.starred, false) AS starred, me.section_id::int AS "sectionId"
  FROM conversations c LEFT JOIN members me ON me.conversation_id = c.id AND me.user_id = $1`;

const list = async (db: pg.Pool | pg.PoolClient, viewer: number, where: string) =>
  (await db.query<Conversation & { memberCount?: number }>(`${select} WHERE ${where} ORDER BY c.id`, [viewer])).rows;

export async function getConversation(db: pg.Pool | pg.PoolClient, viewer: number, id: number): Promise<Conversation> {
  return (await list(db, viewer, `c.id = ${Number(id)}`))[0];
}

/** Events go to every member, so they omit the actor's own read state. */
const shared = ({ unread, lastReadId, mentions, notify, muted, starred, sectionId, ...rest }: Conversation) => rest;

const NAME_RE = "^[a-z0-9_-]{1,80}$";
const idParams = { type: "object", properties: { id: { type: "integer", minimum: 1 } }, required: ["id"] };
const userIds = (max: number) => ({ type: "array", items: { type: "integer", minimum: 1 }, minItems: 1, maxItems: max });
const GENERAL = { error: "#general can't be left, renamed or archived" };

export async function conversationRoutes(app: FastifyInstance) {
  const { db } = app;
  const pre = [requireUser, requireMember];

  type Chan = { id: number; name: string; isPrivate: boolean; archivedAt: string | null; createdBy: number | null };
  const channel = async (id: number) =>
    (await db.query<Chan>(
      `SELECT id::int AS id, name, is_private AS "isPrivate", archived_at AS "archivedAt", created_by::int AS "createdBy"
       FROM conversations WHERE id = $1 AND kind = 'channel'`,
      [id],
    )).rows[0];
  const isMember = async (id: number, userId: number) =>
    (await db.query("SELECT 1 FROM members WHERE conversation_id = $1 AND user_id = $2", [id, userId])).rowCount === 1;
  const activeUsers = async (ids: number[]) =>
    (await db.query("SELECT 1 FROM users WHERE id = ANY($1) AND deactivated_at IS NULL", [ids])).rowCount === ids.length;
  const updated = async (viewer: number, id: number) => {
    const conversation = await getConversation(db, viewer, id);
    await publish(app, id, { type: "conversation.updated", conversation: shared(conversation) });
    return conversation;
  };

  app.patch<{ Params: { id: number }; Body: { notify?: Conversation["notify"]; muted?: boolean; starred?: boolean } }>(
    "/conversations/:id/prefs",
    {
      preHandler: pre,
      schema: {
        params: idParams,
        body: {
          type: "object", minProperties: 1, additionalProperties: false,
          properties: { notify: { enum: ["all", "mentions", "nothing"] }, muted: { type: "boolean" }, starred: { type: "boolean" } },
        },
      },
    },
    async (req) => {
      await db.query(
        "UPDATE members SET notify = coalesce($3, notify), muted = coalesce($4, muted), starred = coalesce($5, starred) WHERE conversation_id = $1 AND user_id = $2",
        [req.params.id, req.user.id, req.body.notify ?? null, req.body.muted ?? null, req.body.starred ?? null],
      );
      const conversation = await getConversation(db, req.user.id, req.params.id);
      const { notify, muted, starred } = conversation;
      await publish(app, null, { type: "prefs", to: [req.user.id], conversationId: conversation.id, notify, muted, starred });
      return conversation;
    },
  );

  app.get("/conversations", { preHandler: requireUser }, async (req) =>
    list(db, req.user.id, "me.user_id IS NOT NULL"));

  app.get("/channels", { preHandler: requireUser }, async (req) => {
    const rows = await list(db, req.user.id, "c.kind = 'channel' AND NOT c.is_private AND c.archived_at IS NULL");
    return rows.map((c) => ({ ...c, memberCount: c.memberIds.length }));
  });

  app.post<{ Body: { name: string; topic?: string; isPrivate: boolean } }>(
    "/channels",
    {
      preHandler: requireUser,
      schema: {
        body: {
          type: "object",
          required: ["name", "isPrivate"],
          additionalProperties: false,
          properties: {
            name: { type: "string", pattern: NAME_RE },
            topic: { type: "string", maxLength: 250 },
            isPrivate: { type: "boolean" },
          },
        },
      },
    },
    async (req, reply) => {
      const { name, topic, isPrivate } = req.body;
      const client = await db.connect();
      let id: number;
      try {
        await client.query("BEGIN");
        id = (await client.query(
          "INSERT INTO conversations (kind, name, topic, is_private, created_by) VALUES ('channel', $1, $2, $3, $4) RETURNING id::int AS id",
          [name, topic ?? null, isPrivate, req.user.id],
        )).rows[0].id;
        await client.query("INSERT INTO members (conversation_id, user_id) VALUES ($1, $2)", [id, req.user.id]);
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        if ((err as { code?: string }).code === "23505") return reply.code(409).send({ error: "A channel with that name already exists" });
        throw err;
      } finally {
        client.release();
      }
      const conversation = await getConversation(db, req.user.id, id);
      await publish(app, id, { type: "conversation.created", conversation: shared(conversation) });
      return reply.code(201).send(conversation);
    },
  );

  app.patch<{ Params: { id: number }; Body: { name?: string; topic?: string } }>(
    "/channels/:id",
    {
      preHandler: pre,
      schema: {
        params: idParams,
        body: {
          type: "object",
          minProperties: 1,
          additionalProperties: false,
          properties: { name: { type: "string", pattern: NAME_RE }, topic: { type: "string", maxLength: 250 } },
        },
      },
    },
    async (req, reply) => {
      const ch = await channel(req.params.id);
      if (!ch) return reply.code(404).send({ error: "Not found" });
      if (ch.name === "general" && req.body.name !== undefined) return reply.code(400).send(GENERAL);
      if (ch.archivedAt) return reply.code(400).send({ error: "This channel is archived" });
      try {
        await db.query("UPDATE conversations SET name = coalesce($2, name), topic = coalesce($3, topic) WHERE id = $1", [
          ch.id, req.body.name ?? null, req.body.topic ?? null,
        ]);
      } catch (err) {
        if ((err as { code?: string }).code === "23505") return reply.code(409).send({ error: "A channel with that name already exists" });
        throw err;
      }
      return updated(req.user.id, ch.id);
    },
  );

  app.post<{ Params: { id: number } }>("/channels/:id/join", { preHandler: requireUser, schema: { params: idParams } }, async (req, reply) => {
    const ch = await channel(req.params.id);
    if (!ch || (ch.isPrivate && !(await isMember(ch.id, req.user.id)))) return reply.code(404).send({ error: "Not found" });
    if (ch.archivedAt) return reply.code(400).send({ error: "This channel is archived" });
    const { rowCount } = await db.query(
      "INSERT INTO members (conversation_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
      [ch.id, req.user.id],
    );
    if (rowCount) await publish(app, ch.id, { type: "member.joined", conversationId: ch.id, userId: req.user.id });
    return updated(req.user.id, ch.id);
  });

  app.post<{ Params: { id: number } }>("/channels/:id/leave", { preHandler: pre, schema: { params: idParams } }, async (req, reply) => {
    const ch = await channel(req.params.id);
    if (!ch) return reply.code(404).send({ error: "Not found" });
    if (ch.name === "general") return reply.code(400).send(GENERAL);
    await db.query("DELETE FROM members WHERE conversation_id = $1 AND user_id = $2", [ch.id, req.user.id]);
    await publish(app, ch.id, { type: "member.left", conversationId: ch.id, userId: req.user.id });
    await removeFromHuddle(app, ch.id, req.user.id);
    return reply.code(204).send();
  });

  app.post<{ Params: { id: number } }>("/channels/:id/archive", { preHandler: requireUser, schema: { params: idParams } }, async (req, reply) => {
    const ch = await channel(req.params.id);
    if (!ch || (ch.isPrivate && !(await isMember(ch.id, req.user.id)))) return reply.code(404).send({ error: "Not found" });
    if (ch.name === "general") return reply.code(400).send(GENERAL);
    if (ch.createdBy !== req.user.id && !req.user.isAdmin) return reply.code(403).send({ error: "Only the creator or an admin can archive a channel" });
    await db.query("UPDATE conversations SET archived_at = coalesce(archived_at, now()) WHERE id = $1", [ch.id]);
    return updated(req.user.id, ch.id);
  });

  app.post<{ Params: { id: number }; Body: { userIds: number[] } }>(
    "/channels/:id/members",
    {
      preHandler: pre,
      schema: { params: idParams, body: { type: "object", required: ["userIds"], additionalProperties: false, properties: { userIds: userIds(100) } } },
    },
    async (req, reply) => {
      const ch = await channel(req.params.id);
      if (!ch) return reply.code(404).send({ error: "Not found" });
      if (ch.archivedAt) return reply.code(400).send({ error: "This channel is archived" });
      const ids = [...new Set(req.body.userIds)];
      if (!(await activeUsers(ids))) return reply.code(400).send({ error: "Unknown or deactivated person" });
      const { rows } = await db.query<{ userId: number }>(
        `INSERT INTO members (conversation_id, user_id) SELECT $1, unnest($2::bigint[]) ON CONFLICT DO NOTHING RETURNING user_id::int AS "userId"`,
        [ch.id, ids],
      );
      for (const { userId } of rows) await publish(app, ch.id, { type: "member.joined", conversationId: ch.id, userId });
      return updated(req.user.id, ch.id);
    },
  );

  app.post<{ Body: { userIds: number[] } }>(
    "/dms",
    {
      preHandler: requireUser,
      schema: { body: { type: "object", required: ["userIds"], additionalProperties: false, properties: { userIds: userIds(50) } } },
    },
    async (req, reply) => {
      const ids = [...new Set([...req.body.userIds, req.user.id])].sort((a, b) => a - b);
      if (ids.length < 2 || ids.length > 9) return reply.code(400).send({ error: "A conversation needs 2 to 9 people" });
      if (!(await activeUsers(ids))) return reply.code(400).send({ error: "Unknown or deactivated person" });
      const key = ids.join(",");
      const client = await db.connect();
      let id: number, created: boolean;
      try {
        await client.query("BEGIN");
        // A concurrent create of the same set waits on the unique key until we commit, then finds our row.
        const ins = await client.query(
          "INSERT INTO conversations (kind, is_private, created_by, dm_key) VALUES ('dm', true, $1, $2) ON CONFLICT (dm_key) DO NOTHING RETURNING id::int AS id",
          [req.user.id, key],
        );
        created = ins.rowCount === 1;
        if (created) {
          id = ins.rows[0].id;
          await client.query("INSERT INTO members (conversation_id, user_id) SELECT $1, unnest($2::bigint[])", [id, ids]);
        } else {
          id = (await client.query("SELECT id::int AS id FROM conversations WHERE dm_key = $1", [key])).rows[0].id;
        }
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      } finally {
        client.release();
      }
      const conversation = await getConversation(db, req.user.id, id);
      if (created) await publish(app, id, { type: "conversation.created", conversation: shared(conversation) });
      return reply.code(created ? 201 : 200).send(conversation);
    },
  );
}
