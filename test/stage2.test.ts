import { expect, test } from "vitest";
import { randomUUID } from "node:crypto";
import { makeApp, signIn } from "./helpers.js";

type Who = { cookie: string; user: { id: number } };

async function setup() {
  const app = await makeApp();
  const ana = await signIn(app, "ana@techomato.com");
  const ben = await signIn(app, "ben@techomato.com");
  const cara = await signIn(app, "cara@techomato.com");
  const call = (who: Who, method: "GET" | "POST" | "PATCH" | "DELETE" | "PUT", url: string, payload?: object) =>
    app.inject({ method, url, headers: { origin: app.config.webOrigin, cookie: who.cookie }, payload });
  const gen = (await app.db.query("SELECT id::int FROM conversations WHERE name = 'general'")).rows[0].id as number;
  const send = async (who: Who, conv: number, body: string, extra: object = {}) => {
    const res = await call(who, "POST", `/conversations/${conv}/messages`, { body, clientId: randomUUID(), ...extra });
    if (res.statusCode >= 300) throw new Error(`send ${res.statusCode} ${res.body}`);
    return res.json();
  };
  const channel = async (who: Who, name: string, isPrivate = false) =>
    (await call(who, "POST", "/channels", { name, isPrivate })).json().id as number;
  const conv = async (who: Who, id: number) =>
    (await call(who, "GET", "/conversations")).json().find((c: any) => c.id === id);
  const events = (type: string) => app.publishedEvents.filter((e) => e.event.type === type).map((e) => e.event as any);
  return { app, ana, ben, cara, call, gen, send, channel, conv, events };
}

test("threads: replies stay out of the channel and its unread count unless also sent there", async () => {
  const { ana, ben, call, gen, send, conv, events } = await setup();
  const parent = await send(ana, gen, "question?");
  const r1 = await send(ben, gen, "answer", { parentId: parent.id });
  expect(r1.parentId).toBe(parent.id);
  const main = (await call(ana, "GET", `/conversations/${gen}/messages`)).json();
  expect(main.map((m: any) => m.id)).toEqual([parent.id]);
  expect(main[0]).toMatchObject({ replyCount: 1, replyUserIds: [ben.user.id] });
  expect(main[0].lastReplyAt).toBeTruthy();
  expect((await conv(ana, gen)).unread).toBe(0);
  expect(events("thread.updated").at(-1).message).toMatchObject({ id: parent.id, replyCount: 1 });

  const r2 = await send(ben, gen, "for everyone", { parentId: parent.id, alsoInChannel: true });
  expect((await call(ana, "GET", `/conversations/${gen}/messages`)).json().map((m: any) => m.id)).toEqual([parent.id, r2.id]);
  expect((await conv(ana, gen)).unread).toBe(1);

  const replies = (await call(ana, "GET", `/messages/${parent.id}/replies`)).json();
  expect(replies.map((m: any) => m.id)).toEqual([r1.id, r2.id]);
  expect((await call(ana, "GET", `/messages/${parent.id}/replies?after=${r1.id}`)).json().map((m: any) => m.id)).toEqual([r2.id]);
});

