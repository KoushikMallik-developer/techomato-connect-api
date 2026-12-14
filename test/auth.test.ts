import { createHash } from "node:crypto";
import { Writable } from "node:stream";
import { afterAll, expect, test } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { displayNameFor } from "../src/auth/routes.js";
import { ipBucket } from "../src/auth/limits.js";
import { makeApp, testConfig } from "./helpers.js";

const origin = testConfig().webOrigin;

function login(app: FastifyInstance, email: string, password: string) {
  return app.inject({ method: "POST", url: "/auth/login", headers: { origin }, payload: { email, password } });
}

function cookieOf(res: { cookies: { name: string; value: string }[] }) {
  const c = res.cookies.find((c) => c.name === "connect_session")!;
  return { connect_session: c.value };
}

test("login sets a secure cookie and creates the user in #general", async () => {
  const app = await makeApp();
  const r = await login(app, "Ana@Techomato.com", "right-pass");
  expect(r.statusCode).toBe(200);
  expect(r.json().user).toMatchObject({ email: "ana@techomato.com", displayName: "Ana", deactivatedAt: null });
  const set = String(r.headers["set-cookie"]);
  expect(set).toMatch(/^connect_session=[A-Za-z0-9_-]{43};/);
  for (const part of ["HttpOnly", "Secure", "SameSite=Lax", "Max-Age=2592000", "Path=/"]) expect(set).toContain(part);
  expect(set).not.toContain("Domain=");

  const me = await app.inject({ method: "GET", url: "/me", cookies: cookieOf(r) });
  expect(me.statusCode).toBe(200);
  expect(me.json()).toMatchObject({ email: "ana@techomato.com", displayName: "Ana", isAdmin: true });

  const { rows } = await app.db.query(
    "SELECT u.email FROM members m JOIN users u ON u.id = m.user_id JOIN conversations c ON c.id = m.conversation_id WHERE c.name = 'general'",
  );
  expect(rows.map((r) => r.email)).toContain("ana@techomato.com");
  const joins = () => app.publishedEvents.filter((e) => e.event.type === "member.joined" && e.event.userId === r.json().user.id);
  expect(joins()).toHaveLength(1); // the people already in #general hear about the newcomer

  // a second login reuses the user, and joins nothing
  await login(app, "ana@techomato.com", "right-pass");
  expect((await app.db.query("SELECT count(*)::int AS n FROM users")).rows[0].n).toBe(1);
  expect(joins()).toHaveLength(1);
});

test("display name is built from the local part; non-admins are not admins", async () => {
  const app = await makeApp();
  const r = await login(app, "ben@techomato.com", "right-pass");
  const me = await app.inject({ method: "GET", url: "/me", cookies: cookieOf(r) });
  expect(me.json()).toMatchObject({ displayName: "Ben", isAdmin: false });
  expect(displayNameFor("koushik.mallik@techomato.com")).toBe("Koushik Mallik");
  expect(displayNameFor("mary-jane_o.neil@techomato.com")).toBe("Mary Jane O Neil");
});

test("cookie carries the configured domain", async () => {
  const app = await makeApp({ cookieDomain: "techomato.com" });
  const r = await login(app, "ana@techomato.com", "right-pass");
  expect(String(r.headers["set-cookie"])).toContain("Domain=techomato.com");
});

test("other domains are refused without contacting the mail server", async () => {
  // port 1: contacting the mail server would give 503, not 401
  const app = await makeApp({ imap: { host: "localhost", port: 1 } });
  const r = await login(app, "x@gmail.com", "right-pass");
  expect(r.statusCode).toBe(401);
  expect(r.json()).toEqual({ error: "Wrong email or password" });
});

test("wrong password gives one generic error", async () => {
  const app = await makeApp();
  const r = await login(app, "ana@techomato.com", "wrong");
  expect(r.statusCode).toBe(401);
  expect(r.json()).toEqual({ error: "Wrong email or password" });
  const unknown = await login(app, "nobody@techomato.com", "wrong");
  expect(unknown.statusCode).toBe(401);
  expect(unknown.json()).toEqual({ error: "Wrong email or password" });
  expect(r.headers["set-cookie"]).toBeUndefined();
});

