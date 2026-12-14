import type { FastifyInstance } from "fastify";
import { checkMailPassword } from "./imap.js";
import { attemptSucceeded, releaseAttempt, reserveAttempt } from "./limits.js";
import { createSession, hashToken, userColumns, type User } from "./sessions.js";
import { COOKIE, cookieOptions, isApp, requireUser, sessionToken } from "./guard.js";
import { publish } from "../live/publish.js";

const WRONG = { error: "Wrong email or password" };

/** "koushik.mallik@x" → "Koushik Mallik" */
export function displayNameFor(email: string): string {
  const local = email.split("@")[0];
  const words = local.split(/[._-]+/).filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1));
  return words.join(" ") || local;
}

const loginSchema = {
  body: {
    type: "object",
    required: ["email", "password"],
    additionalProperties: false,
    properties: {
      email: { type: "string", minLength: 3, maxLength: 254 },
      password: { type: "string", minLength: 1, maxLength: 1024 },
    },
  },
};

export async function authRoutes(app: FastifyInstance) {
  const { config, db, redis } = app;

  app.post<{ Body: { email: string; password: string } }>("/auth/login", { schema: loginSchema }, async (req, reply) => {
    const email = req.body.email.trim().toLowerCase();
    if (!(await reserveAttempt(redis, email, req.ip))) {
      return reply.code(429).send({ error: "Too many sign-in attempts. Try again in 15 minutes." });
    }
    if (!email.endsWith("@" + config.allowedDomain)) return reply.code(401).send(WRONG);
    const result = await checkMailPassword(config.imap, email, req.body.password, req.log);
    if (result === "unavailable") {
      await releaseAttempt(redis, email, req.ip);
      return reply.code(503).send({ error: "Sign-in is unavailable right now" });
    }
    if (result === "denied") return reply.code(401).send(WRONG);
    await attemptSucceeded(redis, email, req.ip);

    const { rows } = await db.query<User>(
      `INSERT INTO users AS u (email, display_name) VALUES ($1, $2)
       ON CONFLICT (email) DO UPDATE SET email = EXCLUDED.email
       RETURNING ${userColumns}`,
      [email, displayNameFor(email)],
    );
    const user = rows[0];
    if (user.deactivatedAt) return reply.code(403).send({ error: "Your Connect account is deactivated" });
    const joined = await db.query<{ id: number }>(
      `INSERT INTO members (conversation_id, user_id)
       SELECT id, $1 FROM conversations WHERE kind = 'channel' AND name = 'general'
       ON CONFLICT DO NOTHING RETURNING conversation_id::int AS id`,
      [user.id],
    );
    // A first sign-in joins #general: tell everyone there, as any other join does, so member lists stay current.
    for (const { id } of joined.rows) await publish(app, id, { type: "member.joined", conversationId: id, userId: user.id });
    const token = await createSession(db, user.id, req.headers["user-agent"]);
    if (isApp(req)) return { user, token }; // an app keeps the token itself; no cookie
    reply.setCookie(COOKIE, token, cookieOptions(config.cookieDomain));
    return { user };
  });

  app.post("/auth/logout", async (req, reply) => {
    const token = sessionToken(req);
    if (token) await db.query("DELETE FROM sessions WHERE token_hash = $1", [hashToken(token)]);
    const { maxAge, ...opts } = cookieOptions(config.cookieDomain);
    return reply.clearCookie(COOKIE, opts).code(204).send();
  });

  app.post("/auth/logout-all", { preHandler: requireUser }, async (req, reply) => {
    await db.query("DELETE FROM sessions WHERE user_id = $1", [req.user.id]);
    const { maxAge, ...opts } = cookieOptions(config.cookieDomain);
    return reply.clearCookie(COOKIE, opts).code(204).send();
  });

  app.get("/me", { preHandler: requireUser }, async (req) => ({ ...req.user, features: { files: !!config.s3, huddles: !!config.livekit } }));
}
