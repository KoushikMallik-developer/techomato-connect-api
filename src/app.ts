import Fastify, { type FastifyInstance, type FastifyServerOptions } from "fastify";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import { isApp } from "./auth/guard.js";
import pg from "pg";
import { Redis } from "ioredis";
import type { Config } from "./config.js";
import { migrate } from "./db/migrate.js";
import { authRoutes } from "./auth/routes.js";
import { userRoutes } from "./users/routes.js";
import { conversationRoutes } from "./conversations/routes.js";
import { messageRoutes } from "./messages/routes.js";
import { liveRoutes } from "./live/socket.js";
import { messageExtraRoutes } from "./messages/extras.js";
import { groupRoutes } from "./groups/routes.js";
import { searchRoutes } from "./search/routes.js";
import { fileRoutes } from "./files/routes.js";
import { huddleRoutes } from "./huddles/routes.js";
import { previewRoutes } from "./messages/previews.js";
import { organizeRoutes } from "./conversations/organize.js";
import { pushRoutes } from "./push/routes.js";

declare module "fastify" {
  interface FastifyInstance {
    db: pg.Pool;
    redis: Redis;
    config: Config;
  }
}

export type AppLogger = FastifyServerOptions["logger"];

export async function buildApp(
  config: Config,
  logger: AppLogger = process.env.NODE_ENV !== "test" && !process.env.VITEST,
): Promise<FastifyInstance> {
  // Trust the nearest `trustProxy` hops (Fastify fails closed on a bare number, so pass a function):
  // with 1, req.ip is the rightmost X-Forwarded-For entry, the one our proxy added.
  const hops = config.trustProxy;
  const app = Fastify({ logger, trustProxy: hops > 0 ? (_addr: string, i: number) => i < hops : false });
  const db = new pg.Pool({ connectionString: config.databaseUrl });
  const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: 1 });
  db.on("error", (err) => app.log.error(err));
  redis.on("error", (err) => app.log.error(err));
  app.decorate("db", db);
  app.decorate("redis", redis);
  app.decorate("config", config);
  app.decorate("publishedEvents", []); // publish() cannot decorate once the app is ready
  app.addHook("onClose", async () => {
    await db.end();
    redis.disconnect();
  });

  // Thrown errors (bad JSON, schema validation) never echo or log their message: it can quote the
  // request body, which for /auth/login holds the password.
  app.setErrorHandler((err: { statusCode?: number }, req, reply) => {
    const status = err.statusCode && err.statusCode >= 400 && err.statusCode < 500 ? err.statusCode : 500;
    if (status === 500) req.log.error({ err }, "request failed");
    return reply.code(status).send({ error: status === 500 ? "Something went wrong" : "Invalid request" });
  });

  await app.register(cookie);
  await app.register(cors, { origin: config.webOrigin, credentials: true, methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] });
  // CSRF guard: every write must come from the web app.
  app.addHook("onRequest", async (req, reply) => {
    if (!["GET", "HEAD", "OPTIONS"].includes(req.method) && req.headers.origin !== config.webOrigin && !isApp(req)) {
      return reply.code(403).send({ error: "Forbidden" });
    }
  });
  await app.register(conversationRoutes);
  await app.register(messageRoutes);
  await app.register(messageExtraRoutes);
  await app.register(groupRoutes);
  await app.register(searchRoutes);
  await app.register(fileRoutes);
  await app.register(huddleRoutes);
  await app.register(previewRoutes);
  await app.register(organizeRoutes);
  await app.register(pushRoutes);
  await app.register(authRoutes);
  await app.register(userRoutes);
  await app.register(liveRoutes);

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
