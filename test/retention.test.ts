import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { makeApp, signIn } from "./helpers.js";
import { removeExpired } from "../src/messages/retention.js";

const app = await makeApp();
const ana = await signIn(app, "ana@techomato.com");
const ben = await signIn(app, "ben@techomato.com"), cara = await signIn(app, "cara@techomato.com");
const headers = (u: typeof ana) => ({ cookie: u.cookie, origin: app.config.webOrigin });
const call = (u: typeof ana, method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: object) => app.inject({ method, url, headers: headers(u), payload });
const general = (await call(ana, "GET", "/conversations")).json().find((c: { name: string }) => c.name === "general").id;
await call(ben, "POST", `/conversations/${general}/join`);
const post = async (body: string, parentId?: number) =>
  (await call(ana, "POST", `/conversations/${general}/messages`, { body, clientId: randomUUID(), parentId })).json().id as number;
const age = (ids: number[], days: number) => app.db.query(`UPDATE messages SET created_at = now() - make_interval(days => $2) WHERE id = ANY($1)`, [ids, days]);
const left = async () => (await app.db.query<{ body: string }>("SELECT body FROM messages WHERE kind = 'message' ORDER BY id")).rows.map((r) => r.body);

describe("messages older than 30 days", () => {
  it("are removed unless kept, pinned, saved or holding up a thread", async () => {
    const old = await post("old"), kept = await post("kept"), pinned = await post("pinned"), saved = await post("saved");
    const root = await post("root of a live thread");
    await post("new reply", root);
    const goneRoot = await post("old thread"), oldReply = await post("old reply", goneRoot);
    const young = await post("29 days old");
    const awaited = await post("reply scheduled"), reminded = await post("reminder pending");
    expect((await call(ben, "POST", `/messages/${reminded}/remind`, { at: new Date(Date.now() + 3600_000).toISOString() })).statusCode).toBeLessThan(300);
    expect((await call(ana, "POST", `/conversations/${general}/scheduled`, { body: "later", parentId: awaited, sendAt: new Date(Date.now() + 3600_000).toISOString() })).statusCode).toBeLessThan(300);
    await app.db.query("INSERT INTO files (conversation_id, uploader_id, name, size, mime, storage_key, message_id) VALUES ($1, $2, 'a.txt', 1, 'text/plain', $3, $4)", [general, ana.user.id, randomUUID(), old]);
    expect((await call(ben, "PUT", `/messages/${kept}/keep`)).json().kept).toBe(true); // anyone in the chat, not only the author
    await call(ben, "PUT", `/conversations/${general}/pins/${pinned}`);
    await call(ben, "PUT", `/saved/${saved}`);
    await age([old, kept, pinned, saved, root, goneRoot, oldReply, awaited, reminded], 31);
    await age([young], 29);

    expect(await removeExpired(app)).toBe(3); // old, old reply, old thread
    expect(await left()).toEqual(["kept", "pinned", "saved", "root of a live thread", "new reply", "29 days old", "reply scheduled", "reminder pending"]);
    expect(app.publishedEvents.filter((e) => e.event.type === "message.deleted").map((e) => (e.event.message as { id: number }).id).sort()).toEqual([old, goneRoot, oldReply].sort());
    expect((await app.db.query("SELECT 1 FROM files")).rowCount).toBe(0); // the expired message's file went with it

    expect((await call(ana, "DELETE", `/messages/${kept}/keep`)).json().kept).toBe(false);
    expect(await removeExpired(app)).toBe(1);
    expect(await left()).not.toContain("kept");
  });

  it("cannot be kept by someone outside the conversation", async () => {
    const dm = (await call(ana, "POST", "/dms", { userIds: [cara.user.id] })).json();
    const id = (await call(ana, "POST", `/conversations/${dm.id}/messages`, { body: "mine", clientId: randomUUID() })).json().id;
    expect((await call(ben, "PUT", `/messages/${id}/keep`)).statusCode).toBe(404);
  });
});
