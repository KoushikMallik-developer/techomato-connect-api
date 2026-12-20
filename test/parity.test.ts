import { leave, markActive, refresh } from "../src/live/presence.js";
import { afterAll, expect, test } from "vitest";
import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { makeApp, signIn } from "./helpers.js";
import { firstUrl, isPublicAddress, parseMeta, safeFetch } from "../src/messages/previews.js";
import { CHANNEL } from "../src/live/publish.js";

type Who = { cookie: string; user: { id: number } };
const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

async function until<T>(f: () => T | Promise<T>, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function setup(over = {}) {
  const app = await makeApp({ laterMs: 150, previewAllowPrivate: true, ...over });
  const ana = await signIn(app, "ana@techomato.com");
  const ben = await signIn(app, "ben@techomato.com");
  const call = (who: Who, method: "GET" | "POST" | "PATCH" | "DELETE" | "PUT", url: string, payload?: object, headers = {}) =>
    app.inject({ method, url, headers: { origin: app.config.webOrigin, cookie: who.cookie, ...headers }, payload });
  const gen = (await app.db.query("SELECT id::int FROM conversations WHERE name = 'general'")).rows[0].id as number;
  await call(ana, "POST", `/channels/${gen}/join`);
  await call(ben, "POST", `/channels/${gen}/join`);
  const send = async (who: Who, body: string, conv = gen) => (await call(who, "POST", `/conversations/${conv}/messages`, { body, clientId: randomUUID() })).json();
  const events = (type: string) => app.publishedEvents.filter((e) => e.event.type === type).map((e) => e.event as any);
  return { app, ana, ben, call, gen, send, events };
}

test("status with emoji and clear-after; an expired status is not shown; everyone hears profile changes", async () => {
  const { app, ana, call, events } = await setup();
  const soon = new Date(Date.now() + 3600_000).toISOString();
  const me = (await call(ana, "PATCH", "/me", { statusText: " In a meeting ", statusEmoji: "📅", statusExpiresAt: soon, title: "Designer" })).json();
  expect(me).toMatchObject({ statusText: "In a meeting", statusEmoji: "📅", title: "Designer", avatar: null, awayManual: false });
  expect(events("user.updated").at(-1).user).toMatchObject({ id: ana.user.id, statusEmoji: "📅" });
  expect((await call(ana, "PATCH", "/me", { statusEmoji: "abc" })).statusCode).toBe(400);
  expect((await call(ana, "PATCH", "/me", { displayName: "  " })).statusCode).toBe(400);
  await app.db.query("UPDATE users SET status_expires_at = now() - interval '1 minute' WHERE id = $1", [ana.user.id]);
  const users = (await call(ana, "GET", "/users")).json();
  expect(users.find((u: any) => u.id === ana.user.id)).toMatchObject({ statusText: null, statusEmoji: null, statusExpiresAt: null, title: "Designer" });
  // null clears a field
  const paused = new Date(Date.now() + 1800_000).toISOString();
  expect((await call(ana, "PATCH", "/me", { pausedUntil: paused })).json().pausedUntil).toBeTruthy();
  expect((await call(ana, "PATCH", "/me", { pausedUntil: null })).json().pausedUntil).toBeNull();
});

test("away after 5 quiet minutes, active again at the next sign of life", async () => {
  const { app, ben } = await setup();
  const id = ben.user.id;
  const last = () => app.publishedEvents.filter((e) => e.event.type === "presence" && e.event.userId === id).at(-1)?.event.status;
  const quietFor = async (minutes: number) => {
    await app.redis.set(`presence:${id}`, Date.now() - minutes * 60_000);
    await refresh(app, id, "test", 0);
  };
  await markActive(app, id, "test");
  await quietFor(4);
  expect(last()).toBe("online");
  await quietFor(6);
  expect(last()).toBe("away");
  await markActive(app, id, "test");
  expect(last()).toBe("online");
  await quietFor(60);
  await leave(app, id, "test");
  const gone = app.publishedEvents.filter((e) => e.event.type === "presence" && e.event.userId === id).at(-1)!.event;
  expect(gone.status).toBe("offline");
  expect(Date.now() - Date.parse(gone.lastSeenAt as string)).toBeGreaterThan(59 * 60_000); // not the moment of leaving
});

test("set yourself as away: a connected person is reported away until switched back", async () => {
  const { app, ana, call, events } = await setup();
  await app.redis.set(`presence-status:${ana.user.id}`, "online"); // as if connected
  expect((await call(ana, "PATCH", "/me", { awayManual: true })).json().awayManual).toBe(true);
  expect(events("presence").at(-1)).toMatchObject({ userId: ana.user.id, status: "away" });
  await call(ana, "PATCH", "/me", { awayManual: false });
  expect(events("presence").at(-1)).toMatchObject({ userId: ana.user.id, status: "online" });
});

test("profile photo: real pictures only, at most 1 MB, readable by anyone signed in, removable", async () => {
  const { app, ana, ben, call } = await setup();
  const put = (data: Buffer, type = "image/png") => {
    const boundary = "----x" + randomUUID();
    const payload = Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="me.png"\r\nContent-Type: ${type}\r\n\r\n`), data, Buffer.from(`\r\n--${boundary}--\r\n`)]);
    return app.inject({ method: "PUT", url: "/me/avatar", headers: { origin: app.config.webOrigin, cookie: ana.cookie, "content-type": `multipart/form-data; boundary=${boundary}` }, payload });
  };
  expect((await put(Buffer.from("<svg onload=alert(1)>"))).statusCode).toBe(400);
  expect((await put(Buffer.concat([png, Buffer.alloc(1024 * 1024)]))).statusCode).toBe(413);
  const up = await put(png);
  expect(up.statusCode).toBe(200);
  expect(up.json().avatar).toMatch(/\.png$/);
  const got = await call(ben, "GET", `/users/${ana.user.id}/avatar`);
  expect(got.statusCode).toBe(200);
  expect(got.headers["content-type"]).toBe("image/png");
  expect(got.rawPayload.equals(png)).toBe(true);
  expect((await app.inject({ method: "GET", url: `/users/${ana.user.id}/avatar` })).statusCode).toBe(401);
  expect((await call(ana, "DELETE", "/me/avatar")).json().avatar).toBeNull();
  expect((await call(ben, "GET", `/users/${ana.user.id}/avatar`)).statusCode).toBe(404);
});

test("star a conversation; mark a message unread moves the read marker back", async () => {
  const { ana, ben, call, gen, send, events } = await setup();
  expect((await call(ana, "PATCH", `/conversations/${gen}/prefs`, { starred: true })).json().starred).toBe(true);
  expect(events("prefs").at(-1)).toMatchObject({ to: [ana.user.id], starred: true });
  expect((await call(ana, "GET", "/conversations")).json().find((c: any) => c.id === gen).starred).toBe(true);
  expect((await call(ben, "GET", "/conversations")).json().find((c: any) => c.id === gen).starred).toBe(false);
  const ids = [await send(ben, "one"), await send(ben, "two"), await send(ben, "three")].map((m) => m.id);
  await call(ana, "POST", `/conversations/${gen}/read`, { lastReadId: ids[2] });
  const c = (await call(ana, "POST", `/conversations/${gen}/unread`, { messageId: ids[1] })).json();
  expect(c).toMatchObject({ lastReadId: ids[1] - 1, unread: 2 });
  expect(events("read").at(-1)).toMatchObject({ conversationId: gen, lastReadId: ids[1] - 1, unread: 2 });
  expect((await call(ana, "POST", `/conversations/${gen}/unread`, { messageId: 999999 })).statusCode).toBe(404);
});

test("scheduled messages go out on time, once; one that can no longer be sent is kept with the reason", async () => {
  const { app, ana, call, gen } = await setup();
  const ch = (await call(ana, "POST", "/channels", { name: "later", isPrivate: false })).json();
  expect((await call(ana, "POST", `/conversations/${gen}/scheduled`, { body: "x", sendAt: new Date(Date.now() - 3600_000).toISOString() })).statusCode).toBe(400);
  const soon = new Date(Date.now() + 300).toISOString();
  const s = (await call(ana, "POST", `/conversations/${gen}/scheduled`, { body: "good morning", sendAt: soon })).json();
  expect(s).toMatchObject({ conversationId: gen, body: "good morning", error: null });
  const late = (await call(ana, "POST", `/conversations/${ch.id}/scheduled`, { body: "never", sendAt: soon })).json();
  await call(ana, "POST", `/channels/${ch.id}/archive`);
  await until(async () => (await call(ana, "GET", `/conversations/${gen}/messages`)).json().some((m: any) => m.body === "good morning"));
  const left = await until(async () => (await call(ana, "GET", "/scheduled")).json().find((x: any) => x.id === late.id && x.error));
  expect(left.error).toBe("This channel is archived");
  expect((await call(ana, "GET", "/scheduled")).json().some((x: any) => x.id === s.id)).toBe(false);
  await new Promise((r) => setTimeout(r, 400)); // more runs do not send it twice
  expect((await call(ana, "GET", `/conversations/${gen}/messages`)).json().filter((m: any) => m.body === "good morning")).toHaveLength(1);
  // send now, edit, delete; someone else's is not found
  const ben = await signIn(app, "ben@techomato.com");
  const t = (await call(ana, "POST", `/conversations/${gen}/scheduled`, { body: "draft", sendAt: new Date(Date.now() + 86400_000).toISOString() })).json();
  expect((await call(ben, "DELETE", `/scheduled/${t.id}`)).statusCode).toBe(404);
  expect((await call(ana, "PATCH", `/scheduled/${t.id}`, { body: "edited" })).json().body).toBe("edited");
  expect((await call(ana, "POST", `/scheduled/${t.id}/send`)).json().body).toBe("edited");
  expect((await call(ana, "DELETE", `/scheduled/${late.id}`)).statusCode).toBe(204);
});

test("reminders fire once, as an event to the person who asked", async () => {
  const { app, ana, ben, call, send } = await setup();
  // Read the bus itself: the job may run on an older test app that holds the lock, as on another server.
  const heard: any[] = [];
  const sub = app.redis.duplicate();
  await sub.subscribe(CHANNEL);
  sub.on("message", (_c, raw) => heard.push(JSON.parse(raw).event));
  afterAll(() => sub.disconnect());
  const events = (type: string) => heard.filter((e) => e.type === type);
  const m = await send(ben, "remember me");
  const r = (await call(ana, "POST", `/messages/${m.id}/remind`, { at: new Date(Date.now() + 200).toISOString() })).json();
  expect(r).toMatchObject({ doneAt: null, message: { id: m.id } });
  const fired = await until(() => events("reminder").find((e) => e.reminder.id === r.id));
  expect(fired.to).toEqual([ana.user.id]);
  expect(fired.reminder.message.body).toBe("remember me");
  await new Promise((r) => setTimeout(r, 400));
  expect(events("reminder").filter((e) => e.reminder.id === r.id)).toHaveLength(1);
  expect((await call(ana, "GET", "/reminders")).json()[0]).toMatchObject({ id: r.id, message: { id: m.id } });
  expect((await call(ben, "DELETE", `/reminders/${r.id}`)).statusCode).toBe(404);
  expect((await call(ana, "DELETE", `/reminders/${r.id}`)).statusCode).toBe(204);
});

test("link previews: first link outside code, Open Graph tags, entities", () => {
  expect(firstUrl("see https://example.com/a?b=1. and http://x.org")).toBe("https://example.com/a?b=1");
  expect(firstUrl("`https://in.code` then [docs](https://docs.example.com/x)")).toBe("https://docs.example.com/x");
  expect(firstUrl("```\nhttps://block.example\n```")).toBeNull();
  expect(firstUrl("no links")).toBeNull();
  expect(firstUrl("(see https://en.wikipedia.org/wiki/Mercury_(planet)).")).toBe("https://en.wikipedia.org/wiki/Mercury_(planet)");
  const meta = parseMeta(
    `<html><head><title>Fallback</title><meta property="og:title" content="Tom &amp; Jerry"><meta content='A &quot;show&quot;' name="description">
     <meta property="og:image" content="/img.png"></head></html>`,
    new URL("https://www.example.com/page"),
  );
  expect(meta).toEqual({ title: "Tom & Jerry", description: 'A "show"', site: "example.com", image: "https://www.example.com/img.png" });
  expect(parseMeta("<title>Only &#x26; title</title>", new URL("https://a.b")).title).toBe("Only & title");
});

test("link previews never reach private or internal addresses", async () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fe80::1", "fd00::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "64:ff9b::7f00:1"])
    expect(isPublicAddress(ip), ip).toBe(false);
  for (const ip of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"]) expect(isPublicAddress(ip), ip).toBe(true);
  const html = (t: string) => t === "text/html";
  const server = http.createServer((req, res) => {
    if (req.url === "/hop") return res.writeHead(302, { location: "http://127.0.0.1:1/" }).end();
    res.writeHead(200, { "content-type": "text/html" }).end("<title>secret</title>");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  afterAll(() => server.close());
  const port = (server.address() as AddressInfo).port;
  expect(await safeFetch(`http://127.0.0.1:${port}/`, html)).toBeNull(); // literal private address, odd port
  expect(await safeFetch("http://127.0.0.1/", html)).toBeNull();
  expect(await safeFetch("http://localhost/", html)).toBeNull(); // the name resolves to a private address
  expect(await safeFetch("http://[::1]/", html)).toBeNull();
  expect(await safeFetch("http://169.254.169.254/latest/meta-data", html)).toBeNull();
  expect(await safeFetch("ftp://example.com/", html)).toBeNull();
  expect(await safeFetch("http://user:pw@example.com/", html)).toBeNull();
  expect((await safeFetch(`http://127.0.0.1:${port}/`, html, true))?.body.toString()).toBe("<title>secret</title>"); // the test bypass works
});

test("a message with a link gets a preview card with the picture through our server; the author can remove it", async () => {
  const { ana, ben, call, send, events } = await setup();
  const server = http.createServer((req, res) => {
    if (req.url === "/pic.png") return res.writeHead(200, { "content-type": "image/png" }).end(png);
    if (req.url === "/moved") return res.writeHead(301, { location: "/page" }).end();
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
      .end(`<meta property="og:title" content="Launch notes"><meta property="og:description" content="What shipped"><meta property="og:site_name" content="Blog"><meta property="og:image" content="/pic.png">`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  afterAll(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/moved`;
  const m = await send(ana, `read this ${url}`);
  const upd = await until(() => events("message.updated").find((e) => e.message.id === m.id && e.message.preview));
  expect(upd.message.preview).toMatchObject({ url, title: "Launch notes", description: "What shipped", site: "Blog", image: true });
  const img = await call(ben, "GET", `/previews/${upd.message.preview.id}/image`);
  expect(img.statusCode).toBe(200);
  expect(img.rawPayload.equals(png)).toBe(true);
  // the next message with the same link uses the cache at once
  expect((await send(ben, url)).preview).toMatchObject({ title: "Launch notes" });
  expect((await call(ben, "DELETE", `/messages/${m.id}/preview`)).statusCode).toBe(403);
  expect((await call(ana, "DELETE", `/messages/${m.id}/preview`)).json().preview).toBeNull();
});
