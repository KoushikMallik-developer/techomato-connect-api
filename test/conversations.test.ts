import { expect, test } from "vitest";
import { makeApp, signIn } from "./helpers.js";

async function setup() {
  const app = await makeApp();
  const ana = await signIn(app, "ana@techomato.com");
  const ben = await signIn(app, "ben@techomato.com");
  const cara = await signIn(app, "cara@techomato.com");
  const call = (who: { cookie: string }, method: "GET" | "POST" | "PATCH", url: string, payload?: object) =>
    app.inject({ method, url, headers: { origin: app.config.webOrigin, cookie: who.cookie }, payload });
  const channel = async (who: typeof ana, name: string, isPrivate = false) =>
    (await call(who, "POST", "/channels", { name, isPrivate })).json();
  const general = (await app.db.query("SELECT id::int FROM conversations WHERE name = 'general'")).rows[0].id as number;
  return { app, ana, ben, cara, call, channel, general };
}

test("channel names are validated, duplicates are 409", async () => {
  const { call, ana } = await setup();
  for (const name of ["Bad Name", "x".repeat(81), ""]) expect((await call(ana, "POST", "/channels", { name, isPrivate: false })).statusCode).toBe(400);
  const ok = await call(ana, "POST", "/channels", { name: "x".repeat(80), isPrivate: false });
  expect(ok.statusCode).toBe(201);
  expect(ok.json()).toMatchObject({ kind: "channel", createdBy: ana.user.id, memberIds: [ana.user.id], unread: 0, lastMessageId: null });
  expect((await call(ana, "POST", "/channels", { name: "x".repeat(80), isPrivate: true })).statusCode).toBe(409);
});

test("private channels are invisible to non-members", async () => {
  const { call, ana, ben, channel } = await setup();
  const priv = await channel(ana, "secret", true);
  expect((await call(ben, "GET", "/channels")).json().map((c: any) => c.name)).not.toContain("secret");
  expect((await call(ana, "GET", "/channels")).json().map((c: any) => c.name)).not.toContain("secret");
  for (const [m, u] of [["PATCH", ""], ["POST", "/join"], ["POST", "/leave"], ["POST", "/archive"], ["POST", "/members"]] as const) {
    expect((await call(ben, m, `/channels/${priv.id}${u}`, m === "PATCH" ? { topic: "x" } : { userIds: [ben.user.id] })).statusCode, u).toBe(404);
  }
  expect((await call(ben, "GET", "/conversations")).json().map((c: any) => c.id)).not.toContain(priv.id);
  // a member can invite; the invitee then sees it
  expect((await call(ana, "POST", `/channels/${priv.id}/members`, { userIds: [ben.user.id] })).statusCode).toBe(200);
  expect((await call(ben, "GET", "/conversations")).json().map((c: any) => c.id)).toContain(priv.id);
});

test("#general cannot be left, renamed or archived", async () => {
  const { call, ana, general, app } = await setup();
  const msg = { error: "#general can't be left, renamed or archived" };
  for (const r of [
    await call(ana, "POST", `/channels/${general}/leave`),
    await call(ana, "POST", `/channels/${general}/archive`),
    await call(ana, "PATCH", `/channels/${general}`, { name: "main" }),
  ]) {
    expect(r.statusCode).toBe(400);
    expect(r.json()).toEqual(msg);
  }
  expect((await call(ana, "PATCH", `/channels/${general}`, { topic: "hello" })).json().topic).toBe("hello");
  expect(app.publishedEvents.at(-1)).toMatchObject({ conversationId: general, event: { type: "conversation.updated" } });
});

test("join, leave, topic limit, member events", async () => {
  const { call, ana, ben, channel, app } = await setup();
  const c = await channel(ana, "random");
  expect((await call(ben, "GET", "/channels")).json().find((x: any) => x.name === "random").memberCount).toBe(1);
  app.publishedEvents.length = 0;
  expect((await call(ben, "POST", `/channels/${c.id}/join`)).json().memberIds).toEqual([ana.user.id, ben.user.id]);
  expect(app.publishedEvents.map((e) => e.event)).toContainEqual({ type: "member.joined", conversationId: c.id, userId: ben.user.id });
  expect((await call(ben, "PATCH", `/channels/${c.id}`, { topic: "t".repeat(251) })).statusCode).toBe(400);
  expect((await call(ben, "PATCH", `/channels/${c.id}`, { name: "chat", topic: "ok" })).json()).toMatchObject({ name: "chat", topic: "ok" });
  expect((await call(ben, "POST", `/channels/${c.id}/leave`)).statusCode).toBe(204);
  expect(app.publishedEvents.at(-1)!.event).toEqual({ type: "member.left", conversationId: c.id, userId: ben.user.id });
  expect((await call(ben, "PATCH", `/channels/${c.id}`, { topic: "x" })).statusCode).toBe(404); // no longer a member
});

