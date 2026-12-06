import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { snapshot } from "./live/presence.js";

const TOKEN = /<@(\d{1,15})>|<!(here|channel)>|<!group:(\d{1,15})>/g;

/**
 * Who a message body mentions, as user ids: only members of the conversation (so a private
 * conversation never notifies outsiders), never the author. `<!here>` means members online now.
 */
export async function resolveMentions(app: FastifyInstance, db: pg.Pool | pg.PoolClient, conversationId: number, body: string, authorId: number): Promise<number[]> {
  const users = new Set<number>();
  const groups: number[] = [];
  let here = false, all = false;
  for (const m of body.matchAll(TOKEN)) {
    if (m[1]) users.add(Number(m[1]));
    else if (m[2] === "here") here = true;
    else if (m[2] === "channel") all = true;
    else groups.push(Number(m[3]));
  }
  if (!users.size && !groups.length && !here && !all) return [];
  const members = (await db.query<{ id: number }>("SELECT user_id::int AS id FROM members WHERE conversation_id = $1", [conversationId])).rows.map((r) => r.id);
  const out = new Set<number>();
  if (all) members.forEach((id) => out.add(id));
  if (here) {
    const online = new Set((await snapshot(app)).filter((p) => p.status === "online").map((p) => p.userId));
    members.filter((id) => online.has(id)).forEach((id) => out.add(id));
  }
  if (groups.length) {
    const { rows } = await db.query<{ id: number }>("SELECT DISTINCT user_id::int AS id FROM user_group_members WHERE group_id = ANY($1::bigint[])", [groups]);
    rows.forEach((r) => users.add(r.id));
  }
  const isMember = new Set(members);
  users.forEach((id) => isMember.has(id) && out.add(id));
  out.delete(authorId);
  return [...out];
}
