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
  const priv = (await call(ana, "POST", "/channels", { name: "secret", isPrivate: true })).json().id as number;
  const events = (type: string) => app.publishedEvents.filter((e) => e.event.type === type);
  return { app, ana, ben, cara, call, priv, events };
}

test("bookmarks: members add, list and remove web links; outsiders and other schemes are refused", async () => {
  const { ana, cara, call, priv, events } = await setup();
  const add = await call(ana, "POST", `/conversations/${priv}/bookmarks`, { title: " Roadmap ", url: "https://example.com/roadmap" });
  expect(add.statusCode).toBe(201);
  expect(add.json()).toMatchObject({ title: "Roadmap", url: "https://example.com/roadmap" });
  expect(events("bookmarks.changed")).toHaveLength(1);
  expect((await call(ana, "POST", `/conversations/${priv}/bookmarks`, { title: "x", url: "javascript:alert(1)" })).statusCode).toBe(400);
  expect((await call(ana, "POST", `/conversations/${priv}/bookmarks`, { title: "x", url: "not a url" })).statusCode).toBe(400);
  // cara is not in the private channel: she can neither see nor change its bookmarks
  expect((await call(cara, "GET", `/conversations/${priv}/bookmarks`)).statusCode).toBe(404);
  expect((await call(cara, "DELETE", `/conversations/${priv}/bookmarks/${add.json().id}`)).statusCode).toBe(404);
  expect((await call(ana, "GET", `/conversations/${priv}/bookmarks`)).json()).toHaveLength(1);
  expect((await call(ana, "DELETE", `/conversations/${priv}/bookmarks/${add.json().id}`)).statusCode).toBe(204);
  expect((await call(ana, "GET", `/conversations/${priv}/bookmarks`)).json()).toEqual([]);
});

test("sections: private to their owner; a conversation moves in and back out when the section goes", async () => {
  const { ana, ben, call, priv } = await setup();
  const s = (await call(ana, "POST", "/sections", { name: "  Projects  " })).json();
  expect(s).toMatchObject({ name: "Projects", position: 0 });
  expect((await call(ben, "GET", "/sections")).json()).toEqual([]);
  // ben cannot file his conversation into ana's section
  const gen = (await call(ben, "GET", "/conversations")).json().find((c: { name: string }) => c.name === "general").id;
  expect((await call(ben, "PUT", `/conversations/${gen}/section`, { sectionId: s.id })).statusCode).toBe(404);
  expect((await call(ana, "PUT", `/conversations/${priv}/section`, { sectionId: s.id })).statusCode).toBe(200);
  const mine = () => call(ana, "GET", "/conversations").then((r) => r.json().find((c: { id: number }) => c.id === priv));
  expect((await mine()).sectionId).toBe(s.id);
  expect((await call(ana, "PATCH", `/sections/${s.id}`, { name: "Launch" })).json().name).toBe("Launch");
  expect((await call(ben, "DELETE", `/sections/${s.id}`)).statusCode).toBe(404);
  expect((await call(ana, "DELETE", `/sections/${s.id}`)).statusCode).toBe(204);
  expect((await mine()).sectionId).toBeNull();
});

test("the Files page lists files only from conversations I am in", async () => {
  const { app, ana, ben, call, priv } = await setup();
  // a file row as an upload leaves it, attached to a message in the private channel
  const msg = (await call(ana, "POST", `/conversations/${priv}/messages`, { body: "plan attached", clientId: randomUUID() })).json();
  await app.db.query(
    "INSERT INTO files (conversation_id, uploader_id, name, size, mime, storage_key, message_id) VALUES ($1, $2, 'plan.pdf', 10, 'application/pdf', 'k', $3)",
    [priv, ana.user.id, msg.id],
  );
  expect((await call(ana, "GET", "/files")).json().map((f: { name: string }) => f.name)).toEqual(["plan.pdf"]);
  expect((await call(ben, "GET", "/files")).json()).toEqual([]);
});
