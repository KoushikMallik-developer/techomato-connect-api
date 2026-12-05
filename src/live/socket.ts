import type { FastifyInstance } from "fastify";
import websocket from "@fastify/websocket";
import type { WebSocket } from "ws";
import { randomUUID } from "node:crypto";
import { COOKIE } from "../auth/guard.js";
import { userForToken } from "../auth/sessions.js";
import { subscribe } from "./bus.js";
import { publish, type LiveEvent } from "./publish.js";
import * as presence from "./presence.js";

const PING_MS = 25_000;
const OFFLINE_GRACE_MS = 1_000; // a page reload should not flash offline
const SIGNED_OUT = 4401;

/** People connected to this instance: their open sockets and the conversations they belong to. */
type Person = { sockets: Set<WebSocket>; convs: Set<number>; activeAt: number };

export async function liveRoutes(app: FastifyInstance) {
  const people = new Map<number, Person>();
  const instance = randomUUID();
  const alive = new WeakSet<WebSocket>();
  let closing = false;
  const fail = (err: unknown) => app.log.error(err);

  const loadConvs = async (userId: number) => {
    const { rows } = await app.db.query<{ id: number }>("SELECT conversation_id::int AS id FROM members WHERE user_id = $1", [userId]);
    const person = people.get(userId);
    if (person) person.convs = new Set(rows.map((r) => r.id));
  };
  const send = (ws: WebSocket, frame: string) => ws.readyState === ws.OPEN && ws.send(frame);
  const sendTo = (userId: number, frame: string) => people.get(userId)?.sockets.forEach((ws) => send(ws, frame));

  await subscribe(app, async (conversationId, event: LiveEvent & Record<string, any>) => {
    if (conversationId === null) {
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
  });

  await app.register(websocket, {
    preClose(done) {
      closing = true;
      clearInterval(ticker);
      for (const ws of this.websocketServer.clients) ws.close(1001, "Server shutting down");
      this.websocketServer.close(() => done());
    },
  });

  const ticker = setInterval(() => {
    for (const [userId, person] of people) {
      for (const ws of person.sockets) {
        if (!alive.has(ws)) ws.terminate(); // no pong since the last ping
        alive.delete(ws);
        ws.ping();
      }
      presence.refresh(app, userId, instance, person.activeAt).catch(fail);
    }
  }, PING_MS);
  ticker.unref();

  app.get(
    "/ws",
    {
      websocket: true,
      // A bad Origin is refused at the upgrade; a missing session is accepted and then closed with 4401,
      // because browsers report a refused upgrade only as 1006 and would retry forever.
      preValidation: async (req, reply) => {
        if (req.headers.origin !== app.config.webOrigin) return reply.code(403).send({ error: "Forbidden" });
        const token = req.cookies[COOKIE];
        const user = token ? await userForToken(app.db, token) : null;
        if (user) req.user = { ...user, isAdmin: app.config.adminEmails.has(user.email) };
      },
    },
    (ws, req) => {
      if (!req.user) return ws.close(SIGNED_OUT, "Signed out");
      const userId = req.user.id;
      let person = people.get(userId);
      if (!person) people.set(userId, (person = { sockets: new Set(), convs: new Set(), activeAt: Date.now() }));
      person.sockets.add(ws);
      person.activeAt = Date.now();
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
        const me = people.get(userId);
        if (!me) return;
        me.sockets.delete(ws);
        if (me.sockets.size) return;
        people.delete(userId);
        if (closing) return; // shortcut: on shutdown the presence keys simply expire; clients reconnect elsewhere.
        setTimeout(() => {
          if (!closing && !people.has(userId)) presence.leave(app, userId, instance).catch(fail);
        }, OFFLINE_GRACE_MS).unref();
      });

      (async () => {
        await loadConvs(userId);
        for (const p of await presence.snapshot(app)) send(ws, JSON.stringify({ type: "presence", ...p }));
        await presence.markActive(app, userId, instance);
      })().catch(fail);
    },
  );
}
