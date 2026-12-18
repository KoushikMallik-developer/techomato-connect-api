import { afterAll, expect, test } from "vitest";
import { createServer } from "node:http";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { loadConfig } from "../src/config.js";
import { makeApp, signIn } from "./helpers.js";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
type Sent = { token: string; data: Record<string, string>; android: { priority: string; ttl?: string } };

/** Stands in for Google: records every push; a token that contains "gone" is answered as unregistered. */
async function fakeGoogle() {
  const sent: Sent[] = [];
  let signIns = 0;
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/token") {
        signIns++;
        return res.end(JSON.stringify({ access_token: "google-token", expires_in: 3600 }));
      }
      const { message } = JSON.parse(raw);
      sent.push(message);
      if (message.token.includes("gone")) return res.writeHead(404).end("{}");
      res.end("{}");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  afterAll(() => { server.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { sent, signIns: () => signIns, fcm: { projectId: "demo", clientEmail: "push@demo.iam.gserviceaccount.com", privateKey, apiBase: base, tokenUrl: `${base}/token` } };
}

async function setup(over: { laterMs?: number } = {}) {
  const google = await fakeGoogle();
  const app = await makeApp({ fcm: google.fcm, ...over });
  const ana = await signIn(app, "ana@techomato.com");
  const ben = await signIn(app, "ben@techomato.com");
  const cara = await signIn(app, "cara@techomato.com");
  const call = (who: { cookie: string }, method: "GET" | "POST" | "PUT" | "PATCH", url: string, payload?: object) =>
    app.inject({ method, url, headers: { origin: app.config.webOrigin, cookie: who.cookie }, payload });
  const gen = (await app.db.query("SELECT id::int FROM conversations WHERE name = 'general'")).rows[0].id as number;
  const phone = (name: string) => `${name}-${"x".repeat(30)}`;
  const register = (who: { cookie: string }, name: string) => call(who, "PUT", "/devices", { token: phone(name) });
  const post = async (who: { cookie: string }, conv: number, body: string, extra: object = {}) =>
    (await call(who, "POST", `/conversations/${conv}/messages`, { body, clientId: randomUUID(), ...extra })).json();
  const prefs = async (who: { cookie: string }, conv: number, body: object) => expect((await call(who, "PATCH", `/conversations/${conv}/prefs`, body)).statusCode).toBe(200);
  /** Pushes go out after the request returns: wait until they stop arriving, then take them. */
  const took = async () => { let n = -1; while (n !== google.sent.length) { n = google.sent.length; await pause(200); } return google.sent.splice(0); };
  const who = async () => [...new Set((await took()).map((s) => s.token.split("-x")[0]))].sort();
  return { app, ana, ben, cara, call, gen, phone, register, post, prefs, took, who, google };
}

test("a channel message pushes only the mentioned or 'all' phones, with ids and no text; mute and pause silence", async () => {
  const { app, ana, ben, cara, gen, register, post, prefs, took, who, google } = await setup();
  await register(ana, "ana");
  await register(ben, "ben");
  await register(cara, "cara");
  await post(ana, gen, "plain hello");
  expect(await who()).toEqual([]);
  const sent = await post(ana, gen, `secret plan <@${ben.user.id}>`);
  expect(await took()).toEqual([{ token: expect.stringContaining("ben-"), data: { type: "message", conversationId: String(gen), messageId: String(sent.id) }, android: { priority: "HIGH" } }]);
  expect(google.signIns()).toBe(1);
  await prefs(cara, gen, { notify: "all" });
  await post(ana, gen, "for everyone who listens");
  expect(await who()).toEqual(["cara"]);
  await prefs(cara, gen, { muted: true });
  await post(ana, gen, `muted <@${cara.user.id}>`);
  expect(await who()).toEqual([]);
  await app.db.query("UPDATE users SET paused_until = now() + interval '1 hour' WHERE id = $1", [ben.user.id]);
  await post(ana, gen, `paused <@${ben.user.id}>`);
  expect(await who()).toEqual([]);
});

test("a thread reply goes to its followers; a huddle start to members; a DM huddle rings; an unknown token is forgotten", async () => {
  const { app, ana, ben, cara, call, gen, register, post, prefs, took, who } = await setup();
  await register(ben, "ben");
  await register(cara, "gone-cara");
  const root = await post(ben, gen, "a thread");
  await took();
  await post(ana, gen, "a reply", { parentId: root.id });
  expect(await who()).toEqual(["ben"]);
  await prefs(ben, gen, { notify: "nothing" });
  await call(ana, "POST", `/conversations/${gen}/huddle/join`);
  expect(await who()).toEqual(["gone-cara"]);
  expect((await app.db.query("SELECT 1 FROM devices")).rowCount).toBe(1); // cara's token was unregistered
  await call(ana, "POST", `/conversations/${gen}/huddle/leave`);
  await took();
  const dm = (await call(ana, "POST", "/dms", { userIds: [ben.user.id] })).json().id as number;
  await prefs(ben, dm, { muted: true });
  await call(ana, "POST", `/conversations/${dm}/huddle/join`);
  expect(await took()).toEqual([expect.objectContaining({ data: { type: "ring", conversationId: String(dm), fromUserId: String(ana.user.id) }, android: { priority: "HIGH", ttl: "120s" } })]);
});

test("the note for a push reads names, stays private to members, and signing out removes the phone", async () => {
  const { app, ana, ben, cara, call, gen, register, post } = await setup();
  const sent = await post(ana, gen, `hi <@${ben.user.id}>`);
  const note = (who: { cookie: string }, conv: number) => call(who, "GET", `/push/note?type=message&conversationId=${conv}&messageId=${sent.id}`);
  expect((await note(ben, gen)).json()).toEqual({ title: "# general", text: `${ana.user.displayName}: hi @${ben.user.displayName}` });
  const dm = (await call(ana, "POST", "/dms", { userIds: [ben.user.id] })).json().id as number;
  expect((await note(cara, dm)).statusCode).toBe(404); // not in that conversation
  expect((await note(ben, dm)).statusCode).toBe(404); // the message is not from there
  expect((await call({ cookie: "" }, "PUT", "/devices", { token: "x".repeat(30) })).statusCode).toBe(401);
  await register(ana, "ana");
  await register(ben, "ana"); // the same phone, a new person: it moves
  expect((await app.db.query("SELECT s.user_id::int AS u FROM devices d JOIN sessions s ON s.id = d.session_id")).rows).toEqual([{ u: ben.user.id }]);
  await call(ben, "POST", "/auth/logout");
  expect((await app.db.query("SELECT 1 FROM devices")).rowCount).toBe(0);
});

test("a plain direct message and a fired reminder push; a mention never pushes the same phone twice", async () => {
  const { app, ana, ben, call, gen, register, post, prefs, took } = await setup({ laterMs: 200 }); // only this app fires reminders
  await register(ben, "ben");
  const dm = (await call(ana, "POST", "/dms", { userIds: [ben.user.id] })).json().id as number;
  await took();
  const sent = await post(ana, dm, "lunch?");
  expect((await took()).map((s) => s.data)).toEqual([{ type: "message", conversationId: String(dm), messageId: String(sent.id) }]);
  await post(ana, dm, `lunch <@${ben.user.id}>?`);
  expect(await took()).toHaveLength(1);
  await prefs(ben, gen, { notify: "all" });
  await post(ana, gen, `all of it <@${ben.user.id}>`);
  expect(await took()).toHaveLength(1);
  const root = await post(ben, gen, "a thread");
  await post(ana, gen, `a reply <@${ben.user.id}>`, { parentId: root.id });
  expect(await took()).toHaveLength(1);
  expect((await call(ben, "POST", `/messages/${sent.id}/remind`, { at: new Date(Date.now() + 1000).toISOString() })).statusCode).toBe(201);
  await pause(2500);
  expect((await took()).map((s) => s.data)).toEqual([{ type: "reminder", conversationId: String(dm), messageId: String(sent.id) }]);
}, 30_000);

test("the Firebase key is read from a base64 variable, and a bad one stops the start without quoting it", () => {
  const env = { DATABASE_URL: "x", REDIS_URL: "x", WEB_ORIGIN: "http://x", MAIL_IMAP_HOST: "x" };
  const b64 = (s: string) => Buffer.from(s).toString("base64");
  const load = (value: string) => loadConfig({ ...env, FCM_SERVICE_ACCOUNT_BASE64: value }).fcm;
  expect(load(b64(JSON.stringify({ project_id: "p", client_email: "e", private_key: "k" })))).toEqual({ projectId: "p", clientEmail: "e", privateKey: "k" });
  for (const bad of [b64("secret-not-json"), b64("{}"), b64("null")]) expect(() => load(bad)).toThrow(/^FCM_SERVICE_ACCOUNT_BASE64 is not/);
});