test("threads: bad parents, followers, unread threads, non-members", async () => {
  const { ana, ben, cara, call, gen, send, channel } = await setup();
  const parent = await send(ana, gen, "p");
  const reply = await send(ben, gen, "r", { parentId: parent.id });
  const bad = (body: object) => call(ben, "POST", `/conversations/${gen}/messages`, { body: "x", clientId: randomUUID(), ...body });
  expect((await bad({ parentId: reply.id })).statusCode).toBe(400); // no reply to a reply
  expect((await bad({ parentId: 999999 })).statusCode).toBe(400);
  const priv = await channel(ana, "secret", true);
  const hidden = await send(ana, priv, "hidden");
  expect((await bad({ parentId: hidden.id })).statusCode).toBe(400); // other conversation
  expect((await call(cara, "GET", `/messages/${hidden.id}/replies`)).statusCode).toBe(404);
  expect((await call(cara, "GET", `/messages/${hidden.id}`)).statusCode).toBe(404);
  expect((await call(cara, "GET", `/messages/${parent.id}`)).json()).toMatchObject({ id: parent.id, replyCount: 1 });

  // ana (author) follows; she has one unread reply.
  let threads = (await call(ana, "GET", "/threads")).json();
  expect(threads.map((t: any) => t.message.id)).toEqual([parent.id]);
  expect(threads[0].unread).toBe(1);
  // ben replied, so he follows, with nothing unread.
  expect((await call(ben, "GET", "/threads")).json()).toEqual([]);
  // cara does not follow until she follows.
  expect((await call(cara, "GET", "/threads")).json()).toEqual([]);
  expect((await call(cara, "PUT", `/messages/${parent.id}/follow`)).statusCode).toBe(204);
  expect((await call(cara, "GET", "/threads")).json()).toHaveLength(1);
  expect((await call(ana, "POST", `/messages/${parent.id}/thread/read`, { lastReadReplyId: reply.id })).statusCode).toBe(200);
  expect((await call(ana, "GET", "/threads")).json()).toEqual([]);
  expect((await call(cara, "DELETE", `/messages/${parent.id}/follow`)).statusCode).toBe(204);
  expect((await call(cara, "GET", "/threads")).json()).toEqual([]);

  // deleting a reply lowers the count
  await call(ben, "DELETE", `/messages/${reply.id}`);
  expect((await call(ana, "GET", `/conversations/${gen}/messages`)).json()[0].replyCount).toBe(0);
});

test("reactions toggle idempotently and show counts", async () => {
  const { ana, ben, cara, call, gen, send, channel, events } = await setup();
  const m = await send(ana, gen, "hi");
  const thumbs = encodeURIComponent("👍");
  expect((await call(ana, "PUT", `/messages/${m.id}/reactions/${thumbs}`)).statusCode).toBe(204);
  expect((await call(ana, "PUT", `/messages/${m.id}/reactions/${thumbs}`)).statusCode).toBe(204);
  await call(ben, "PUT", `/messages/${m.id}/reactions/${thumbs}`);
  await call(ben, "PUT", `/messages/${m.id}/reactions/${encodeURIComponent("🎉")}`);
  let got = (await call(ana, "GET", `/conversations/${gen}/messages`)).json()[0];
  expect(got.reactions).toEqual([
    { emoji: "👍", count: 2, userIds: [ana.user.id, ben.user.id] },
    { emoji: "🎉", count: 1, userIds: [ben.user.id] },
  ]);
  expect(events("reaction.added")).toHaveLength(3);
  await call(ana, "DELETE", `/messages/${m.id}/reactions/${thumbs}`);
  await call(ana, "DELETE", `/messages/${m.id}/reactions/${thumbs}`);
  got = (await call(ana, "GET", `/conversations/${gen}/messages`)).json()[0];
  expect(got.reactions[0]).toEqual({ emoji: "👍", count: 1, userIds: [ben.user.id] });
  expect(events("reaction.removed")).toHaveLength(1);
  expect((await call(ana, "PUT", `/messages/${m.id}/reactions/abc`)).statusCode).toBe(400);
  const priv = await channel(ana, "priv", true);
  const hidden = await send(ana, priv, "x");
  expect((await call(cara, "PUT", `/messages/${hidden.id}/reactions/${thumbs}`)).statusCode).toBe(404);
});

