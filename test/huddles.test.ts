import { expect, test } from "vitest";
import { TokenVerifier } from "livekit-server-sdk";
import { makeApp, signIn } from "./helpers.js";
import { ended, lasted, sweepHuddles } from "../src/huddles/routes.js";

type Who = { cookie: string; user: { id: number } };
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function setup(over = {}) {
  const app = await makeApp({ huddleTtlMs: 300, huddleSweepMs: 3_600_000, ...over }); // tests sweep by hand
  const ana = await signIn(app, "ana@techomato.com");
  const ben = await signIn(app, "ben@techomato.com");
  const cara = await signIn(app, "cara@techomato.com");
  const call = (who: Who, method: "GET" | "POST", url: string, payload?: object) =>
    app.inject({ method, url, headers: { origin: app.config.webOrigin, cookie: who.cookie }, payload });
  const gen = (await app.db.query("SELECT id::int FROM conversations WHERE name = 'general'")).rows[0].id as number;
  const events = (type: string) => app.publishedEvents.filter((e) => e.event.type === type).map((e) => e.event as any);
  return { app, ana, ben, cara, call, gen, events };
}

test("joining gives a LiveKit token for this conversation's room and announces who is in", async () => {
  const { app, ana, ben, call, gen, events } = await setup();
  const res = await call(ana, "POST", `/conversations/${gen}/huddle/join`);
  expect(res.statusCode).toBe(200);
  const { url, token } = res.json();
  expect(url).toBe(app.config.livekit!.url);
  const claims = await new TokenVerifier(app.config.livekit!.apiKey, app.config.livekit!.apiSecret).verify(token);
  expect(claims.sub).toBe(String(ana.user.id));
  expect(claims.video).toMatchObject({ room: `conv-${gen}`, roomJoin: true, canPublish: true, canSubscribe: true });
  expect(claims.exp! - claims.nbf!).toBeLessThanOrEqual(6 * 3600);
  expect(events("huddle.updated").at(-1)).toMatchObject({ conversationId: gen, userIds: [ana.user.id] });
  await call(ben, "POST", `/conversations/${gen}/huddle/join`);
  expect((await call(ben, "GET", "/huddles")).json()).toEqual([{ conversationId: gen, userIds: [ana.user.id, ben.user.id] }]);
  expect(events("huddle.ring")).toEqual([]); // channels do not ring
  expect((await call(ana, "POST", `/conversations/${gen}/huddle/leave`)).statusCode).toBe(204);
  expect(events("huddle.updated").at(-1).userIds).toEqual([ben.user.id]);
});

test("non-members, archived channels and a full huddle are refused", async () => {
  const { app, ana, cara, call } = await setup({ huddleMax: 1 });
  const priv = (await call(ana, "POST", "/channels", { name: "war-room", isPrivate: true })).json().id;
  expect((await call(cara, "POST", `/conversations/${priv}/huddle/join`)).statusCode).toBe(404);
  const pub = (await call(ana, "POST", "/channels", { name: "old", isPrivate: false })).json().id;
  await call(cara, "POST", `/channels/${pub}/join`);
  await call(ana, "POST", `/conversations/${pub}/huddle/join`);
  expect((await call(cara, "POST", `/conversations/${pub}/huddle/join`)).statusCode).toBe(409);
  expect((await call(ana, "POST", `/conversations/${pub}/huddle/join`)).statusCode).toBe(200); // rejoining is fine
  await call(ana, "POST", `/channels/${pub}/archive`);
  expect((await call(ana, "POST", `/conversations/${pub}/huddle/join`)).statusCode).toBe(403);
  expect((await call(cara, "GET", "/huddles")).json().some((h: any) => h.conversationId === priv)).toBe(false);
  void app;
});

test("people who stop sending heartbeats drop out", async () => {
  const { app, ana, ben, call, gen, events } = await setup();
  await call(ana, "POST", `/conversations/${gen}/huddle/join`);
  await call(ben, "POST", `/conversations/${gen}/huddle/join`);
  await pause(200);
  await call(ana, "POST", `/conversations/${gen}/huddle/heartbeat`);
  await pause(200); // ben's 300 ms ran out, ana's was renewed
  await sweepHuddles(app);
  expect(events("huddle.updated").at(-1).userIds).toEqual([ana.user.id]);
  await pause(400);
  await sweepHuddles(app);
  expect(events("huddle.updated").at(-1).userIds).toEqual([]);
  expect((await call(ana, "GET", "/huddles")).json()).toEqual([]);
});

test("a DM huddle rings the others; they can decline", async () => {
  const { ana, ben, cara, call, events } = await setup();
  const dm = (await call(ana, "POST", "/dms", { userIds: [ben.user.id] })).json().id;
  await call(ana, "POST", `/conversations/${dm}/huddle/join`);
  expect(events("huddle.ring")).toEqual([{ type: "huddle.ring", to: [ben.user.id], conversationId: dm, fromUserId: ana.user.id }]);
  await call(ana, "POST", `/conversations/${dm}/huddle/heartbeat`);
  expect(events("huddle.ring")).toHaveLength(1); // only the first join rings
  expect((await call(ben, "POST", `/conversations/${dm}/huddle/decline`)).statusCode).toBe(204);
  expect(events("huddle.declined").at(-1)).toMatchObject({ conversationId: dm, userId: ben.user.id });
  expect((await call(cara, "POST", `/conversations/${dm}/huddle/decline`)).statusCode).toBe(404);
});

