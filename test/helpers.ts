import { afterAll } from "vitest";
import { buildApp } from "../src/app.js";
import type { Config } from "../src/config.js";

export function testConfig(overrides: Partial<Config> = {}): Config {
  return {
    port: 0,
    databaseUrl: "postgres://postgres:postgres@localhost:54320/connect_test",
    redisUrl: "redis://localhost:56379/15",
    webOrigin: "http://localhost:5173",
    cookieDomain: "",
    imap: { host: "localhost", port: 3993, tls: { rejectUnauthorized: false } },
    allowedDomain: "techomato.com",
    adminEmails: new Set(["ana@techomato.com"]),
    trustProxy: false,
    ...overrides,
  };
}

export async function makeApp(overrides: Partial<Config> = {}) {
  const app = await buildApp(testConfig(overrides));
  afterAll(() => app.close());
  return app;
}