test("bad body shapes are 400", async () => {
  const app = await makeApp();
  for (const payload of [{ email: "ana@techomato.com" }, { email: "ana@techomato.com", password: "" }, { email: 1, password: "x" }, { email: "ana@techomato.com", password: "x".repeat(1025) }]) {
    const r = await app.inject({ method: "POST", url: "/auth/login", headers: { origin }, payload });
    expect(r.statusCode).toBe(400);
    expect(r.json()).toHaveProperty("error");
  }
});

test("mail server down gives 503 and does not count as a failure", async () => {
  const bad = await makeApp({ imap: { host: "localhost", port: 1 } });
  for (let i = 0; i < 11; i++) {
    const r = await login(bad, "ana@techomato.com", "right-pass");
    expect(r.statusCode).toBe(503);
    expect(r.json()).toEqual({ error: "Sign-in is unavailable right now" });
  }
  const good = await buildApp(testConfig()); // same Redis, no flush
  afterAll(() => good.close());
  expect((await login(good, "ana@techomato.com", "right-pass")).statusCode).toBe(200);
}, 120_000);

test("11th failure for one address within 15 minutes is refused", async () => {
  const app = await makeApp();
  for (let i = 0; i < 10; i++) expect((await login(app, "ana@techomato.com", "wrong")).statusCode).toBe(401);
  const r = await login(app, "ANA@techomato.com", "right-pass");
  expect(r.statusCode).toBe(429);
  expect(r.json()).toEqual({ error: "Too many sign-in attempts. Try again in 15 minutes." });
  const ttl = await app.redis.ttl("signin-fail:addr:ana@techomato.com");
  expect(ttl).toBeGreaterThan(890);
  expect(ttl).toBeLessThanOrEqual(900);
  // another address from the same IP is still allowed
  expect((await login(app, "ben@techomato.com", "right-pass")).statusCode).toBe(200);
});

test("success clears the address counter", async () => {
  const app = await makeApp();
  for (let i = 0; i < 9; i++) await login(app, "ana@techomato.com", "wrong");
  expect((await login(app, "ana@techomato.com", "right-pass")).statusCode).toBe(200);
  expect(await app.redis.get("signin-fail:ip:127.0.0.1")).toBe("9"); // the success itself is not a failure
  for (let i = 0; i < 9; i++) expect((await login(app, "ana@techomato.com", "wrong")).statusCode).toBe(401);
});

test("parallel guesses cannot get past the address limit", async () => {
  const app = await makeApp();
  const codes = (await Promise.all(Array.from({ length: 20 }, () => login(app, "ana@techomato.com", "wrong")))).map((r) => r.statusCode);
  // every 401 is one password check against the mail server
  expect(codes.filter((c) => c === 401).length).toBeLessThanOrEqual(10);
  expect(codes.filter((c) => c === 401 || c === 429).length).toBe(20);
}, 60_000);

test("behind one proxy, the IP limit uses the proxy's view of the client", async () => {
  const app = await makeApp({ trustProxy: 1 });
  const from = (first: string) => app.inject({
    method: "POST", url: "/auth/login",
    headers: { origin, "x-forwarded-for": `${first}, 9.9.9.9` },
    payload: { email: `u${first}@gmail.com`, password: "x" },
  });
  for (let i = 0; i < 50; i++) expect((await from(`1.2.3.${i}`)).statusCode).toBe(401);
  expect((await from("5.5.5.5")).statusCode).toBe(429); // rotating the spoofable first entry does not help
  expect(await app.redis.get("signin-fail:ip:9.9.9.9")).toBe("51");
});

test("mail server down is logged without the password", async () => {
  let log = "";
  const stream = new Writable({ write(chunk, _enc, cb) { log += chunk; cb(); } });
  const app = await makeApp({ imap: { host: "localhost", port: 1 } }, { level: "info", stream });
  expect((await login(app, "ana@techomato.com", "right-pass")).statusCode).toBe(503);
  const warn = log.split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((l) => l.level === 40);
  expect(warn).toMatchObject({ host: "localhost", code: expect.any(String) });
  expect(log).not.toContain("right-pass");
});

test("51st failure from one IP is refused", async () => {
  const app = await makeApp();
  for (let i = 0; i < 50; i++) expect((await login(app, `u${i}@gmail.com`, "x")).statusCode).toBe(401);
  expect((await login(app, "ana@techomato.com", "right-pass")).statusCode).toBe(429);
});

