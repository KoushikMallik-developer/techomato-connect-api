// Messages are removed 30 days after they were sent, with their files. A message stays while it is marked
// Keep, pinned, saved for later, or waiting on someone's reminder. A thread's first message stays while any reply to it does.
import type { FastifyInstance } from "fastify";
import { storage } from "../files/storage.js";
import { publish } from "../live/publish.js";
import { findMessage, messageCols, type Message } from "./query.js";

export const KEEP_DAYS = 30;
const BATCH = 500;

const expired = `m.created_at < now() - interval '${KEEP_DAYS} days' AND m.kept_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM pins p WHERE p.message_id = m.id)
  AND NOT EXISTS (SELECT 1 FROM saved s WHERE s.message_id = m.id)
  AND NOT EXISTS (SELECT 1 FROM reminders d WHERE d.message_id = m.id AND d.done_at IS NULL)`;
// replies first: a thread's first message can only go once nothing hangs off it
const REPLIES = `SELECT m.id FROM messages m WHERE m.parent_id IS NOT NULL AND ${expired} ORDER BY m.id LIMIT ${BATCH} FOR UPDATE`;
const TOPS = `SELECT m.id FROM messages m WHERE m.parent_id IS NULL AND ${expired}
  AND NOT EXISTS (SELECT 1 FROM messages r WHERE r.parent_id = m.id)
  AND NOT EXISTS (SELECT 1 FROM scheduled_messages x WHERE x.parent_id = m.id)
  ORDER BY m.id LIMIT ${BATCH} FOR UPDATE`;

/** One batch in one transaction. The rows are locked, so a Keep, pin or reply cannot slip in half way. */
async function removeBatch(app: FastifyInstance, pick: string): Promise<number> {
  const client = await app.db.connect();
  let keys: string[] = [], removed = 0, gone: Message[] = [], threads: number[] = [];
  try {
    await client.query("BEGIN");
    const ids = (await client.query<{ id: string }>(pick)).rows.map((r) => r.id);
    if (ids.length) {
      gone = (await client.query<Message>(`SELECT ${messageCols} FROM messages m WHERE m.id = ANY($1::bigint[])`, [ids])).rows;
      keys = (await client.query<{ key: string }>("DELETE FROM files WHERE message_id = ANY($1::bigint[]) RETURNING storage_key AS key", [ids])).rows.map((r) => r.key);
      const parents = (await client.query<{ p: string }>("DELETE FROM messages WHERE id = ANY($1::bigint[]) RETURNING parent_id AS p", [ids])).rows;
      removed = parents.length;
      threads = [...new Set(parents.map((r) => r.p).filter(Boolean))].map(Number);
      await client.query(
        `UPDATE messages m SET reply_count = (SELECT count(*) FROM messages r WHERE r.parent_id = m.id AND r.deleted_at IS NULL),
           last_reply_at = (SELECT max(r.created_at) FROM messages r WHERE r.parent_id = m.id AND r.deleted_at IS NULL)
         WHERE m.id = ANY($1::bigint[])`,
        [threads],
      );
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  // open apps drop them now, not at their next reload
  const deletedAt = new Date().toISOString();
  try {
    for (const m of gone) await publish(app, m.conversationId, { type: "message.deleted", message: { ...m, body: "", deletedAt, reactions: [], files: [], preview: null } });
    for (const id of threads) {
      const message = await findMessage(app.db, id);
      if (message) await publish(app, message.conversationId, { type: "thread.updated", message });
    }
  } catch (err) {
    app.log.error({ err }, "expired message notice failed");
  }
  // after the commit: nothing serves these any more. S3 takes at most 1000 names a time.
  // shortcut: a failed storage delete is only logged and the bytes stay; keep a retry list if storage outages happen.
  if (app.config.s3) for (let i = 0; i < keys.length; i += 1000) await storage(app).del(keys.slice(i, i + 1000)).catch((err) => app.log.error({ err }, "expired file cleanup failed"));
  return removed;
}

/** Removes everything that has expired. Returns how many messages went. */
export async function removeExpired(app: FastifyInstance): Promise<number> {
  let total = 0;
  for (const pick of [REPLIES, TOPS]) {
    for (let n = BATCH; n === BATCH; total += n) n = await removeBatch(app, pick);
  }
  return total;
}

/** A minute after the start, then hourly; a Redis lock keeps two instances from doing it at once. */
export function startRetention(app: FastifyInstance) {
  const run = async () => {
    try {
      if (!(await app.redis.set("retention-lock", "1", "EX", 3000, "NX"))) return;
      const n = await removeExpired(app);
      if (n) app.log.info(`removed ${n} messages older than ${KEEP_DAYS} days`);
    } catch (err) {
      app.log.error(err);
    }
  };
  const first = setTimeout(run, 60_000), timer = setInterval(run, 60 * 60_000);
  first.unref();
  timer.unref();
  app.addHook("onClose", async () => { clearTimeout(first); clearInterval(timer); });
}
