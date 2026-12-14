import type { FastifyInstance } from "fastify";
import { requireUser } from "../auth/guard.js";
import { messageCols, type Message } from "../messages/query.js";

export type Query = { text: string | null; in: string | null; from: string | null; before: string | null; after: string | null; hasFile: boolean };

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Splits `budget in:#random from:@ana before:2026-12-01 has:file` into words and filters. */
export function parseQuery(q: string): Query {
  const out: Query = { text: null, in: null, from: null, before: null, after: null, hasFile: false };
  const words: string[] = [];
  for (const w of q.trim().split(/\s+/).filter(Boolean)) {
    const [key, ...rest] = w.split(":");
    const v = rest.join(":");
    if (key === "in" && v) out.in = v.replace(/^#/, "").toLowerCase();
    else if (key === "from" && v) out.from = v.replace(/^@/, "").toLowerCase();
    else if (key === "before" && DATE.test(v)) out.before = v;
    else if (key === "after" && DATE.test(v)) out.after = v;
    else if (w === "has:file") out.hasFile = true;
    else words.push(w);
  }
  out.text = words.length ? words.join(" ") : null;
  return out;
}

export async function searchRoutes(app: FastifyInstance) {
  app.get<{ Querystring: { q: string; before?: number } }>(
    "/search",
    {
      preHandler: requireUser,
      schema: {
        querystring: {
          type: "object", required: ["q"],
          properties: { q: { type: "string", maxLength: 500 }, before: { type: "integer", minimum: 1 } },
        },
      },
    },
    async (req) => {
      const p = parseQuery(req.query.q);
      if (!p.text && !p.in && !p.from && !p.hasFile) return { messages: [] };
      // Scope: conversations I am in, plus public channels (as Slack does). Never other private ones.
      const { rows } = await app.db.query<Message>(
        `SELECT ${messageCols} FROM messages m
         JOIN conversations c ON c.id = m.conversation_id
         LEFT JOIN members me ON me.conversation_id = c.id AND me.user_id = $1
         WHERE m.deleted_at IS NULL AND m.kind = 'message'
           AND (me.user_id IS NOT NULL OR (c.kind = 'channel' AND NOT c.is_private))
           -- two index-friendly lookups instead of one OR, which would scan every message
           AND ($2::text IS NULL OR m.id IN (
                 SELECT id FROM messages WHERE search @@ websearch_to_tsquery('simple', $2)
                 UNION SELECT message_id FROM files WHERE message_id IS NOT NULL AND name ILIKE '%' || $9 || '%'))
           AND ($3::text IS NULL OR (c.kind = 'channel' AND c.name = $3))
           AND ($4::text IS NULL OR m.user_id IN (SELECT id FROM users WHERE email = $4 OR split_part(email, '@', 1) = $4))
           AND ($5::date IS NULL OR m.created_at < $5::date)
           AND ($6::date IS NULL OR m.created_at >= $6::date + 1)
           AND ($7::bigint IS NULL OR m.id < $7)
           AND (NOT $8::boolean OR EXISTS (SELECT 1 FROM files f WHERE f.message_id = m.id))
         ORDER BY m.id DESC LIMIT 20`,
        [req.user.id, p.text, p.in, p.from, p.before, p.after, req.query.before ?? null, p.hasFile, p.text?.replace(/[\\%_]/g, (c) => "\\" + c) ?? null],
      );
      return { messages: rows };
    },
  );
}