test("a deactivated user cannot sign in, but only after the password check", async () => {
  const app = await makeApp();
  await login(app, "cara@techomato.com", "right-pass");
  await app.db.query("UPDATE users SET deactivated_at = now() WHERE email = 'cara@techomato.com'");
  expect((await login(app, "cara@techomato.com", "wrong")).json()).toEqual({ error: "Wrong email or password" });
  const r = await login(app, "cara@techomato.com", "right-pass");
  expect(r.statusCode).toBe(403);
  expect(r.json()).toEqual({ error: "Your Connect account is deactivated" });
  expect(r.headers["set-cookie"]).toBeUndefined();
});

test("POST without the web Origin is 403", async () => {
  const app = await makeApp();
  const none = await app.inject({ method: "POST", url: "/auth/login", payload: { email: "ana@techomato.com", password: "right-pass" } });
  expect(none.statusCode).toBe(403);
  const other = await app.inject({ method: "POST", url: "/auth/logout", headers: { origin: "https://evil.example" } });
  expect(other.statusCode).toBe(403);
  expect((await app.db.query("SELECT count(*)::int AS n FROM users")).rows[0].n).toBe(0);
  // CORS allows exactly the web origin, with credentials
  const pre = await app.inject({ method: "OPTIONS", url: "/auth/login", headers: { origin, "access-control-request-method": "POST" } });
  expect(pre.headers["access-control-allow-origin"]).toBe(origin);
  expect(pre.headers["access-control-allow-credentials"]).toBe("true");
});

test("requests without a valid session are 401", async () => {
  const app = await makeApp();
  expect((await app.inject({ method: "GET", url: "/me" })).json()).toEqual({ error: "Not signed in" });
  const bogus = await app.inject({ method: "GET", url: "/me", cookies: { connect_session: "nope" } });
  expect(bogus.statusCode).toBe(401);
  const r = await login(app, "ana@techomato.com", "right-pass");
  await app.db.query("UPDATE sessions SET expires_at = now() - interval '1 second'");
  expect((await app.inject({ method: "GET", url: "/me", cookies: cookieOf(r) })).statusCode).toBe(401);
});

test("deactivating a user ends their sessions", async () => {
  const app = await makeApp();
  const r = await login(app, "ana@techomato.com", "right-pass");
  await app.db.query("UPDATE users SET deactivated_at = now()");
  expect((await app.inject({ method: "GET", url: "/me", cookies: cookieOf(r) })).statusCode).toBe(401);
});

test("sessions are renewed at most once per hour", async () => {
  const app = await makeApp();
  const r = await login(app, "ana@techomato.com", "right-pass");
  await app.db.query("UPDATE sessions SET last_used_at = now() - interval '30 minutes', expires_at = now() + interval '1 day'");
  await app.inject({ method: "GET", url: "/me", cookies: cookieOf(r) });
  let s = (await app.db.query("SELECT expires_at > now() + interval '2 days' AS renewed FROM sessions")).rows[0];
  expect(s.renewed).toBe(false);
  await app.db.query("UPDATE sessions SET last_used_at = now() - interval '61 minutes'");
  const me = await app.inject({ method: "GET", url: "/me", cookies: cookieOf(r) });
  expect(String(me.headers["set-cookie"])).toContain("Max-Age=2592000"); // the browser cookie is renewed too
  s = (await app.db.query("SELECT expires_at > now() + interval '29 days' AS renewed, last_used_at > now() - interval '1 minute' AS used FROM sessions")).rows[0];
  expect(s).toEqual({ renewed: true, used: true });
});

test("logout ends this session only", async () => {
  const app = await makeApp();
  const a = await login(app, "ana@techomato.com", "right-pass");
  const b = await login(app, "ana@techomato.com", "right-pass");
  const out = await app.inject({ method: "POST", url: "/auth/logout", headers: { origin }, cookies: cookieOf(a) });
  expect(out.statusCode).toBe(204);
  expect(String(out.headers["set-cookie"])).toMatch(/connect_session=;.*Expires=Thu, 01 Jan 1970/);
  expect((await app.inject({ method: "GET", url: "/me", cookies: cookieOf(a) })).statusCode).toBe(401);
  expect((await app.inject({ method: "GET", url: "/me", cookies: cookieOf(b) })).statusCode).toBe(200);
});

