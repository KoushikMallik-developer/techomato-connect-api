import { expect, test } from "vitest";
import { randomUUID } from "node:crypto";
import { HeadObjectCommand } from "@aws-sdk/client-s3";
import { makeApp, signIn } from "./helpers.js";
import { cleanupOrphans, storage } from "../src/files/storage.js";

type Who = { cookie: string; user: { id: number } };

function multipart(name: string, type: string, data: Buffer) {
  const boundary = "----connect" + randomUUID();
  const head = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n`;
  return { payload: Buffer.concat([Buffer.from(head), data, Buffer.from(`\r\n--${boundary}--\r\n`)]), type: `multipart/form-data; boundary=${boundary}` };
}

async function setup(over = {}) {
  const app = await makeApp({ maxFileBytes: 1024 * 1024, ...over });
  const ana = await signIn(app, "ana@techomato.com");
  const ben = await signIn(app, "ben@techomato.com");
  const cara = await signIn(app, "cara@techomato.com");
  const call = (who: Who, method: "GET" | "POST" | "PATCH" | "DELETE" | "PUT", url: string, payload?: object, headers = {}) =>
    app.inject({ method, url, headers: { origin: app.config.webOrigin, cookie: who.cookie, ...headers }, payload });
  const gen = (await app.db.query("SELECT id::int FROM conversations WHERE name = 'general'")).rows[0].id as number;
  const upload = (who: Who, conv: number, name: string, type: string, data: Buffer) => {
    const m = multipart(name, type, data);
    return app.inject({ method: "POST", url: `/conversations/${conv}/files`, headers: { origin: app.config.webOrigin, cookie: who.cookie, "content-type": m.type }, payload: m.payload });
  };
  const send = (who: Who, conv: number, body: string, fileIds: number[]) =>
    call(who, "POST", `/conversations/${conv}/messages`, { body, clientId: randomUUID(), fileIds });
  return { app, ana, ben, cara, call, gen, upload, send };
}

const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

test("upload, attach to a message with no text, download as a member with safe headers", async () => {
  const { ana, ben, call, gen, upload, send } = await setup();
  const up = await upload(ana, gen, "shot.png", "image/png", png);
  expect(up.statusCode).toBe(201);
  const file = up.json().file;
  expect(file).toMatchObject({ name: "shot.png", size: png.length, mime: "image/png" });
  const sent = await send(ana, gen, "", [file.id]);
  expect(sent.statusCode).toBe(201);
  expect(sent.json().files).toEqual([{ id: file.id, name: "shot.png", size: png.length, mime: "image/png" }]);
  const got = await call(ben, "GET", `/files/${file.id}`);
  expect(got.statusCode).toBe(200);
  expect(got.rawPayload.equals(png)).toBe(true);
  expect(got.headers["content-type"]).toBe("image/png");
  expect(got.headers["content-disposition"]).toMatch(/^inline; filename\*=UTF-8''shot\.png$/);
  expect(got.headers["x-content-type-options"]).toBe("nosniff");
  expect(got.headers["content-security-policy"]).toBe("sandbox");
  expect(got.headers["cross-origin-resource-policy"]).toBe("same-site");
  expect((await call(ben, "GET", `/conversations/${gen}/files`)).json().map((f: any) => f.id)).toEqual([file.id]);
});

test("types that could run script are served as attachments; ranges work", async () => {
  const { ana, gen, call, upload } = await setup();
  for (const [name, type] of [["x.svg", "image/svg+xml"], ["x.html", "text/html"], ["x.bin", "application/octet-stream"], ["evil.png", "text/html"]]) {
    const f = (await upload(ana, gen, name, type, Buffer.from("<svg onload=alert(1)>"))).json().file;
    const got = await call(ana, "GET", `/files/${f.id}`);
    expect(got.headers["content-disposition"], name).toMatch(/^attachment;/);
    expect(got.headers["content-security-policy"]).toBe("sandbox");
  }
  const f = (await upload(ana, gen, "clip.mp4", "video/mp4", Buffer.from("0123456789"))).json().file;
  const part = await call(ana, "GET", `/files/${f.id}`, undefined, { range: "bytes=2-5" });
  expect(part.statusCode).toBe(206);
  expect(part.body).toBe("2345");
  expect(part.headers["content-range"]).toBe("bytes 2-5/10");
  expect(part.headers["content-disposition"]).toMatch(/^inline;/);
});

test("non-members get 404; over-limit uploads get 413 and store nothing", async () => {
  const { app, ana, cara, call, upload } = await setup();
  const priv = (await call(ana, "POST", "/channels", { name: "vault", isPrivate: true })).json().id;
  const f = (await upload(ana, priv, "a.txt", "text/plain", Buffer.from("secret"))).json().file;
  expect((await call(cara, "GET", `/files/${f.id}`)).statusCode).toBe(404);
  expect((await upload(cara, priv, "b.txt", "text/plain", Buffer.from("x"))).statusCode).toBe(404);
  expect((await call(cara, "GET", `/conversations/${priv}/files`)).statusCode).toBe(404);
  const big = await upload(ana, priv, "big.bin", "application/octet-stream", Buffer.alloc(1024 * 1024 + 1));
  expect(big.statusCode).toBe(413);
  expect((await app.db.query("SELECT count(*)::int AS n FROM files WHERE name = 'big.bin'")).rows[0].n).toBe(0);
});

test("fileIds must be my own unattached files in this conversation", async () => {
  const { ana, ben, call, gen, upload, send } = await setup();
  const other = (await call(ana, "POST", "/channels", { name: "other", isPrivate: false })).json().id;
  const mine = (await upload(ana, gen, "a.txt", "text/plain", Buffer.from("a"))).json().file;
  const elsewhere = (await upload(ana, other, "b.txt", "text/plain", Buffer.from("b"))).json().file;
  expect((await send(ben, gen, "steal", [mine.id])).statusCode).toBe(400);
  expect((await send(ana, gen, "wrong place", [elsewhere.id])).statusCode).toBe(400);
  expect((await send(ana, gen, "", [])).statusCode).toBe(400);
  expect((await send(ana, gen, "ok", [mine.id])).statusCode).toBe(201);
  expect((await send(ana, gen, "again", [mine.id])).statusCode).toBe(400);
});

test("deleting a message deletes its stored files; cleanup removes only old unattached uploads", async () => {
  const { app, ana, call, gen, upload, send } = await setup();
  const f = (await upload(ana, gen, "a.txt", "text/plain", Buffer.from("a"))).json().file;
  const m = (await send(ana, gen, "with file", [f.id])).json();
  const key = (await app.db.query("SELECT storage_key FROM files WHERE id = $1", [f.id])).rows[0].storage_key;
  await call(ana, "DELETE", `/messages/${m.id}`);
  await expect(storage(app).client.send(new HeadObjectCommand({ Bucket: app.config.s3!.bucket, Key: key }))).rejects.toThrow();
  expect((await call(ana, "GET", `/files/${f.id}`)).statusCode).toBe(404);

  const old = (await upload(ana, gen, "old.txt", "text/plain", Buffer.from("o"))).json().file;
  const fresh = (await upload(ana, gen, "new.txt", "text/plain", Buffer.from("n"))).json().file;
  await app.db.query("UPDATE files SET created_at = now() - interval '25 hours' WHERE id = $1", [old.id]);
  expect(await cleanupOrphans(app)).toBe(1);
  const left = (await app.db.query("SELECT id::int FROM files ORDER BY id")).rows.map((r) => r.id);
  expect(left).toEqual([fresh.id]);
});

test("search: has:file and file names", async () => {
  const { ana, call, gen, upload, send } = await setup();
  const f = (await upload(ana, gen, "quarterly-report.pdf", "application/pdf", Buffer.from("%PDF"))).json().file;
  await send(ana, gen, "see attached", [f.id]);
  await send(ana, gen, "no file here", []);
  const q = async (s: string) => (await call(ana, "GET", `/search?q=${encodeURIComponent(s)}`)).json().messages.map((m: any) => m.body);
  expect(await q("has:file")).toEqual(["see attached"]);
  expect(await q("quarterly")).toEqual(["see attached"]);
});

test("without storage settings, file routes answer 503 and /me says files are off", async () => {
  const { ana, call, gen, upload } = await setup({ s3: undefined });
  expect((await upload(ana, gen, "a.txt", "text/plain", Buffer.from("a"))).statusCode).toBe(503);
  expect((await call(ana, "GET", "/me")).json().features).toMatchObject({ files: false });
});

test("files of a deleted message are never served, even if storage cleanup failed", async () => {
  const { app, ana, ben, call, gen, upload, send } = await setup();
  const f = (await upload(ana, gen, "a.txt", "text/plain", Buffer.from("a"))).json().file;
  const m = (await send(ana, gen, "x", [f.id])).json();
  await app.db.query("UPDATE messages SET deleted_at = now() WHERE id = $1", [m.id]); // as if S3 failed right after
  expect((await call(ben, "GET", `/files/${f.id}`)).statusCode).toBe(404);
  expect((await call(ben, "GET", `/conversations/${gen}/files`)).json()).toEqual([]);
});

test("an unsent upload can be fetched only by its uploader", async () => {
  const { ana, ben, call, gen, upload } = await setup();
  const f = (await upload(ana, gen, "draft.txt", "text/plain", Buffer.from("d"))).json().file;
  expect((await call(ben, "GET", `/files/${f.id}`)).statusCode).toBe(404);
  expect((await call(ana, "GET", `/files/${f.id}`)).statusCode).toBe(200);
});

test("search treats % and _ in file names literally", async () => {
  const { ana, call, gen, upload, send } = await setup();
  const f = (await upload(ana, gen, "report.pdf", "application/pdf", Buffer.from("%PDF"))).json().file;
  await send(ana, gen, "see attached", [f.id]);
  expect((await call(ana, "GET", `/search?q=${encodeURIComponent("%")}`)).json().messages).toEqual([]);
  expect((await call(ana, "GET", `/search?q=${encodeURIComponent("rep_rt")}`)).json().messages).toEqual([]);
});
