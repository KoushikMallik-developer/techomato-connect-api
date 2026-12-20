import type pg from "pg";

export type Reaction = { emoji: string; count: number; userIds: number[] };
export type Message = {
  id: number;
  conversationId: number;
  userId: number;
  body: string;
  kind: string; // "message", or "huddle_started" / "huddle_ended": lines the server writes
  createdAt: string;
  editedAt: string | null;
  deletedAt: string | null;
  kept: boolean; // marked Keep: not removed after 30 days
  clientId: string | null;
  parentId: number | null;
  replyCount: number;
  lastReplyAt: string | null;
  replyUserIds: number[];
  alsoInChannel: boolean;
  reactions: Reaction[];
  files: { id: number; name: string; size: number; mime: string }[];
  preview: { id: number; url: string; title: string | null; description: string | null; site: string | null; image: boolean } | null;
};

/** Columns of a message as the API returns it; the table must be aliased `m`. */
export const messageCols = `m.id::int AS id, m.conversation_id::int AS "conversationId", m.user_id::int AS "userId",
  CASE WHEN m.deleted_at IS NULL THEN m.body ELSE '' END AS body, m.kind, m.created_at AS "createdAt",
  m.edited_at AS "editedAt", m.deleted_at AS "deletedAt", m.client_id AS "clientId",
  m.parent_id::int AS "parentId", m.reply_count AS "replyCount", m.last_reply_at AS "lastReplyAt",
  m.also_in_channel AS "alsoInChannel", m.kept_at IS NOT NULL AS kept,
  (SELECT coalesce(array_agg(u.user_id ORDER BY u.first), '{}') FROM (
     SELECT r.user_id::int AS user_id, min(r.id) AS first FROM messages r
     WHERE r.parent_id = m.id AND r.deleted_at IS NULL GROUP BY r.user_id ORDER BY min(r.id) LIMIT 5) u) AS "replyUserIds",
  (SELECT coalesce(json_agg(json_build_object('emoji', x.emoji, 'count', x.n, 'userIds', x.ids) ORDER BY x.first), '[]') FROM (
     SELECT emoji, count(*)::int AS n, array_agg(user_id::int ORDER BY created_at, user_id) AS ids, min(created_at) AS first
     FROM reactions WHERE message_id = m.id GROUP BY emoji) x) AS reactions,
  (SELECT coalesce(json_agg(json_build_object('id', f.id, 'name', f.name, 'size', f.size, 'mime', f.mime) ORDER BY f.id), '[]')
     FROM files f WHERE f.message_id = m.id) AS files,
  (SELECT json_build_object('id', p.id, 'url', p.url, 'title', p.title, 'description', p.description, 'site', p.site, 'image', p.image_key IS NOT NULL)
     FROM link_previews p WHERE p.url = m.preview_url AND NOT p.failed AND NOT m.preview_hidden AND m.deleted_at IS NULL) AS preview`;

/** A message shows in the conversation's main list: top level, or a reply also sent to the channel. */
export const inChannel = "(m.parent_id IS NULL OR m.also_in_channel)";

export async function findMessage(db: pg.Pool | pg.PoolClient, id: number): Promise<Message | undefined> {
  return (await db.query<Message>(`SELECT ${messageCols} FROM messages m WHERE m.id = $1`, [id])).rows[0];
}
