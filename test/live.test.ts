import { afterAll, afterEach, expect, test } from "vitest";
import { randomUUID } from "node:crypto";
import net from "node:net";
import type { Config } from "../src/config.js";
import WebSocket from "ws";
import { buildApp } from "../src/app.js";
import { makeApp, signIn, testConfig } from "./helpers.js";

type Frame = { type: string; [k: string]: any };
const sockets: WebSocket[] = [];
afterEach(() => sockets.splice(0).forEach((s) => s.terminate()));

const until = async (check: () => boolean, ms = 3000) => {
  for (const end = Date.now() + ms; !check(); ) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
};
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function setup(overrides: Partial<Config> = {}) {
  const a = await makeApp(overrides);
  const b = await buildApp(testConfig(overrides));
  afterAll(() => b.close());
  const urls = [] as string[];
  for (const app of [a, b]) urls.push((await app.listen({ host: "127.0.0.1", port: 0 })).replace("http", "ws") + "/ws");
  const ana = await signIn(a, "ana@techomato.com");
  const ben = await signIn(a, "ben@techomato.com");
  const cara = await signIn(a, "cara@techomato.com");
  const call = (app: typeof a, who: { cookie: string }, method: "GET" | "POST", url: string, payload?: object) =>
    app.inject({ method, url, headers: { origin: a.config.webOrigin, cookie: who.cookie }, payload });

  /** A socket on instance 0 (A) or 1 (B); resolves once open. */
  const connect = async (who: { cookie?: string }, instance = 0, origin = a.config.webOrigin) => {
    const ws = new WebSocket(urls[instance], { headers: { origin, ...(who.cookie ? { cookie: who.cookie } : {}) } });
    sockets.push(ws);
    const frames: Frame[] = [];
    const closed = new Promise<number>((r) => ws.on("close", (code) => r(code)));
    ws.on("message", (d) => frames.push(JSON.parse(String(d))));
    await new Promise<void>((res, rej) => {
      ws.on("open", () => res());
      ws.on("error", rej);
    });
    // Membership loads right after the upgrade; give it a moment before events start.
    await pause(150);
    return { ws, frames, closed, of: (type: string) => frames.filter((f) => f.type === type) };
  };
  return { a, b, urls, ana, ben, cara, call, connect };
}

test("a message sent on instance B reaches a member on A exactly once and never a non-member", async () => {
  const { a, b, ana, ben, cara, call, connect } = await setup();
  const dm = (await call(a, ben, "POST", "/dms", { userIds: [ana.user.id] })).json().id;
  const anaSock = await connect(ana, 0);
  const anaOnB = await connect(ana, 1); // on the publishing instance too: delivered once there as well
  const caraSock = await connect(cara, 0);
  const sent = await call(b, ben, "POST", `/conversations/${dm}/messages`, { body: "hi ana", clientId: randomUUID() });
  expect(sent.statusCode).toBe(201);
  await until(() => anaSock.of("message.created").length > 0);
  await pause(300);
  expect(anaSock.of("message.created")).toEqual([{ type: "message.created", message: sent.json() }]);
  expect(anaOnB.of("message.created")).toEqual([{ type: "message.created", message: sent.json() }]);
  expect(caraSock.of("message.created")).toEqual([]);
  expect(a.publishedEvents.some((e) => e.event.type === "message.created")).toBe(false); // published on B
  expect(b.publishedEvents.map((e) => e.event.type)).toContain("message.created");
});

test("upgrade from another Origin is refused with 403; no session is accepted then closed with 4401", async () => {
  const { urls, ana, connect } = await setup();
  const status = await new Promise<number>((r) => {
    const ws = new WebSocket(urls[0], { headers: { origin: "https://evil.test", cookie: ana.cookie } });
    ws.on("error", () => {});
    ws.on("unexpected-response", (req, res) => {
      req.destroy();
      r(res.statusCode!);
    });
    ws.on("open", () => r(101));
  });
  expect(status).toBe(403);
  expect(await (await connect({})).closed).toBe(4401);
  expect(await (await connect({ cookie: "connect_session=nope" }, 1)).closed).toBe(4401);
});

test("typing reaches the other member, not the sender, at most once per 2 s; non-members can't type", async () => {
  const { a, ana, ben, cara, call, connect } = await setup();
  const dm = (await call(a, ben, "POST", "/dms", { userIds: [ana.user.id] })).json().id;
  const anaSock = await connect(ana, 0);
  const benSock = await connect(ben, 1);
  const caraSock = await connect(cara, 0);
  benSock.ws.send(JSON.stringify({ type: "typing", conversationId: dm }));
  benSock.ws.send(JSON.stringify({ type: "typing", conversationId: dm }));
  caraSock.ws.send(JSON.stringify({ type: "typing", conversationId: dm }));
  await until(() => anaSock.of("typing").length > 0);
  await pause(300);
  expect(anaSock.of("typing")).toEqual([{ type: "typing", conversationId: dm, userId: ben.user.id }]);
  expect(benSock.of("typing")).toEqual([]);
  expect(caraSock.of("typing")).toEqual([]);
});

