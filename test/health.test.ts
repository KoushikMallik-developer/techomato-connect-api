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
