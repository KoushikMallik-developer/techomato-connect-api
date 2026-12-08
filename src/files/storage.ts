import type { FastifyInstance, FastifyReply } from "fastify";
import { DeleteObjectsCommand, GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import type { Readable } from "node:stream";

export type Storage = {
  client: S3Client;
  put: (key: string, body: Readable, mime: string) => Promise<void>;
  get: (key: string, range?: string) => Promise<{ body: Readable; length?: number; range?: string }>;
  del: (keys: string[]) => Promise<void>;
};

const cache = new WeakMap<FastifyInstance, Storage>();

/** The file store for this app; call only when `app.config.s3` is set. */
export function storage(app: FastifyInstance): Storage {
  const hit = cache.get(app);
  if (hit) return hit;
  const { endpoint, region, bucket, accessKeyId, secretAccessKey } = app.config.s3!;
  const client = new S3Client({ endpoint, region, forcePathStyle: true, credentials: { accessKeyId, secretAccessKey } });
  const s: Storage = {
    client,
    // Streams in 5 MB parts, so a 100 MB upload never sits in memory whole.
    put: async (key, body, mime) => {
      await new Upload({ client, params: { Bucket: bucket, Key: key, Body: body, ContentType: mime } }).done();
    },
    get: async (key, range) => {
      const r = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key, Range: range }));
      return { body: r.Body as Readable, length: r.ContentLength, range: r.ContentRange };
    },
    del: async (keys) => {
      if (keys.length) await client.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: keys.map((Key) => ({ Key })) } }));
    },
  };
  cache.set(app, s);
  return s;
}

/** Headers for sending a stored object: its type as given, never sniffed or run as a page, only for our own site. */
export const storedHeaders = (reply: FastifyReply, type: string, cache: string) =>
  reply
    .header("Content-Type", type)
    .header("X-Content-Type-Options", "nosniff")
    .header("Content-Security-Policy", "sandbox")
    .header("Cross-Origin-Resource-Policy", "same-site")
    .header("Cache-Control", cache);

/** Removes uploads never attached to a message within a day. Returns how many were removed. */
export async function cleanupOrphans(app: FastifyInstance): Promise<number> {
  // Rows go first, in one statement: an upload attached meanwhile is no longer unattached and is kept.
  const { rows } = await app.db.query<{ key: string }>(
    `DELETE FROM files WHERE id IN (SELECT id FROM files WHERE message_id IS NULL AND created_at < now() - interval '24 hours' LIMIT 1000)
       AND message_id IS NULL RETURNING storage_key AS key`,
  );
  if (rows.length) await storage(app).del(rows.map((r) => r.key));
  return rows.length;
}

/** Hourly cleanup; a Redis lock keeps two instances from doing it at once. */
export function startCleanup(app: FastifyInstance) {
  const timer = setInterval(async () => {
    try {
      if (await app.redis.set("files-cleanup-lock", "1", "EX", 3000, "NX")) await cleanupOrphans(app);
    } catch (err) {
      app.log.error(err);
    }
  }, 60 * 60_000);
  timer.unref();
  app.addHook("onClose", async () => clearInterval(timer));
}
