import { afterAll, expect, test } from "vitest";
import pg from "pg";
import { readdirSync } from "node:fs";
import { migrate, migrationsDir } from "../src/db/migrate.js";

const base = "postgres://postgres:postgres@localhost:54320/";
const admin = new pg.Pool({ connectionString: base + "connect_test" });
const poolA = new pg.Pool({ connectionString: base + "connect_migrate_test" });
const poolB = new pg.Pool({ connectionString: base + "connect_migrate_test" });

afterAll(async () => {
  await Promise.all([poolA.end(), poolB.end()]);
  await admin.end();
});

test("two instances migrating at once apply each file once", async () => {
  await admin.query("DROP DATABASE IF EXISTS connect_migrate_test WITH (FORCE)");
  await admin.query("CREATE DATABASE connect_migrate_test");
  const [a, b] = await Promise.all([migrate(poolA), migrate(poolB)]);
  expect([...a, ...b].sort()).toEqual(readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort());
  const { rows } = await poolA.query("select name from conversations where kind='channel'");
  expect(rows).toEqual([{ name: "general" }]);
  expect(await migrate(poolA)).toEqual([]);
}, 30_000);