test("pins and saved", async () => {
  const { ana, ben, cara, call, gen, send, channel, events } = await setup();
  const m = await send(ana, gen, "pin me");
  expect((await call(ben, "PUT", `/conversations/${gen}/pins/${m.id}`)).statusCode).toBe(204);
  expect((await call(ben, "PUT", `/conversations/${gen}/pins/${m.id}`)).statusCode).toBe(204);
  expect((await call(ana, "GET", `/conversations/${gen}/pins`)).json().map((x: any) => x.id)).toEqual([m.id]);
  expect(events("pin.added")).toHaveLength(1);
  const priv = await channel(ana, "priv2", true);
  const other = await send(ana, priv, "elsewhere");
  expect((await call(ana, "PUT", `/conversations/${gen}/pins/${other.id}`)).statusCode).toBe(404);
  expect((await call(cara, "GET", `/conversations/${priv}/pins`)).statusCode).toBe(404);
  await call(ben, "DELETE", `/conversations/${gen}/pins/${m.id}`);
  expect((await call(ana, "GET", `/conversations/${gen}/pins`)).json()).toEqual([]);

  expect((await call(ben, "PUT", `/saved/${m.id}`)).statusCode).toBe(204);
  expect((await call(ben, "GET", "/saved")).json().map((x: any) => x.id)).toEqual([m.id]);
  expect((await call(ana, "GET", "/saved")).json()).toEqual([]);
  expect((await call(cara, "PUT", `/saved/${other.id}`)).statusCode).toBe(404);
  await call(ben, "DELETE", `/saved/${m.id}`);
  expect((await call(ben, "GET", "/saved")).json()).toEqual([]);
});

test("mentions: people, @channel, groups; non-members of private channels are skipped", async () => {
  const { ana, ben, cara, call, gen, send, channel, conv, events } = await setup();
  await send(ana, gen, `hey <@${ben.user.id}>`);
  expect((await conv(ben, gen)).mentions).toBe(1);
  expect(events("mention").map((e) => e.to)).toEqual([[ben.user.id]]);
  expect((await call(ben, "GET", "/mentions")).json()).toHaveLength(1);
  const top = (await call(ben, "GET", `/conversations/${gen}/messages`)).json().at(-1).id;
  await call(ben, "POST", `/conversations/${gen}/read`, { lastReadId: top });
  expect((await conv(ben, gen)).mentions).toBe(0);

  await send(ana, gen, "<!channel> meeting");
  expect(events("mention").at(-1).to.sort()).toEqual([ben.user.id, cara.user.id].sort());

  const priv = await channel(ana, "inner", true);
  await send(ana, priv, `<@${cara.user.id}> can't see this`);
  expect((await call(cara, "GET", "/mentions")).json().map((m: any) => m.body)).not.toContain(`<@${cara.user.id}> can't see this`);

  const g = (await call(ana, "POST", "/groups", { handle: "design", name: "Design" })).json();
  await call(ana, "PUT", `/groups/${g.id}/members/${cara.user.id}`);
  await send(ben, gen, `<!group:${g.id}> look`);
  expect(events("mention").at(-1).to).toEqual([cara.user.id]);

  // An edit notifies only newly added people.
  const m = await send(cara, gen, "plain");
  await call(cara, "PATCH", `/messages/${m.id}`, { body: `now <@${ana.user.id}>` });
  await call(cara, "PATCH", `/messages/${m.id}`, { body: `now <@${ana.user.id}> again` });
  expect(events("mention").filter((e) => e.to.includes(ana.user.id))).toHaveLength(1);
});

test("prefs default by kind and can be changed", async () => {
  const { ana, ben, call, gen, conv } = await setup();
  expect(await conv(ana, gen)).toMatchObject({ notify: "mentions", muted: false });
  const dm = (await call(ana, "POST", "/dms", { userIds: [ben.user.id] })).json().id;
  expect(await conv(ana, dm)).toMatchObject({ notify: "all", muted: false });
  expect((await call(ana, "PATCH", `/conversations/${gen}/prefs`, { notify: "all", muted: true })).json()).toMatchObject({ notify: "all", muted: true });
  expect(await conv(ben, gen)).toMatchObject({ notify: "mentions", muted: false });
  expect((await call(ana, "PATCH", `/conversations/${gen}/prefs`, { notify: "loud" })).statusCode).toBe(400);
});

