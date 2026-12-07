import { expect, test } from "vitest";
import { loadConfig } from "../src/config.js";
import { makeApp } from "./helpers.js";

test("health answers ok", async () => {
  const app = await makeApp();
  const r = await app.inject({ method: "GET", url: "/health" });
  expect(r.statusCode).toBe(200);
  expect(r.json()).toEqual({ ok: true });
});

test("config names every missing variable", () => {
  expect(() => loadConfig({})).toThrow(/DATABASE_URL.*REDIS_URL.*WEB_ORIGIN/s);
});

const base = { DATABASE_URL: "x", REDIS_URL: "x", WEB_ORIGIN: "x", MAIL_IMAP_HOST: "x" };

test("TRUST_PROXY is a hop count, default 1", () => {
  expect(loadConfig(base).trustProxy).toBe(1);
  expect(loadConfig({ ...base, TRUST_PROXY: "2" }).trustProxy).toBe(2);
  expect(loadConfig({ ...base, TRUST_PROXY: "0" }).trustProxy).toBe(0);
  expect(loadConfig({ ...base, TRUST_PROXY: "false" }).trustProxy).toBe(0);
  expect(() => loadConfig({ ...base, TRUST_PROXY: "yes" })).toThrow(/TRUST_PROXY/);
});

test("ALLOWED_DOMAIN is lower-cased", () => {
  expect(loadConfig({ ...base, ALLOWED_DOMAIN: "Techomato.COM" }).allowedDomain).toBe("techomato.com");
});

test("CORS preflight allows every method the web app uses", async () => {
  const app = await makeApp();
  const res = await app.inject({
    method: "OPTIONS", url: "/saved/1",
    headers: { origin: app.config.webOrigin, "access-control-request-method": "PUT" },
  });
  for (const m of ["PUT", "PATCH", "DELETE"]) expect(res.headers["access-control-allow-methods"]).toContain(m);
});