test("without LiveKit settings huddles answer 503 and /me says so", async () => {
  const { ana, call, gen } = await setup({ livekit: undefined });
  expect((await call(ana, "POST", `/conversations/${gen}/huddle/join`)).statusCode).toBe(503);
  expect((await call(ana, "GET", "/me")).json().features).toMatchObject({ huddles: false });
});

test("leaving a channel takes you out of its huddle; tokens are short-lived", async () => {
  const { app, ana, ben, call, events } = await setup();
  const ch = (await call(ana, "POST", "/channels", { name: "proj", isPrivate: false })).json().id;
  await call(ben, "POST", `/channels/${ch}/join`);
  const { token } = (await call(ben, "POST", `/conversations/${ch}/huddle/join`)).json();
  const claims = await new TokenVerifier(app.config.livekit!.apiKey, app.config.livekit!.apiSecret).verify(token);
  expect(claims.exp! - claims.nbf!).toBeLessThanOrEqual(600); // only needed to connect
  await call(ben, "POST", `/channels/${ch}/leave`);
  expect(events("huddle.updated").at(-1)).toMatchObject({ conversationId: ch, userIds: [] });
  expect((await call(ana, "GET", "/huddles")).json()).toEqual([]);
});

test("a deactivated person is taken out of the huddle they are in", async () => {
  const { ana, ben, call, gen, events } = await setup();
  await call(ana, "POST", `/conversations/${gen}/huddle/join`);
  await call(ben, "POST", `/conversations/${gen}/huddle/join`);
  expect((await call(ana, "POST", `/admin/users/${ben.user.id}/deactivate`)).statusCode).toBe(200);
  expect(events("huddle.updated").at(-1)).toMatchObject({ conversationId: gen, userIds: [ana.user.id] });
});

test("two people joining at once are both announced", async () => {
  const { ana, ben, call, gen, events } = await setup();
  await Promise.all([call(ana, "POST", `/conversations/${gen}/huddle/join`), call(ben, "POST", `/conversations/${gen}/huddle/join`)]);
  const last = events("huddle.updated").at(-1);
  expect(last.userIds).toEqual([ana.user.id, ben.user.id]);
});

test("the chat says when a huddle started and how long it ran", async () => {
  const { app, ana, ben, call, gen, events } = await setup();
  const lines = async () => (await app.db.query("SELECT kind, body, user_id::int AS uid FROM messages WHERE conversation_id = $1 AND kind <> 'message' ORDER BY id", [gen])).rows;
  await call(ana, "POST", `/conversations/${gen}/huddle/join`);
  await call(ben, "POST", `/conversations/${gen}/huddle/join`); // not the first: no second line
  await call(ana, "POST", `/conversations/${gen}/huddle/heartbeat`);
  expect(await lines()).toEqual([{ kind: "huddle_started", body: "Ana started a huddle", uid: ana.user.id }]);
  expect(events("message.created").at(-1).message).toMatchObject({ kind: "huddle_started", conversationId: gen });
  await call(ana, "POST", `/conversations/${gen}/huddle/leave`);
  expect(await lines()).toHaveLength(1); // ben is still in
  await call(ben, "POST", `/conversations/${gen}/huddle/leave`);
  expect(await lines()).toEqual([
    { kind: "huddle_started", body: "Ana started a huddle", uid: ana.user.id },
    { kind: "huddle_ended", body: "Huddle ended · lasted less than a minute", uid: ana.user.id },
  ]);
  await call(ben, "POST", `/conversations/${gen}/huddle/leave`); // nothing left to end
  expect(await lines()).toHaveLength(2);
});

test("a huddle that times out ends with a line too, and a person cannot edit a huddle line", async () => {
  const { app, ana, call, gen } = await setup();
  await call(ana, "POST", `/conversations/${gen}/huddle/join`);
  await pause(400);
  await sweepHuddles(app);
  const rows = (await app.db.query("SELECT id::int, kind FROM messages WHERE conversation_id = $1 AND kind <> 'message' ORDER BY id", [gen])).rows;
  expect(rows.map((r) => r.kind)).toEqual(["huddle_started", "huddle_ended"]);
  const edit = await app.inject({ method: "PATCH", url: `/messages/${rows[0].id}`, headers: { origin: app.config.webOrigin, cookie: ana.cookie }, payload: { body: "x" } });
  expect(edit.statusCode).toBe(403);
});

test("a huddle someone is still in does not end, and huddle lines stay out of search", async () => {
  const { app, ana, call, gen } = await setup();
  await call(ana, "POST", `/conversations/${gen}/huddle/join`);
  await ended(app, gen); // as if another request saw the room empty a moment too early
  const kinds = async () => (await app.db.query("SELECT kind FROM messages WHERE conversation_id = $1 AND kind <> 'message'", [gen])).rows.map((r) => r.kind);
  expect(await kinds()).toEqual(["huddle_started"]);
  expect((await call(ana, "GET", "/search?q=huddle")).json()).toEqual({ messages: [] }); // the line says "started a huddle"
});

test("lasted() reads like a person would say it", () => {
  expect([0, 59_999, 60_000, 12 * 60_000, 60 * 60_000, 65 * 60_000, 125 * 60_000].map(lasted))
    .toEqual(["less than a minute", "less than a minute", "1 min", "12 min", "1 h", "1 h 5 min", "2 h 5 min"]);
});
