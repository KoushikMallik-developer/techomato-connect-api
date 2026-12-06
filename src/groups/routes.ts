import type { FastifyInstance } from "fastify";
import { requireUser } from "../auth/guard.js";
import { publish } from "../live/publish.js";

export type Group = { id: number; handle: string; name: string; createdBy: number | null; memberIds: number[] };

const HANDLE = "^[a-z0-9_-]{1,40}$";
const id = { type: "integer", minimum: 1 };
const params = (...names: string[]) => ({ type: "object", required: names, properties: Object.fromEntries(names.map((n) => [n, id])) });
const select = `SELECT g.id::int AS id, g.handle, g.name, g.created_by::int AS "createdBy",
  (SELECT coalesce(array_agg(user_id::int ORDER BY user_id), '{}') FROM user_group_members WHERE group_id = g.id) AS "memberIds"
  FROM user_groups g`;
const TAKEN = { error: "That handle is taken" };
const NOT_FOUND = { error: "Not found" };
const taken = (err: unknown) => (err as { code?: string }).code === "23505";

/** User groups: anyone may create one or change its members; admins may delete. Groups are visible to everyone. */
export async function groupRoutes(app: FastifyInstance) {
  const { db } = app;
  const get = async (groupId: number) => (await db.query<Group>(`${select} WHERE g.id = $1`, [groupId])).rows[0];
  const changed = async (groupId: number) => {
    const group = await get(groupId);
    await publish(app, null, { type: "group.updated", group });
    return group;
  };

  app.get("/groups", { preHandler: requireUser }, async () => (await db.query<Group>(`${select} ORDER BY g.handle`)).rows);

  app.post<{ Body: { handle: string; name: string } }>(
    "/groups",
    {
      preHandler: requireUser,
      schema: {
        body: {
          type: "object", required: ["handle", "name"], additionalProperties: false,
          properties: { handle: { type: "string", pattern: HANDLE }, name: { type: "string", minLength: 1, maxLength: 80 } },
        },
      },
    },
    async (req, reply) => {
      try {
        const { rows } = await db.query<{ id: number }>(
          "INSERT INTO user_groups (handle, name, created_by) VALUES ($1, $2, $3) RETURNING id::int AS id",
          [req.body.handle, req.body.name, req.user.id],
        );
        return reply.code(201).send(await changed(rows[0].id));
      } catch (err) {
        if (taken(err)) return reply.code(409).send(TAKEN);
        throw err;
      }
    },
  );

  app.patch<{ Params: { id: number }; Body: { handle?: string; name?: string } }>(
    "/groups/:id",
    {
      preHandler: requireUser,
      schema: {
        params: params("id"),
        body: {
          type: "object", minProperties: 1, additionalProperties: false,
          properties: { handle: { type: "string", pattern: HANDLE }, name: { type: "string", minLength: 1, maxLength: 80 } },
        },
      },
    },
    async (req, reply) => {
      try {
        const { rowCount } = await db.query("UPDATE user_groups SET handle = coalesce($2, handle), name = coalesce($3, name) WHERE id = $1", [
          req.params.id, req.body.handle ?? null, req.body.name ?? null,
        ]);
        if (!rowCount) return reply.code(404).send(NOT_FOUND);
      } catch (err) {
        if (taken(err)) return reply.code(409).send(TAKEN);
        throw err;
      }
      return changed(req.params.id);
    },
  );

  app.put<{ Params: { id: number; userId: number } }>(
    "/groups/:id/members/:userId",
    { preHandler: requireUser, schema: { params: params("id", "userId") } },
    async (req, reply) => {
      if (!(await get(req.params.id))) return reply.code(404).send(NOT_FOUND);
      const { rowCount } = await db.query(
        "INSERT INTO user_group_members (group_id, user_id) SELECT $1, id FROM users WHERE id = $2 AND deactivated_at IS NULL ON CONFLICT DO NOTHING",
        [req.params.id, req.params.userId],
      );
      const group = rowCount ? await changed(req.params.id) : await get(req.params.id);
      if (!group.memberIds.includes(req.params.userId)) return reply.code(400).send({ error: "Unknown or deactivated person" });
      return group;
    },
  );

  app.delete<{ Params: { id: number; userId: number } }>(
    "/groups/:id/members/:userId",
    { preHandler: requireUser, schema: { params: params("id", "userId") } },
    async (req, reply) => {
      if (!(await get(req.params.id))) return reply.code(404).send(NOT_FOUND);
      await db.query("DELETE FROM user_group_members WHERE group_id = $1 AND user_id = $2", [req.params.id, req.params.userId]);
      return changed(req.params.id);
    },
  );

  app.delete<{ Params: { id: number } }>("/groups/:id", { preHandler: requireUser, schema: { params: params("id") } }, async (req, reply) => {
    if (!req.user.isAdmin) return reply.code(403).send({ error: "Only an admin can delete a group" });
    const { rowCount } = await db.query("DELETE FROM user_groups WHERE id = $1", [req.params.id]);
    if (!rowCount) return reply.code(404).send(NOT_FOUND);
    await publish(app, null, { type: "group.deleted", id: req.params.id });
    return reply.code(204).send();
  });
}
