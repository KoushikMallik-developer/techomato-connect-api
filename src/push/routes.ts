import type { FastifyInstance } from "fastify";
import { requireUser, sessionToken } from "../auth/guard.js";
import { hashToken } from "../auth/sessions.js";
import { canRead } from "../conversations/access.js";
import { findMessage } from "../messages/query.js";

const id = { type: "integer", minimum: 1, maximum: 2_000_000_000 };
type Query = { type: "message" | "huddle" | "reminder" | "ring"; conversationId: number; messageId?: number; fromUserId?: number };

export async function pushRoutes(app: FastifyInstance) {
  const { db } = app;

  /** A phone tells the server its Firebase token, so it can be notified while the app is closed. */
  app.put<{ Body: { token: string } }>(
    "/devices",
    { preHandler: requireUser, schema: { body: { type: "object", required: ["token"], additionalProperties: false, properties: { token: { type: "string", minLength: 20, maxLength: 4096 } } } } },
    async (req, reply) => {
      await db.query(
        `INSERT INTO devices (token, session_id) SELECT $1, id FROM sessions WHERE token_hash = $2
         ON CONFLICT (token) DO UPDATE SET session_id = EXCLUDED.session_id`,
        [req.body.token, hashToken(sessionToken(req)!)],
      );
      return reply.code(204).send();
    },
  );

  /** The words for one push: it carries ids only, and the phone asks here for the title and text. */
  app.get<{ Querystring: Query }>(
    "/push/note",
    { preHandler: requireUser, schema: { querystring: { type: "object", required: ["type", "conversationId"], properties: { type: { enum: ["message", "huddle", "reminder", "ring"] }, conversationId: id, messageId: id, fromUserId: id } } } },
    async (req, reply) => {
      const { type, conversationId, messageId, fromUserId } = req.query;
      const gone = () => reply.code(404).send({ error: "Not found" });
      if (!(await canRead(db, req.user.id, conversationId))) return gone();
      const nameOf = async (userId: number) => (await db.query<{ n: string }>("SELECT display_name AS n FROM users WHERE id = $1", [userId])).rows[0]?.n ?? "Someone";
      if (type === "ring") return { title: "Incoming huddle", text: `${await nameOf(fromUserId ?? 0)} is calling you` };
      const m = messageId ? await findMessage(db, messageId) : undefined;
      if (!m || m.deletedAt || m.conversationId !== conversationId) return gone();
      // Mentions read as names, not as the <@id> markers stored in the body.
      const ids = [...m.body.matchAll(/<@(\d{1,9})>/g)].map((x) => Number(x[1]));
      const people = new Map((await db.query<{ id: number; n: string }>("SELECT id::int, display_name AS n FROM users WHERE id = ANY($1::bigint[])", [ids])).rows.map((r) => [r.id, r.n]));
      const body = m.body
        .replace(/<@(\d+)>/g, (_, i) => `@${people.get(Number(i)) ?? "someone"}`)
        .replace(/<!(here|channel)>/g, "@$1")
        .replace(/<!group:\d+>/g, "@group") || "(a file)";
      const conv = (await db.query<{ kind: string; name: string }>("SELECT kind, name FROM conversations WHERE id = $1", [conversationId])).rows[0];
      const sender = await nameOf(m.userId);
      const channel = conv.kind === "channel";
      const text = (channel && type === "message" ? `${sender}: ${body}` : body).replace(/\n/g, " ");
      return {
        title: type === "reminder" ? "Reminder" : channel ? `# ${conv.name}` : sender,
        text: text.length > 140 ? `${text.slice(0, 140)}…` : text,
      };
    },
  );
}