test("archive: creator or admin only; archived channels are hidden from browse but listed for members", async () => {
  const { call, ana, ben, cara, channel } = await setup();
  const c = await channel(ben, "old");
  await call(cara, "POST", `/channels/${c.id}/join`);
  expect((await call(cara, "POST", `/channels/${c.id}/archive`)).statusCode).toBe(403);
  const r = await call(ana, "POST", `/channels/${c.id}/archive`); // admin, not a member
  expect(r.statusCode).toBe(200);
  expect(r.json().archivedAt).not.toBeNull();
  expect((await call(cara, "GET", "/channels")).json().map((x: any) => x.name)).not.toContain("old");
  expect((await call(cara, "GET", "/conversations")).json().find((x: any) => x.id === c.id).archivedAt).not.toBeNull();
  expect((await call(ana, "POST", `/channels/${c.id}/join`)).statusCode).toBe(400);
  expect((await call(ben, "PATCH", `/channels/${c.id}`, { name: "new" })).statusCode).toBe(400);
  expect((await call(ben, "POST", `/channels/${c.id}/members`, { userIds: [ana.user.id] })).statusCode).toBe(400);
});

test("direct messages: get-or-create, order-insensitive, 2-9 people, active users only", async () => {
  const { call, ana, ben, cara, app } = await setup();
  const a = await call(ana, "POST", "/dms", { userIds: [ben.user.id, cara.user.id] });
  expect(a.statusCode).toBe(201);
  expect(a.json()).toMatchObject({ kind: "dm", name: null, isPrivate: true });
  const b = await call(cara, "POST", "/dms", { userIds: [ben.user.id, ana.user.id] });
  expect(b.json().id).toBe(a.json().id);
  expect(app.publishedEvents.filter((e) => e.event.type === "conversation.created" && e.conversationId === a.json().id)).toHaveLength(1);
  // concurrent creates give one conversation
  const [x, y] = await Promise.all([call(ana, "POST", "/dms", { userIds: [ben.user.id] }), call(ben, "POST", "/dms", { userIds: [ana.user.id] })]);
  expect(x.json().id).toBe(y.json().id);
  expect((await call(ana, "POST", "/dms", { userIds: [ana.user.id] })).statusCode).toBe(400);
  expect((await call(ana, "POST", "/dms", { userIds: [999] })).statusCode).toBe(400);
  await app.db.query("UPDATE users SET deactivated_at = now() WHERE id = $1", [cara.user.id]);
  expect((await call(ana, "POST", "/dms", { userIds: [cara.user.id] })).statusCode).toBe(400);
  // 10 people incl. caller -> 400; 9 -> ok
  const ids: number[] = [];
  for (let i = 0; i < 9; i++) ids.push((await app.db.query("INSERT INTO users (email, display_name) VALUES ($1, 'u') RETURNING id::int", [`u${i}@techomato.com`])).rows[0].id);
  expect((await call(ana, "POST", "/dms", { userIds: ids })).statusCode).toBe(400);
  expect((await call(ana, "POST", "/dms", { userIds: ids.slice(0, 8) })).statusCode).toBe(201);
});

test("unread counts other people's undeleted messages after last_read_id", async () => {
  const { call, ana, ben, channel, app } = await setup();
  const c = await channel(ana, "news");
  await call(ben, "POST", `/channels/${c.id}/join`);
  const ins = (uid: number, deleted = false) =>
    app.db.query("INSERT INTO messages (conversation_id, user_id, body, deleted_at) VALUES ($1, $2, 'hi', $3) RETURNING id::int", [c.id, uid, deleted ? new Date() : null]);
  await ins(ana.user.id);
  await ins(ana.user.id, true);
  const last = (await ins(ana.user.id)).rows[0].id;
  await ins(ben.user.id);
  const mine = async (who: typeof ana) => (await call(who, "GET", "/conversations")).json().find((x: any) => x.id === c.id);
  expect(await mine(ben)).toMatchObject({ unread: 2, lastMessageId: last + 1, lastReadId: 0 });
  expect((await mine(ana)).unread).toBe(1);
  await app.db.query("UPDATE members SET last_read_id = $1 WHERE conversation_id = $2 AND user_id = $3", [last, c.id, ben.user.id]);
  expect((await mine(ben)).unread).toBe(0);
});

test("published conversation events carry no per-person fields", async () => {
  const { call, ana, ben, channel, app } = await setup();
  const c = await channel(ana, "shared");
  await call(ben, "POST", `/channels/${c.id}/join`);
  await call(ana, "PATCH", `/channels/${c.id}`, { topic: "x" });
  await call(ana, "POST", "/dms", { userIds: [ben.user.id] });
  const evs = app.publishedEvents.map((e) => e.event).filter((e) => e.type.startsWith("conversation."));
  expect(evs.length).toBeGreaterThanOrEqual(4);
  for (const e of evs) {
    expect(e.conversation).not.toHaveProperty("unread");
    expect(e.conversation).not.toHaveProperty("lastReadId");
  }
});