test("groups: create, edit, unique handle, admin-only delete", async () => {
  const { ana, ben, call, events } = await setup();
  const g = await call(ben, "POST", "/groups", { handle: "eng", name: "Engineering" });
  expect(g.statusCode).toBe(201);
  const id = g.json().id;
  expect((await call(ana, "POST", "/groups", { handle: "eng", name: "x" })).statusCode).toBe(409);
  expect((await call(ana, "POST", "/groups", { handle: "Bad Handle", name: "x" })).statusCode).toBe(400);
  await call(ana, "PUT", `/groups/${id}/members/${ben.user.id}`);
  expect((await call(ana, "PATCH", `/groups/${id}`, { name: "Eng" })).json()).toMatchObject({ name: "Eng", memberIds: [ben.user.id] });
  expect((await call(ana, "GET", "/groups")).json()).toHaveLength(1);
  expect(events("group.updated").length).toBeGreaterThan(0);
  expect((await call(ben, "DELETE", `/groups/${id}`)).statusCode).toBe(403);
  expect((await call(ana, "DELETE", `/groups/${id}`)).statusCode).toBe(204);
  expect((await call(ana, "GET", "/groups")).json()).toEqual([]);
});

test("search: scope, filters, deleted never match", async () => {
  const { ana, ben, cara, call, gen, send, channel } = await setup();
  const open = await channel(ben, "random");
  const priv = await channel(ben, "hush", true);
  const dm = (await call(ben, "POST", "/dms", { userIds: [ana.user.id] })).json().id;
  await send(ana, gen, "budget review in general");
  await send(ben, open, "budget numbers in random");
  await send(ben, priv, "budget secret");
  await send(ben, dm, "budget whisper");
  const gone = await send(ana, gen, "budget deleted");
  await call(ana, "DELETE", `/messages/${gone.id}`);
  const q = async (who: Who, s: string) =>
    (await call(who, "GET", `/search?q=${encodeURIComponent(s)}`)).json().messages.map((m: any) => m.body).sort();
  expect(await q(cara, "budget")).toEqual(["budget numbers in random", "budget review in general"]);
  expect(await q(ana, "budget")).toEqual(["budget numbers in random", "budget review in general", "budget whisper"]);
  expect(await q(ana, "budget in:#random")).toEqual(["budget numbers in random"]);
  expect(await q(ana, "budget from:@ana")).toEqual(["budget review in general"]);
  expect(await q(cara, "budget in:#hush")).toEqual([]);
  const today = new Date().toISOString().slice(0, 10);
  expect(await q(ana, `budget before:${today}`)).toEqual([]);
  expect(await q(ana, "from:@ben after:2000-01-01")).toHaveLength(2);
  const msgs = (await call(ana, "GET", "/search?q=budget")).json().messages;
  expect(msgs[0].conversationId).toBeTypeOf("number");
});

test("a reply tells every follower except its author, including Follow-button and mentioned followers", async () => {
  const { ana, ben, cara, call, gen, send, events } = await setup();
  const parent = await send(ana, gen, "topic");
  await call(cara, "PUT", `/messages/${parent.id}/follow`);
  const r = await send(ben, gen, "first reply", { parentId: parent.id });
  expect(events("thread.reply").at(-1)).toMatchObject({ to: [ana.user.id, cara.user.id].sort(), message: { id: r.id } });
  await call(cara, "DELETE", `/messages/${parent.id}/follow`);
  await send(ana, gen, `<@${cara.user.id}> look`, { parentId: parent.id });
  await send(ben, gen, "third", { parentId: parent.id });
  expect(events("thread.reply").at(-1).to.sort()).toEqual([ana.user.id, cara.user.id].sort()); // cara follows again, by mention
});
