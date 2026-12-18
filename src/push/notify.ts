import type { FastifyInstance } from "fastify";
import type { LiveEvent } from "../live/publish.js";
import type { Message } from "../messages/query.js";
import { sendPush } from "./fcm.js";

type Who = { sql: string; args: unknown[] };

// People who have not paused notifications, with the phones of their live sign-ins.
const phones = `SELECT d.token FROM devices d JOIN sessions s ON s.id = d.session_id JOIN users u ON u.id = s.user_id
  WHERE s.expires_at > now() AND u.deactivated_at IS NULL AND (u.paused_until IS NULL OR u.paused_until <= now())`;

/** Members of the conversation (but not the author) who have not muted it and whose setting matches `hears`. */
function members(m: Message, only: number[] | null, hears: string, also = ""): Who {
  return {
    sql: `${phones} AND u.id <> $1 AND ($3::bigint[] IS NULL OR u.id = ANY($3)) AND EXISTS (
      SELECT 1 FROM members me JOIN conversations c ON c.id = me.conversation_id
      WHERE me.conversation_id = $2 AND me.user_id = u.id AND NOT coalesce(me.muted, false)
        AND coalesce(me.notify, CASE WHEN c.kind = 'dm' THEN 'all' ELSE 'mentions' END) ${hears})${also}`,
    args: [m.userId, m.conversationId, only],
  };
}

const NOT_SILENT = "<> 'nothing'";
const inChannel = (m: Message) => m.parentId === null || m.alsoInChannel;
const these = (ids: number[]): Who => ({ sql: `${phones} AND u.id = ANY($1::bigint[])`, args: [ids] });

/** Which phones a live event is for, by the person's own settings, and the ids the phone needs to fetch the text. Null: nobody. */
function plan(event: LiveEvent): { who: Who; data: Record<string, string> } | null {
  const note = (type: string, m: Message) => ({ type, conversationId: String(m.conversationId), messageId: String(m.id) });
  const m = event.message as Message;
  const to = event.to as number[];
  switch (event.type) {
    case "message.created":
      if (m.kind === "huddle_started") return { who: members(m, null, NOT_SILENT), data: note("huddle", m) };
      // A thread reply that stays in its thread is for followers: the thread.reply event.
      if (m.kind !== "message" || !inChannel(m)) return null;
      return { who: members(m, null, "= 'all'"), data: note("message", m) };
    case "mention": // skips the phones the message itself already reached: "all" in the channel, followers in a thread
      return {
        who: inChannel(m) ? members(m, to, "= 'mentions'")
          : members(m, to, NOT_SILENT, ` AND NOT EXISTS (SELECT 1 FROM thread_followers f WHERE f.message_id = ${Number(m.parentId)} AND f.user_id = u.id)`),
        data: note("message", m),
      };
    case "thread.reply":
      return { who: members(m, to, NOT_SILENT), data: note("message", m) };
    case "huddle.ring": // goes through mute, not through paused notifications
      return { who: these(to), data: { type: "ring", conversationId: String(event.conversationId), fromUserId: String(event.fromUserId) } };
    case "reminder": {
      const r = (event.reminder as { message: Message }).message;
      return { who: these(to), data: note("reminder", r) };
    }
    default:
      return null;
  }
}

/** Called for every published event. Not awaited: a slow Firebase never delays posting. */
export function push(app: FastifyInstance, event: LiveEvent): void {
  const fcm = app.config.fcm;
  const p = fcm && plan(event);
  if (!fcm || !p) return;
  void (async () => {
    const { rows } = await app.db.query<{ token: string }>(p.who.sql, p.who.args);
    // shortcut: one request after another, fine for a team; batch or queue for hundreds of phones per message
    for (const { token } of rows) {
      try {
        if ((await sendPush(fcm, token, p.data)) === "gone") await app.db.query("DELETE FROM devices WHERE token = $1", [token]);
      } catch (err) {
        app.log.error(err); // one bad token or a Firebase hiccup must not stop the rest
      }
    }
  })().catch((err) => app.log.error(err));
}
