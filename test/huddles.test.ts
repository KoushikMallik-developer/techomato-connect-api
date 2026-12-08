import { expect, test } from "vitest";
import { TokenVerifier } from "livekit-server-sdk";
import { makeApp, signIn } from "./helpers.js";
import { sweepHuddles } from "../src/huddles/routes.js";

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