test("logout-all ends every session of that user", async () => {
  const app = await makeApp();
  const a = await login(app, "ana@techomato.com", "right-pass");
  const b = await login(app, "ana@techomato.com", "right-pass");
  const ben = await login(app, "ben@techomato.com", "right-pass");
  const out = await app.inject({ method: "POST", url: "/auth/logout-all", headers: { origin }, cookies: cookieOf(a) });
  expect(out.statusCode).toBe(204);
  expect(out.cookies).toEqual([expect.objectContaining({ name: "connect_session", value: "" })]); // cleared, not renewed
  expect((await app.inject({ method: "GET", url: "/me", cookies: cookieOf(a) })).statusCode).toBe(401);
  expect((await app.inject({ method: "GET", url: "/me", cookies: cookieOf(b) })).statusCode).toBe(401);
  expect((await app.inject({ method: "GET", url: "/me", cookies: cookieOf(ben) })).statusCode).toBe(200);
  expect((await app.inject({ method: "POST", url: "/auth/logout-all", headers: { origin } })).statusCode).toBe(401);
});

test("the password never reaches the log", async () => {
  let log = "";
  const stream = new Writable({ write(chunk, _enc, cb) { log += chunk; cb(); } });
  const app = await makeApp({}, { level: "trace", stream });
  await login(app, "ana@techomato.com", "right-pass");
  await login(app, "ana@techomato.com", "right-pass-wrong");
  await login(app, "ana@gmail.com", "right-pass");
  await app.inject({ method: "POST", url: "/auth/login", headers: { origin, "content-type": "application/json" }, payload: '{"email":"ana@techomato.com","password":"right-pass"' });
  const broken = await app.inject({ method: "POST", url: "/auth/login", headers: { origin, "content-type": "application/json" }, payload: '{"password":"right-pass" x}' });
  expect(broken.statusCode).toBe(400);
  expect(broken.body).not.toContain("right-pass");
  await app.inject({ method: "POST", url: "/auth/login", headers: { origin }, payload: { email: "ana@techomato.com", password: "right-pass", extra: 1 } });
  await app.inject({ method: "POST", url: "/auth/login", headers: { origin }, payload: { email: ["right-pass"], password: "right-pass" } });
  expect(log).toContain("/auth/login"); // the logger did run
  expect(log).not.toContain("right-pass");
});

test("stored token is a sha256, not the token", async () => {
  const app = await makeApp();
  const r = await login(app, "ana@techomato.com", "right-pass");
  const token = cookieOf(r).connect_session;
  const { rows } = await app.db.query("SELECT token_hash FROM sessions");
  expect(rows).toEqual([{ token_hash: createHash("sha256").update(token).digest("hex") }]);
});

test("ipBucket: IPv4 as is, IPv4-mapped unwrapped, other IPv6 by /64", () => {
  expect(ipBucket("9.9.9.9")).toBe("9.9.9.9");
  expect(ipBucket("::ffff:1.2.3.4")).toBe("1.2.3.4");
  expect(ipBucket("2001:db8:1:2:aaaa::1")).toBe(ipBucket("2001:db8:1:2:bbbb::2"));
  expect(ipBucket("2001:db8:1:2:aaaa::1")).toBe("2001:db8:1:2::/64");
  expect(ipBucket("2001:db8::1")).toBe("2001:db8:0:0::/64");
  expect(ipBucket("::1")).toBe("0:0:0:0::/64");
  expect(ipBucket("2001:DB8:1:3::1")).not.toBe(ipBucket("2001:db8:1:2::1"));
});

test("an app signs in with X-Client and gets a token instead of a cookie, then uses it as a bearer", async () => {
  const app = await makeApp();
  const r = await app.inject({ method: "POST", url: "/auth/login", headers: { "x-client": "app" }, payload: { email: "ana@techomato.com", password: "right-pass" } });
  expect(r.statusCode).toBe(200); // no Origin header: the web-origin check is for browsers
  expect(r.headers["set-cookie"]).toBeUndefined();
  const { token } = r.json();
  expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);

  const auth = { authorization: `Bearer ${token}`, "x-client": "app" };
  expect((await app.inject({ method: "GET", url: "/me", headers: auth })).json()).toMatchObject({ email: "ana@techomato.com" });
  expect((await app.inject({ method: "GET", url: "/me", headers: { authorization: "Bearer nope" } })).statusCode).toBe(401);
  // without X-Client a write still needs the web origin, so a browser page cannot ride a token
  expect((await app.inject({ method: "POST", url: "/auth/logout", headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(403);
  expect((await app.inject({ method: "POST", url: "/auth/logout", headers: auth })).statusCode).toBe(204);
  expect((await app.inject({ method: "GET", url: "/me", headers: auth })).statusCode).toBe(401);
});
