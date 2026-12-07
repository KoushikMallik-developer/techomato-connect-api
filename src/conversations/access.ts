import type { FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";

/** Members read and write; public channels become readable after joining. */
export async function canRead(db: pg.Pool, userId: number, conversationId: number): Promise<boolean> {
  const { rowCount } = await db.query("SELECT 1 FROM members WHERE conversation_id = $1 AND user_id = $2", [conversationId, userId]);
  return rowCount === 1;
}

/** preHandler after requireUser, for routes with `:id`: 404 (never 403) unless a member, so private channels stay hidden. */
export async function requireMember(req: FastifyRequest, reply: FastifyReply) {
  const id = Number((req.params as { id: string }).id);
  if (!Number.isSafeInteger(id) || !(await canRead(req.server.db, req.user.id, id))) {
    return reply.code(404).send({ error: "Not found" });
  }
}