test("deactivating ben closes his socket with 4401", async () => {
  const { a, ana, ben, call, connect } = await setup();
  const benSock = await connect(ben, 1);
  expect((await call(a, ana, "POST", `/admin/users/${ben.user.id}/deactivate`)).statusCode).toBe(200);
  expect(await benSock.closed).toBe(4401);
});

test("presence: ana goes online when her socket opens and offline after it closes", async () => {
  const { a, ana, cara, connect } = await setup();
  const caraSock = await connect(cara, 1);
  const anaSock = await connect(ana, 0);
  const anaPresence = () => caraSock.of("presence").filter((f) => f.userId === ana.user.id).map((f) => f.status);
  await until(() => anaPresence().length === 1);
  expect(anaPresence()).toEqual(["online"]);
  expect(Number(await a.redis.get(`presence:${ana.user.id}`))).toBeGreaterThan(Date.now() - 5000);
  // A newcomer learns who is already online.
  const late = await connect(cara, 0);
  expect(late.of("presence")).toContainEqual({ type: "presence", userId: ana.user.id, status: "online" });
  anaSock.ws.close();
  await until(() => anaPresence().length === 2);
  expect(anaPresence()).toEqual(["online", "offline"]);
  // "Last seen" reads this; it is written before the offline event goes out
  expect((await a.db.query("SELECT last_seen_at FROM users WHERE id = $1", [ana.user.id])).rows[0].last_seen_at).not.toBeNull();
});

test("read goes only to the reader's own sockets, without userId", async () => {
  const { a, ana, ben, call, connect } = await setup();
  const gen = (await a.db.query("SELECT id::int FROM conversations WHERE name = 'general'")).rows[0].id;
  const m = (await call(a, ben, "POST", `/conversations/${gen}/messages`, { body: "x", clientId: randomUUID() })).json();
  const anaSock = await connect(ana, 1);
  const benSock = await connect(ben, 0);
  expect((await call(a, ana, "POST", `/conversations/${gen}/read`, { lastReadId: m.id })).statusCode).toBeLessThan(300);
  await until(() => anaSock.of("read").length > 0);
  await pause(200);
  expect(anaSock.of("read")).toEqual([{ type: "read", conversationId: gen, lastReadId: m.id }]);
  expect(benSock.of("read")).toEqual([]);
});

test("joining a channel starts delivery (incl. the join itself); leaving stops it after the leave event", async () => {
  const { a, b, ana, cara, call, connect } = await setup();
  const caraSock = await connect(cara, 1);
  const ch = (await call(a, ana, "POST", "/channels", { name: "news", isPrivate: false })).json().id;
  const say = (body: string) => call(b, ana, "POST", `/conversations/${ch}/messages`, { body, clientId: randomUUID() });
  await say("before");
  expect((await call(a, cara, "POST", `/channels/${ch}/join`)).statusCode).toBe(200);
  await say("after join");
  await until(() => caraSock.of("message.created").length > 0);
  expect(caraSock.of("member.joined")).toEqual([{ type: "member.joined", conversationId: ch, userId: cara.user.id }]);
  expect(caraSock.of("message.created").map((f) => f.message.body)).toEqual(["after join"]);
  expect((await call(a, cara, "POST", `/channels/${ch}/leave`)).statusCode).toBe(204);
  await until(() => caraSock.of("member.left").length > 0);
  await say("after leave");
  await pause(300);
  expect(caraSock.of("message.created").map((f) => f.message.body)).toEqual(["after join"]);

  // An invited person's sockets get the private channel's events, including the invite itself.
  const secret = (await call(a, ana, "POST", "/channels", { name: "secret", isPrivate: true })).json().id;
  await call(a, ana, "POST", `/channels/${secret}/members`, { userIds: [cara.user.id] });
  await until(() => caraSock.of("member.joined").length === 2);
  await call(b, ana, "POST", `/conversations/${secret}/messages`, { body: "psst", clientId: randomUUID() });
  await until(() => caraSock.of("message.created").length === 2);
});

test("signing out (one session or all) closes the open socket with 4401 within a tick", async () => {
  const { a, ana, call, connect } = await setup({ pingMs: 200 });
  const sock = await connect(ana, 0);
  expect((await call(a, ana, "POST", "/auth/logout")).statusCode).toBe(204);
  expect(await Promise.race([sock.closed, pause(1000).then(() => "still open")])).toBe(4401);

  const again = await signIn(a, "ana@techomato.com");
  const other = await connect(again, 1);
  expect((await call(a, again, "POST", "/auth/logout-all")).statusCode).toBe(204);
  expect(await Promise.race([other.closed, pause(1000).then(() => "still open")])).toBe(4401);
});

