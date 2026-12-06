import { expect, test } from "vitest";
import { randomUUID } from "node:crypto";
import { makeApp, signIn } from "./helpers.js";

async function setup() {
  const app = await makeApp();
  const ana = await signIn(app, "ana@techomato.com");
  const ben = await signIn(app, "ben@techomato.com");
  const cara = await signIn(app, "cara@techomato.com");
  const call = (who: { cookie: string }, method: "GET" | "POST" | "PATCH" | "DELETE", url: string, payload?: object) =>
    app.inject({ method, url, headers: { origin: app.config.webOrigin, cookie: who.cookie }, payload });
  const gen = (await app.db.query("SELECT id::int FROM conversations WHERE name = 'general'")).rows[0].id as number;
  const send = (who: typeof ana, conv: number, body: string, clientId = randomUUID()) =>
    call(who, "POST", `/conversations/${conv}/messages`, { body, clientId });
  return { app, ana, ben, cara, call, gen, send };
}

test("same clientId twice makes one message", async () => {
  const { ana, gen, send } = await setup();
  const cid = randomUUID();
  const a = await send(ana, gen, "hi", cid);
  const b = await send(ana, gen, "hi", cid);
  expect(a.statusCode).toBe(201);
  expect(b.statusCode).toBe(200);
  expect(b.json().id).toBe(a.json().id);
});

test("paging before/after over 120 messages", async () => {
  const { ana, gen, send, call } = await setup();
  for (let i = 0; i < 120; i++) await send(ana, gen, `m${i}`);
  const ids = (r: any) => r.json().map((m: any) => m.id);
  const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
  expect(ids(await call(ana, "GET", `/conversations/${gen}/messages`))).toEqual(range(71, 120));
  expect(ids(await call(ana, "GET", `/conversations/${gen}/messages?before=71&limit=10`))).toEqual(range(61, 70));
  expect(ids(await call(ana, "GET", `/conversations/${gen}/messages?after=100&limit=100`))).toEqual(range(101, 120));
  expect(ids(await call(ana, "GET", `/conversations/${gen}/messages?after=5&limit=3`))).toEqual([6, 7, 8]);
  for (const q of ["limit=0", "limit=101", "before=0", "after=x"]) {
    expect((await call(ana, "GET", `/conversations/${gen}/messages?${q}`)).statusCode, q).toBe(400);
  }
});

test("body and clientId validation", async () => {
  const { ana, gen, send, call } = await setup();
  expect((await send(ana, gen, "")).statusCode).toBe(400);
  expect((await send(ana, gen, "   ")).statusCode).toBe(400);
  expect((await send(ana, gen, "x".repeat(10001))).statusCode).toBe(400);
  expect((await send(ana, gen, "x".repeat(10000))).statusCode).toBe(201);
  const padded = "x" + " ".repeat(10000); // the raw text is stored, so its length counts, not the trimmed one
  expect((await send(ana, gen, padded)).statusCode).toBe(400);
  const m = (await send(ana, gen, "short")).json();
  expect((await call(ana, "PATCH", `/messages/${m.id}`, { body: padded })).statusCode).toBe(400);
  expect((await send(ana, gen, "ok", "nope")).statusCode).toBe(400);
  expect((await call(ana, "POST", `/conversations/${gen}/messages`, { body: "ok" })).statusCode).toBe(400);
});

test("edit by author only; delete by author or admin; deleted stays in history", async () => {
  const { ana, ben, cara, gen, send, call, app } = await setup();
  const m = (await send(ben, gen, "mine")).json();
  expect((await call(ana, "PATCH", `/messages/${m.id}`, { body: "x" })).statusCode).toBe(403);
  const edited = await call(ben, "PATCH", `/messages/${m.id}`, { body: "new" });
  expect(edited.statusCode).toBe(200);
  expect(edited.json()).toMatchObject({ body: "new", editedAt: expect.any(String) });
  expect((await call(ben, "PATCH", `/messages/${m.id}`, { body: "" })).statusCode).toBe(400);
  expect((await call(cara, "DELETE", `/messages/${m.id}`)).statusCode).toBe(403);
  app.publishedEvents.length = 0;
  const del = await call(ana, "DELETE", `/messages/${m.id}`);
  expect(del.statusCode).toBe(200);
  expect(del.json()).toMatchObject({ id: m.id, body: "", deletedAt: expect.any(String) });
  expect(app.publishedEvents.at(-1)).toMatchObject({ conversationId: gen, event: { type: "message.deleted" } });
  expect((await call(ben, "PATCH", `/messages/${m.id}`, { body: "x" })).statusCode).toBe(404);
  expect((await call(ben, "DELETE", `/messages/${m.id}`)).statusCode).toBe(404);
  const hist = (await call(ben, "GET", `/conversations/${gen}/messages`)).json();
  expect(hist).toMatchObject([{ id: m.id, body: "" }]);
  expect((await app.db.query("SELECT body FROM messages WHERE id = $1", [m.id])).rows[0].body).toBe(""); // text is gone, not hidden
});

