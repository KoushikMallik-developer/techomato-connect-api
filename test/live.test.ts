import { afterAll, afterEach, expect, test } from "vitest";
import { randomUUID } from "node:crypto";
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

async function setup() {
  const a = await makeApp();
  const b = await buildApp(testConfig());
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