test("a member.left processed while the connect-time membership load is pending is not undone by it", async () => {
  const { a, b, ana, cara, call, connect } = await setup();
  const ch = (await call(a, ana, "POST", "/channels", { name: "secret", isPrivate: true })).json().id;
  await call(a, ana, "POST", `/channels/${ch}/members`, { userIds: [cara.user.id] });
  // Hold the first membership load's result (read before cara leaves) until after her leave is handled.
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let reached!: () => void;
  const loading = new Promise<void>((r) => (reached = r));
  const db = b.db as any;
  const query = db.query.bind(db);
  let held = false;
  db.query = async (...args: any[]) => {
    const result = await query(...args);
    if (!held && String(args[0]).includes("SELECT conversation_id")) {
      held = true;
      reached();
      await gate;
    }
    return result;
  };
  const caraSock = await connect(cara, 1);
  await loading;
  expect((await call(a, cara, "POST", `/channels/${ch}/leave`)).statusCode).toBe(204);
  await pause(300);
  release();
  await until(() => caraSock.of("member.left").length > 0);
  await pause(200);
  await call(a, ana, "POST", `/conversations/${ch}/messages`, { body: "not for cara", clientId: randomUUID() });
  await pause(400);
  expect(caraSock.of("message.created")).toEqual([]);
});

test("app.close is not held up by a client that never answers the close handshake", async () => {
  const { ana } = await setup();
  const c = await buildApp(testConfig());
  const { port } = new URL(await c.listen({ host: "127.0.0.1", port: 0 }));
  const raw = net.connect(Number(port), "127.0.0.1");
  sockets.push({ terminate: () => raw.destroy() } as any);
  const head = [
    "GET /ws HTTP/1.1",
    "Host: 127.0.0.1",
    "Upgrade: websocket",
    "Connection: Upgrade",
    "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
    "Sec-WebSocket-Version: 13",
    `Origin: ${c.config.webOrigin}`,
    `Cookie: ${ana.cookie}`,
  ];
  // A bare socket: it never answers the server's close frame.
  raw.write(head.join("\r\n") + "\r\n\r\n");
  await new Promise<void>((r) => raw.once("data", (d) => String(d).startsWith("HTTP/1.1 101") && r()));
  await pause(150);
  const start = Date.now();
  await c.close();
  expect(Date.now() - start).toBeLessThan(3000);
}, 40_000);

test("an oversized frame closes only that socket (1009); the server keeps working", async () => {
  const { a, ana, ben, call, connect } = await setup();
  const dm = (await call(a, ben, "POST", "/dms", { userIds: [ana.user.id] })).json().id;
  const big = await connect(ben, 0);
  big.ws.send("x".repeat(5000));
  expect(await big.closed).toBe(1009);
  const anaSock = await connect(ana, 0);
  const benSock = await connect(ben, 0);
  benSock.ws.send(JSON.stringify({ type: "typing", conversationId: dm }));
  await until(() => anaSock.of("typing").length > 0);
});

test("after the Redis subscriber reconnects, open sockets are closed with 1012 so clients catch up", async () => {
  const { a, ana, connect } = await setup();
  const sock = await connect(ana, 0);
  await a.redis.client("KILL", "TYPE", "pubsub"); // drops every instance's subscriber; ioredis reconnects
  expect(await Promise.race([sock.closed, pause(3000).then(() => "still open")])).toBe(1012);
});

test("a failed membership load closes the socket with 1011", async () => {
  const { b, ana, connect } = await setup();
  const db = b.db as any;
  const query = db.query.bind(db);
  let failed = false;
  db.query = async (...args: any[]) => {
    if (!failed && String(args[0]).includes("SELECT conversation_id")) {
      failed = true;
      throw new Error("db down");
    }
    return query(...args);
  };
  const sock = await connect(ana, 1);
  expect(await Promise.race([sock.closed, pause(1000).then(() => "still open")])).toBe(1011);
});

test("a mention event reaches only the mentioned person, without the address list", async () => {
  const { a, ana, ben, cara, call, connect } = await setup();
  const gen = (await a.db.query("SELECT id::int FROM conversations WHERE name = 'general'")).rows[0].id;
  const benSock = await connect(ben, 1);
  const caraSock = await connect(cara, 0);
  await call(a, ana, "POST", `/conversations/${gen}/messages`, { body: `hi <@${ben.user.id}>`, clientId: randomUUID() });
  await until(() => benSock.of("mention").length > 0);
  await pause(200);
  expect(benSock.of("mention")[0]).not.toHaveProperty("to");
  expect(benSock.of("mention")[0].message.body).toBe(`hi <@${ben.user.id}>`);
  expect(caraSock.of("mention")).toEqual([]);
});

test("reaction and thread events reach the other members live", async () => {
  const { a, ana, ben, call, connect } = await setup();
  const gen = (await a.db.query("SELECT id::int FROM conversations WHERE name = 'general'")).rows[0].id;
  const anaSock = await connect(ana, 0);
  const m = (await call(a, ana, "POST", `/conversations/${gen}/messages`, { body: "plan?", clientId: randomUUID() })).json();
  const res = await a.inject({ method: "PUT", url: `/messages/${m.id}/reactions/${encodeURIComponent("🎉")}`, headers: { origin: a.config.webOrigin, cookie: ben.cookie } });
  expect(res.statusCode).toBe(204);
  await until(() => anaSock.of("reaction.added").length > 0);
  expect(anaSock.of("reaction.added")[0]).toMatchObject({ messageId: m.id, emoji: "🎉", userId: ben.user.id });
});