test("unread counts and read only moves forward", async () => {
  const { app, ana, ben, gen, send, call } = await setup();
  const last = [(await send(ana, gen, "1")).json(), (await send(ana, gen, "2")).json(), (await send(ana, gen, "3")).json()][2].id;
  const unread = async (who: typeof ana) =>
    (await call(who, "GET", "/conversations")).json().find((c: any) => c.id === gen).unread;
  expect(await unread(ben)).toBe(3);
  expect(await unread(ana)).toBe(0);
  app.publishedEvents.length = 0;
  const r = await call(ben, "POST", `/conversations/${gen}/read`, { lastReadId: last });
  expect(r.json()).toEqual({ conversationId: gen, lastReadId: last });
  expect(app.publishedEvents.at(-1)).toMatchObject({
    conversationId: null, event: { type: "read", conversationId: gen, lastReadId: last, userId: ben.user.id },
  });
  expect(await unread(ben)).toBe(0);
  expect((await call(ben, "POST", `/conversations/${gen}/read`, { lastReadId: 1 })).json().lastReadId).toBe(last);
  expect(await unread(ben)).toBe(0);
});

test("archived channels: read ok, send/edit 403", async () => {
  const { ana, gen, send, call } = await setup();
  const c = (await call(ana, "POST", "/channels", { name: "old", isPrivate: false })).json();
  const m = (await send(ana, c.id, "before")).json();
  await call(ana, "POST", `/channels/${c.id}/archive`);
  expect((await call(ana, "GET", `/conversations/${c.id}/messages`)).json()).toHaveLength(1);
  const s = await send(ana, c.id, "after");
  expect(s.statusCode).toBe(403);
  expect(s.json()).toEqual({ error: "This channel is archived" });
  expect((await call(ana, "PATCH", `/messages/${m.id}`, { body: "x" })).statusCode).toBe(403);
});

test("non-members get 404 on read, send, edit, delete", async () => {
  const { ana, ben, send, call, app } = await setup();
  const c = (await call(ana, "POST", "/channels", { name: "secret", isPrivate: true })).json();
  const m = (await send(ana, c.id, "hidden")).json();
  expect((await call(ben, "GET", `/conversations/${c.id}/messages`)).statusCode).toBe(404);
  expect((await send(ben, c.id, "x")).statusCode).toBe(404);
  expect((await call(ben, "POST", `/conversations/${c.id}/read`, { lastReadId: 1 })).statusCode).toBe(404);
  expect((await call(ben, "PATCH", `/messages/${m.id}`, { body: "x" })).statusCode).toBe(404);
  expect((await call(ben, "DELETE", `/messages/${m.id}`)).statusCode).toBe(404);
  expect(app.publishedEvents.filter((e: any) => e.event.type === "message.created")).toHaveLength(1);
});

test("bodies are stored as typed", async () => {
  const { ana, gen, send, call } = await setup();
  const a = (await send(ana, gen, "    code\n")).json();
  expect(a.body).toBe("    code\n");
  const e = await call(ana, "PATCH", `/messages/${a.id}`, { body: "  edited\n\n" });
  expect(e.json().body).toBe("  edited\n\n");
  expect((await call(ana, "GET", `/conversations/${gen}/messages`)).json()[0].body).toBe("  edited\n\n");
});

test("a replay repairs the read marker and publishes again", async () => {
  const { app, ana, gen, send } = await setup();
  const cid = randomUUID();
  const a = (await send(ana, gen, "hi", cid)).json();
  await app.db.query("UPDATE members SET last_read_id = 0 WHERE conversation_id = $1 AND user_id = $2", [gen, ana.user.id]);
  app.publishedEvents.length = 0;
  expect((await send(ana, gen, "hi", cid)).statusCode).toBe(200);
  const { rows } = await app.db.query("SELECT last_read_id::int AS r FROM members WHERE conversation_id = $1 AND user_id = $2", [gen, ana.user.id]);
  expect(rows[0].r).toBe(a.id);
  expect(app.publishedEvents).toMatchObject([{ conversationId: gen, event: { type: "message.created", message: { id: a.id } } }]);
});
