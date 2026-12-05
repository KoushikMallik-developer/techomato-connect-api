import Fastify, { type FastifyInstance } from "fastify";
import pg from "pg";
import { Redis } from "ioredis";
import type { Config } from "./config.js";
import { migrate } from "./db/migrate.js";

declare module "fastify" {
  interface FastifyInstance {
    db: pg.Pool;
    redis: Redis;
    config: Config;
  }
}

export async function buildApp(config: Config): Promise<FastifyInstance> {
  const app = Fastify({ logger: process.env.NODE_ENV !== "test" && !process.env.VITEST, trustProxy: config.trustProxy });
  const db = new pg.Pool({ connectionString: config.databaseUrl });
  const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: 1 });
  db.on("error", (err) => app.log.error(err));
  redis.on("error", (err) => app.log.error(err));
  app.decorate("db", db);
  app.decorate("redis", redis);
  app.decorate("config", config);
  app.addHook("onClose", async () => {
    await db.end();
    redis.disconnect();
  });

  app.get("/health", async (_req, reply) => {
    try {
      await db.query("SELECT 1");
      await redis.ping();
      return { ok: true };
    } catch (err) {
      app.log.error(err);
      return reply.code(503).send({ ok: false });
    }
  });

  await migrate(db);
  return app;
}
