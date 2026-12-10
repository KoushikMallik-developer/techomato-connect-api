import type { FastifyInstance } from "fastify";
import { requireUser } from "../auth/guard.js";
import { publish } from "../live/publish.js";
import { requireMember } from "./access.js";

const id = { type: "integer", minimum: 1 };
const params = (...names: string[]) => ({ type: "object", required: names, properties: Object.fromEntries(names.map((n) => [n, id])) });
const NOT_FOUND = { error: "Not found" };
const bookmarkCols = `id::int AS id, title, url, created_by::int AS "createdBy", created_at AS "createdAt"`;
const sectionCols = `id::int AS id, name, position`;

/** Channel bookmarks, a person's own sidebar sections, and the files of every conversation they are in. */
export async function organizeRoutes(app: FastifyInstance) {
  const { db } = app;
  const member = [requireUser, requireMember];

  // ---- bookmarks: links pinned under a conversation's header, shared by its members
  app.get<{ Params: { id: number } }>("/conversations/:id/bookmarks", { preHandler: member, schema: { params: params("id") } }, async (req) =>
    (await db.query(`SELECT ${bookmarkCols} FROM bookmarks WHERE conversation_id = $1 ORDER BY id`, [req.params.id])).rows);

  app.post<{ Params: { id: number }; Body: { title: string; url: string } }>(
    "/conversations/:id/bookmarks",
    {
      preHandler: member,
      schema: {
        params: params("id"),
        body: {
          type: "object", required: ["title", "url"], additionalProperties: false,
          properties: { title: { type: "string", maxLength: 80 }, url: { type: "string", maxLength: 2000 } },
        },
      },
    },
    async (req, reply) => {
      const title = req.body.title.trim();
      let url: URL;
      try {
        url = new URL(req.body.url.trim());
      } catch {
        return reply.code(400).send({ error: "Enter a full web address, starting with https://" });
      }
      // Only web links: a bookmark is clicked by everyone in the channel.
      if (!["http:", "https:"].includes(url.protocol)) return reply.code(400).send({ error: "Enter a full web address, starting with https://" });
      if (!title) return reply.code(400).send({ error: "Give the bookmark a name" });
      const archived = (await db.query("SELECT 1 FROM conversations WHERE id = $1 AND archived_at IS NOT NULL", [req.params.id])).rowCount;
      if (archived) return reply.code(403).send({ error: "This channel is archived" });
      const count = (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM bookmarks WHERE conversation_id = $1", [req.params.id])).rows[0].n;
      if (count >= 50) return reply.code(400).send({ error: "A conversation can have at most 50 bookmarks" });
      const { rows } = await db.query(
        `INSERT INTO bookmarks (conversation_id, title, url, created_by) VALUES ($1, $2, $3, $4) RETURNING ${bookmarkCols}`,
        [req.params.id, title, url.href, req.user.id],
      );
      await publish(app, req.params.id, { type: "bookmarks.changed", conversationId: req.params.id });
      return reply.code(201).send(rows[0]);
    },
  );

  app.delete<{ Params: { id: number; bookmarkId: number } }>(
    "/conversations/:id/bookmarks/:bookmarkId",
    { preHandler: member, schema: { params: params("id", "bookmarkId") } },
    async (req, reply) => {
      const { rowCount } = await db.query("DELETE FROM bookmarks WHERE id = $1 AND conversation_id = $2", [req.params.bookmarkId, req.params.id]);
      if (!rowCount) return reply.code(404).send(NOT_FOUND);
      await publish(app, req.params.id, { type: "bookmarks.changed", conversationId: req.params.id });
      return reply.code(204).send();
    },
  );

  // ---- sidebar sections: private to their owner
  const changed = (userId: number) => publish(app, null, { type: "sections.changed", to: [userId] });
  const nameSchema = { type: "object", required: ["name"], additionalProperties: false, properties: { name: { type: "string", maxLength: 40 } } };
  const cleanName = (s: string) => s.trim().replace(/\s+/g, " ");

  app.get("/sections", { preHandler: requireUser }, async (req) =>
    (await db.query(`SELECT ${sectionCols} FROM sidebar_sections WHERE user_id = $1 ORDER BY position, id`, [req.user.id])).rows);

  app.post<{ Body: { name: string } }>("/sections", { preHandler: requireUser, schema: { body: nameSchema } }, async (req, reply) => {
    const name = cleanName(req.body.name);
    if (!name) return reply.code(400).send({ error: "Give the section a name" });
    const n = (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM sidebar_sections WHERE user_id = $1", [req.user.id])).rows[0].n;
    if (n >= 20) return reply.code(400).send({ error: "You can have at most 20 sections" });
    const { rows } = await db.query(
      `INSERT INTO sidebar_sections (user_id, name, position) VALUES ($1, $2, $3) RETURNING ${sectionCols}`, [req.user.id, name, n]);
    await changed(req.user.id);
    return reply.code(201).send(rows[0]);
  });

  app.patch<{ Params: { id: number }; Body: { name: string } }>(
    "/sections/:id",
    { preHandler: requireUser, schema: { params: params("id"), body: nameSchema } },
    async (req, reply) => {
      const name = cleanName(req.body.name);
      if (!name) return reply.code(400).send({ error: "Give the section a name" });
      const { rows } = await db.query(
        `UPDATE sidebar_sections SET name = $3 WHERE id = $1 AND user_id = $2 RETURNING ${sectionCols}`, [req.params.id, req.user.id, name]);
      if (!rows[0]) return reply.code(404).send(NOT_FOUND);
      await changed(req.user.id);
      return rows[0];
    },
  );

  app.delete<{ Params: { id: number } }>("/sections/:id", { preHandler: requireUser, schema: { params: params("id") } }, async (req, reply) => {
    // Its conversations go back to their usual place (the foreign key sets their section to none).
    const { rowCount } = await db.query("DELETE FROM sidebar_sections WHERE id = $1 AND user_id = $2", [req.params.id, req.user.id]);
    if (!rowCount) return reply.code(404).send(NOT_FOUND);
    await changed(req.user.id);
    return reply.code(204).send();
  });

  app.put<{ Params: { id: number }; Body: { sectionId: number | null } }>(
    "/conversations/:id/section",
    {
      preHandler: member,
      schema: {
        params: params("id"),
        body: { type: "object", required: ["sectionId"], additionalProperties: false, properties: { sectionId: { type: ["integer", "null"], minimum: 1 } } },
      },
    },
    async (req, reply) => {
      const { sectionId } = req.body;
      if (sectionId !== null) {
        const mine = (await db.query("SELECT 1 FROM sidebar_sections WHERE id = $1 AND user_id = $2", [sectionId, req.user.id])).rowCount;
        if (!mine) return reply.code(404).send(NOT_FOUND); // someone else's section is as good as none
      }
      await db.query("UPDATE members SET section_id = $3 WHERE conversation_id = $1 AND user_id = $2", [req.params.id, req.user.id, sectionId]);
      await changed(req.user.id);
      return { conversationId: req.params.id, sectionId };
    },
  );

  // ---- every file in the conversations I am in, newest first (the Files page)
  app.get<{ Querystring: { before?: number } }>(
    "/files",
    { preHandler: requireUser, schema: { querystring: { type: "object", properties: { before: id } } } },
    async (req) =>
      (await db.query(
        `SELECT f.id::int AS id, f.name, f.size::int AS size, f.mime, f.uploader_id::int AS "uploaderId",
           f.message_id::int AS "messageId", f.conversation_id::int AS "conversationId", f.created_at AS "createdAt"
         FROM files f
         JOIN messages m ON m.id = f.message_id AND m.deleted_at IS NULL
         JOIN members me ON me.conversation_id = f.conversation_id AND me.user_id = $1
         WHERE ($2::bigint IS NULL OR f.id < $2)
         ORDER BY f.id DESC LIMIT 100`,
        [req.user.id, req.query.before ?? null],
      )).rows,
  );
}
