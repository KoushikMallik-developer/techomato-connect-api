import type { FastifyInstance } from "fastify";
import websocket from "@fastify/websocket";
import type { WebSocket } from "ws";
import { randomUUID } from "node:crypto";
import { isApp, sessionToken } from "../auth/guard.js";
import { hashToken, userForToken } from "../auth/sessions.js";
import { subscribe } from "./bus.js";
import { publish, type LiveEvent } from "./publish.js";
import * as presence from "./presence.js";

const CLOSE_WAIT_MS = 2_000; // then stragglers are cut off, well inside the platform's 30 s stop window
const OFFLINE_GRACE_MS = 1_000; // a page reload should not flash offline
const SIGNED_OUT = 4401;

/** People connected to this instance: their open sockets and the conversations they belong to. */
type Person = { sockets: Set<WebSocket>; convs: Set<number>; activeAt: number };

export async function liveRoutes(app: FastifyInstance) {
  const people = new Map<number, Person>();
  const instance = randomUUID();
  const alive = new WeakSet<WebSocket>();
  const sessions = new Map<WebSocket, string>(); // every open socket's session token hash
  let closing = false;
  const fail = (err: unknown) => app.log.error(err);

  const memberships = async (userId: number) =>
    new Set((await app.db.query<{ id: number }>("SELECT conversation_id::int AS id FROM members WHERE user_id = $1", [userId])).rows.map((r) => r.id));
  const loadConvs = async (userId: number) => {
    const convs = await memberships(userId);
    const person = people.get(userId);
    if (person) person.convs = convs;
  };
  const send = (ws: WebSocket, frame: string) => ws.readyState === ws.OPEN && ws.send(frame);
  const sendTo = (userId: number, frame: string) => people.get(userId)?.sockets.forEach((ws) => send(ws, frame));

  const enqueue = await subscribe(app, async (conversationId, event: LiveEvent & Record<string, any>) => {
    if (conversationId === null) {
      if (Array.isArray(event.to)) {
        const { to, ...rest } = event; // addressed to these people only
        const frame = JSON.stringify(rest);
        for (const userId of to as number[]) sendTo(userId, frame);
        return;
      }
      if (event.type === "read") {
        const { userId, ...frame } = event;
        return sendTo(userId, JSON.stringify(frame));
      }
      if (event.type === "user.deactivated") {
        people.get(event.userId)?.sockets.forEach((ws) => ws.close(SIGNED_OUT, "Signed out"));
        return;
      }
      const frame = JSON.stringify(event);
      for (const person of people.values()) person.sockets.forEach((ws) => send(ws, frame));
      return;
    }
    // Whoever joins starts receiving the conversation with this very event; a leaver still gets theirs.
    const concerned: number[] =
      event.type === "conversation.created" ? event.conversation.memberIds : event.type.startsWith("member.") ? [event.userId] : [];
    const here = concerned.filter((id) => people.has(id));
    if (event.type !== "member.left") for (const id of here) await loadConvs(id);
    const frame = JSON.stringify(event);
    for (const [userId, person] of people) {
      if (!person.convs.has(conversationId)) continue;
      if (event.type === "typing" && userId === event.userId) continue;
      person.sockets.forEach((ws) => send(ws, frame));
    }
    if (event.type === "member.left") for (const id of here) await loadConvs(id);
  }, () => sessions.forEach((_hash, ws) => ws.close(1012, "Reconnect to catch up")));

  await app.register(websocket, {
    options: { maxPayload: 4096 },
    preClose(done) {
      closing = true;
      clearInterval(ticker);
      const { clients } = this.websocketServer;
      for (const ws of clients) ws.close(1001, "Server shutting down");
      const cutOff = setTimeout(() => clients.forEach((ws) => ws.terminate()), CLOSE_WAIT_MS);
      this.websocketServer.close(() => {
        clearTimeout(cutOff);
        done();
      });
    },
  });

  // Signed out, signed out everywhere or expired: close with 4401. One query for all local sockets.
  const checkSessions = async () => {
    if (!sessions.size) return;
    const { rows } = await app.db.query<{ token_hash: string }>(
      "SELECT token_hash FROM sessions WHERE token_hash = ANY($1) AND expires_at > now()",
      [[...new Set(sessions.values())]],
    );
    const valid = new Set(rows.map((r) => r.token_hash));
    for (const [ws, hash] of sessions) if (!valid.has(hash)) ws.close(SIGNED_OUT, "Signed out");
  };

  const ticker = setInterval(() => {
    for (const [userId, person] of people) {
      for (const ws of person.sockets) {
        if (!alive.has(ws)) ws.terminate(); // no pong since the last ping
        alive.delete(ws);
        ws.ping();
      }
      presence.refresh(app, userId, instance, person.activeAt).catch(fail);
    }
    checkSessions().catch(fail);
  }, app.config.pingMs ?? 25_000);
  ticker.unref();

  app.get(
    "/ws",
    {
      websocket: true,
      // A bad Origin is refused at the upgrade; a missing session is accepted and then closed with 4401,
      // because browsers report a refused upgrade only as 1006 and would retry forever.
      preValidation: async (req, reply) => {
        if (req.headers.origin !== app.config.webOrigin && !isApp(req)) return reply.code(403).send({ error: "Forbidden" });
        const token = sessionToken(req);
        const user = token ? await userForToken(app.db, token) : null;
        if (user) req.user = { ...user, isAdmin: app.config.adminEmails.has(user.email) };
      },
    },
    (ws, req) => {
      if (!req.user) return ws.close(SIGNED_OUT, "Signed out");
      const userId = req.user.id;
      sessions.set(ws, hashToken(sessionToken(req)!));
      alive.add(ws);
      ws.on("pong", () => alive.add(ws));

      ws.on("message", (data) => {
        let msg: { type?: unknown; conversationId?: unknown };
        try {
          msg = JSON.parse(String(data));
        } catch {
          return;
        }
        const me = people.get(userId);
        if (msg?.type === "active" && me) {
          me.activeAt = Date.now();
          presence.markActive(app, userId, instance).catch(fail);
        } else if (msg?.type === "typing" && typeof msg.conversationId === "number" && me?.convs.has(msg.conversationId)) {
          const conversationId = msg.conversationId;
          // At most one per 2 s per person and conversation, across tabs and instances.
          app.redis
            .set(`typing:${userId}:${conversationId}`, 1, "PX", 2000, "NX")
            .then((fresh) => fresh && publish(app, conversationId, { type: "typing", conversationId, userId }))
            .catch(fail);
        }
      });

      ws.on("close", () => {
        sessions.delete(ws);
        const me = people.get(userId);
        if (!me?.sockets.delete(ws) || me.sockets.size) return;
        people.delete(userId);
        if (closing) return; // shortcut: on shutdown the presence keys simply expire; clients reconnect elsewhere.
        setTimeout(() => {
          if (!closing && !people.has(userId)) presence.leave(app, userId, instance).catch(fail);
        }, OFFLINE_GRACE_MS).unref();
      });

      // Load membership in event order and only then start delivering, so no event in between is lost
      // and a load read before a later member.* event cannot overwrite that event's refresh.
      enqueue(async () => {
        let convs: Set<number>;
        try {
          convs = await memberships(userId);
        } catch (err) {
          fail(err);
          return ws.close(1011, "Try again"); // otherwise the socket stays open but never gets events
        }
        if (ws.readyState !== ws.OPEN) return;
        let person = people.get(userId);
        if (!person) people.set(userId, (person = { sockets: new Set(), convs, activeAt: Date.now() }));
        person.convs = convs;
        person.sockets.add(ws);
        person.activeAt = Date.now();
        (async () => {
          for (const p of await presence.snapshot(app)) send(ws, JSON.stringify({ type: "presence", ...p }));
          await presence.markActive(app, userId, instance);
        })().catch(fail);
      });
    },
  );
}
