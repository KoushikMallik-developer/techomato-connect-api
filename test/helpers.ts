import { afterAll } from "vitest";
import { buildApp, type AppLogger } from "../src/app.js";
import { readFileSync } from "node:fs";
import type { Config } from "../src/config.js";
import { migrationsDir } from "../src/db/migrate.js";

// Reuse the #general INSERT from 001_init.sql so the seed lives in one place.
const seedGeneral = readFileSync(migrationsDir + "001_init.sql", "utf8").match(/INSERT INTO conversations[^;]*;/)![0];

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
    trustProxy: 0,
    s3: { endpoint: "http://localhost:53900", region: "garage", bucket: "connect-test", accessKeyId: "GK0123456789abcdef01234567", secretAccessKey: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" },
    livekit: { url: "ws://localhost:7880", apiKey: "devkey", apiSecret: "secret" },
    ...overrides,
  };
}

export async function makeApp(overrides: Partial<Config> = {}, logger?: AppLogger) {
  const app = await buildApp(testConfig(overrides), logger);
  const { rows } = await app.db.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'schema_migrations'");
  await app.db.query(`TRUNCATE ${rows.map((r) => r.tablename).join(", ")} RESTART IDENTITY CASCADE`);
  await app.db.query(seedGeneral);
  await app.redis.flushdb();
  afterAll(() => app.close());
  return app;
}

export async function signIn(app: Awaited<ReturnType<typeof makeApp>>, email: string) {
  const res = await app.inject({
    method: "POST",
    url: "/auth/login",
    headers: { origin: app.config.webOrigin },
    payload: { email, password: "right-pass" },
  });
  if (res.statusCode !== 200) throw new Error(`signIn ${email}: ${res.statusCode} ${res.body}`);
  const cookie = res.cookies.find((c) => c.name === "connect_session")!;
  return { cookie: `connect_session=${cookie.value}`, user: res.json().user };
}
