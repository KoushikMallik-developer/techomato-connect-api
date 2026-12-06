import type { FastifyInstance, FastifyReply } from "fastify";
import multipart from "@fastify/multipart";
import { randomUUID } from "node:crypto";
import { requireUser } from "../auth/guard.js";
import { canRead, requireMember } from "../conversations/access.js";
import { startCleanup, storage } from "./storage.js";

export type FileInfo = { id: number; name: string; size: number; mime: string };

// Shown in the page only for these; everything else (SVG, HTML, PDF, ...) is downloaded, never rendered.
const INLINE = new Set([
  "image/png", "image/jpeg", "image/gif", "image/webp",
  "video/mp4", "video/webm", "video/ogg", "audio/mpeg", "audio/mp4", "audio/ogg", "audio/webm", "audio/wav",
]);
const idParams = { type: "object", required: ["id"], properties: { id: { type: "integer", minimum: 1 } } };
const NOT_FOUND = { error: "Not found" };
const OFF = { error: "File sharing is not set up" };

/** A safe display name: no folders, no control characters, at most 255 characters. */
export const cleanName = (raw: string) =>
  (raw.split(/[\\/]/).pop() ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 255) || "file";
const cleanMime = (raw: string) => (/^[\w.+-]+\/[\w.+-]+$/.test(raw) ? raw.toLowerCase() : "application/octet-stream");

export async function fileRoutes(app: FastifyInstance) {
  const { db, config } = app;
  const max = config.maxFileBytes ?? 100 * 1024 * 1024;
  await app.register(multipart, { limits: { fileSize: max, files: 1, fields: 0, parts: 1 } });
  if (config.s3) startCleanup(app);
  const off = (reply: FastifyReply) => reply.code(503).send(OFF);

  app.post<{ Params: { id: number } }>(
    "/conversations/:id/files",
    { preHandler: [requireUser, requireMember], schema: { params: idParams } },
    async (req, reply) => {
      if (!config.s3) return off(reply);
      const archived = (await db.query("SELECT 1 FROM conversations WHERE id = $1 AND archived_at IS NOT NULL", [req.params.id])).rowCount;
      if (archived) return reply.code(403).send({ error: "This channel is archived" });
      const part = await req.file();
      if (!part) return reply.code(400).send({ error: "No file" });
      const name = cleanName(part.filename);
      const mime = cleanMime(part.mimetype);
      const key = `c${req.params.id}/${randomUUID()}`;
      let size = 0;
      part.file.on("data", (chunk: Buffer) => (size += chunk.length));
      const tooBig = { error: `Files can be at most ${Math.round(max / 1024 / 1024)} MB` };
      try {
        await storage(app).put(key, part.file, mime);
      } catch (err) {
        await storage(app).del([key]).catch(() => {});
        if ((err as { code?: string }).code === "FST_REQ_FILE_TOO_LARGE" || part.file.truncated) return reply.code(413).send(tooBig);
        throw err;
      }
      if (part.file.truncated) {
        await storage(app).del([key]);
        return reply.code(413).send(tooBig);
      }
      const { rows } = await db.query<FileInfo>(
        `INSERT INTO files (conversation_id, uploader_id, name, size, mime, storage_key) VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id::int AS id, name, size::int AS size, mime`,
        [req.params.id, req.user.id, name, size, mime, key],
      );
      return reply.code(201).send({ file: rows[0] });
    },
  );

  app.get<{ Params: { id: number } }>("/files/:id", { preHandler: requireUser, schema: { params: idParams } }, async (req, reply) => {
    if (!config.s3) return off(reply);
    // Never a file of a deleted message (its storage cleanup may have failed); an unsent upload only for its uploader.
    const f = (await db.query<{ conversationId: number; name: string; mime: string; key: string; uploaderId: number; sent: boolean }>(
      `SELECT f.conversation_id::int AS "conversationId", f.name, f.mime, f.storage_key AS key, f.uploader_id::int AS "uploaderId",
         f.message_id IS NOT NULL AS sent
       FROM files f LEFT JOIN messages m ON m.id = f.message_id WHERE f.id = $1 AND m.deleted_at IS NULL`,
      [req.params.id],
    )).rows[0];
    if (!f || (!f.sent && f.uploaderId !== req.user.id) || !(await canRead(db, req.user.id, f.conversationId))) return reply.code(404).send(NOT_FOUND);
    const range = /^bytes=\d*-\d*$/.test(req.headers.range ?? "") ? req.headers.range : undefined;
    let obj;
    try {
      obj = await storage(app).get(f.key, range);
    } catch (err) {
      const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
      if (status === 416) return reply.code(416).send({ error: "Range not satisfiable" });
      if (status === 404) return reply.code(404).send(NOT_FOUND);
      throw err;
    }
    const inline = INLINE.has(f.mime);
    reply
      .header("Content-Type", inline ? f.mime : "application/octet-stream")
      .header("Content-Disposition", `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(f.name)}`)
      .header("X-Content-Type-Options", "nosniff")
      .header("Content-Security-Policy", "sandbox")
      .header("Cross-Origin-Resource-Policy", "same-site")
      .header("Cache-Control", "private, max-age=86400")
      .header("Accept-Ranges", "bytes");
    if (obj.length !== undefined) reply.header("Content-Length", obj.length);
    if (obj.range) reply.code(206).header("Content-Range", obj.range);
    return reply.send(obj.body);
  });

  app.get<{ Params: { id: number } }>(
    "/conversations/:id/files",
    { preHandler: [requireUser, requireMember], schema: { params: idParams } },
    async (req) =>
      (await db.query(
        `SELECT f.id::int AS id, f.name, f.size::int AS size, f.mime, f.uploader_id::int AS "uploaderId", f.message_id::int AS "messageId", f.created_at AS "createdAt"
         FROM files f JOIN messages m ON m.id = f.message_id AND m.deleted_at IS NULL
         WHERE f.conversation_id = $1 ORDER BY f.id DESC LIMIT 200`,
        [req.params.id],
      )).rows,
  );
}
