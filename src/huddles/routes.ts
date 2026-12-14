import type { FastifyInstance } from "fastify";
import { AccessToken, RoomServiceClient } from "livekit-server-sdk";
import { requireUser } from "../auth/guard.js";
import { requireMember } from "../conversations/access.js";
import { publish } from "../live/publish.js";
import { findMessage } from "../messages/query.js";

// Who is in a huddle is what clients report: join, then a heartbeat every 15 s. Each person's entry
// expires (30 s by default), so a closed tab drops out without any LiveKit webhook.
const key = (conversationId: number) => `huddle:${conversationId}`; // hash userId -> expiry (ms)
const started = (conversationId: number) => `huddle:started:${conversationId}`; // "<ms>:<userId>" while a huddle runs
const ACTIVE = "huddles:active"; // conversation ids that may have a huddle
const idParams = { type: "object", required: ["id"], properties: { id: { type: "integer", minimum: 1 } } };

/** People in the huddle now (expired entries removed), and whether any expired. */
async function people(app: FastifyInstance, conversationId: number): Promise<{ ids: number[]; expired: boolean }> {
  const all = await app.redis.hgetall(key(conversationId));
  const now = Date.now();
  const gone = Object.keys(all).filter((u) => Number(all[u]) < now);
  if (gone.length) await app.redis.hdel(key(conversationId), ...gone);
  const ids = Object.keys(all).filter((u) => !gone.includes(u)).map(Number).sort((a, b) => a - b);
  if (!ids.length) {
    await app.redis.srem(ACTIVE, String(conversationId));
    await ended(app, conversationId); // however the last person went: left, timed out or removed
  }
  return { ids, expired: gone.length > 0 };
}

/** "less than a minute", "12 min", "1 h 5 min". */
export function lasted(ms: number): string {
  const min = Math.floor(ms / 60_000);
  if (min < 1) return "less than a minute";
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h${min % 60 ? ` ${min % 60} min` : ""}`;
}

/** Writes a huddle line into the chat. A failure here must never break the huddle itself. */
async function postLine(app: FastifyInstance, conversationId: number, userId: number, kind: string, body: string) {
  try {
    const { rows } = await app.db.query<{ id: number }>(
      "INSERT INTO messages (conversation_id, user_id, body, kind) VALUES ($1, $2, $3, $4) RETURNING id::int AS id",
      [conversationId, userId, body, kind],
    );
    await publish(app, conversationId, { type: "message.created", message: await findMessage(app.db, rows[0].id) });
  } catch (err) {
    app.log.error(err);
  }
}

/** The first person in: tells the conversation a huddle started. The NX makes sure only one caller posts. */
async function began(app: FastifyInstance, conversationId: number, userId: number) {
  // The expiry only clears a start left behind by a crash.
  if (!(await app.redis.set(started(conversationId), `${Date.now()}:${userId}`, "EX", 86_400, "NX"))) return;
  const name = (await app.db.query<{ n: string }>("SELECT display_name AS n FROM users WHERE id = $1", [userId])).rows[0]?.n ?? "Someone";
  await postLine(app, conversationId, userId, "huddle_started", `${name} started a huddle`);
}

// Check "nobody is in" and take the start record in one step, so a person joining in between keeps the huddle alive.
const TAKE_START = "if redis.call('HLEN', KEYS[1]) == 0 then local s = redis.call('GET', KEYS[2]); redis.call('DEL', KEYS[2]); return s end return false";

/** The last person out: tells the conversation how long it ran. Only the caller that takes the start record posts. */
export async function ended(app: FastifyInstance, conversationId: number) {
  const start = (await app.redis.eval(TAKE_START, 2, key(conversationId), started(conversationId))) as string | null;
  if (!start) return;
  const [at, userId] = start.split(":").map(Number);
  await postLine(app, conversationId, userId, "huddle_ended", `Huddle ended · lasted ${lasted(Date.now() - at)}`);
}

const announce = (app: FastifyInstance, conversationId: number, userIds: number[]) =>
  publish(app, conversationId, { type: "huddle.updated", conversationId, userIds });

/** Takes someone out of a conversation's huddle: they left the conversation, so they lose the call too. */
export async function removeFromHuddle(app: FastifyInstance, conversationId: number, userId: number) {
  if (await app.redis.hdel(key(conversationId), String(userId))) await announce(app, conversationId, (await people(app, conversationId)).ids);
  const lk = app.config.livekit;
  if (!lk) return;
  const rooms = new RoomServiceClient(lk.url.replace(/^ws/, "http"), lk.apiKey, lk.apiSecret);
  await rooms.removeParticipant(`conv-${conversationId}`, String(userId)).catch(() => {}); // not connected: nothing to cut
}

/** Takes someone out of every huddle, connected or not (they were deactivated). */
export async function removeFromAllHuddles(app: FastifyInstance, userId: number) {
  for (const id of await app.redis.smembers(ACTIVE)) await removeFromHuddle(app, Number(id), userId);
}

/** Drops people whose heartbeats stopped and tells the conversation. */
export async function sweepHuddles(app: FastifyInstance) {
  for (const id of (await app.redis.smembers(ACTIVE)).map(Number)) {
    const { ids, expired } = await people(app, id);
    if (expired) await announce(app, id, ids);
  }
}

export async function huddleRoutes(app: FastifyInstance) {
  const { db, redis, config } = app;
  const ttl = config.huddleTtlMs ?? 30_000;
  const max = config.huddleMax ?? 50;
  const pre = { preHandler: [requireUser, requireMember], schema: { params: idParams } };
  const OFF = { error: "Huddles are not set up" };
  const conversation = async (id: number) =>
    (await db.query<{ kind: string; archived: boolean; memberIds: number[] }>(
      `SELECT kind, archived_at IS NOT NULL AS archived,
         (SELECT array_agg(user_id::int) FROM members WHERE conversation_id = c.id) AS "memberIds"
       FROM conversations c WHERE id = $1`,
      [id],
    )).rows[0];

  if (config.livekit) {
    const every = config.huddleSweepMs ?? 5_000;
    const timer = setInterval(async () => {
      try {
        if (await redis.set("huddle-sweep-lock", "1", "PX", Math.max(every - 100, 100), "NX")) await sweepHuddles(app);
      } catch (err) {
        app.log.error(err);
      }
    }, every);
    timer.unref();
    app.addHook("onClose", async () => clearInterval(timer));
  }

  app.post<{ Params: { id: number } }>("/conversations/:id/huddle/join", pre, async (req, reply) => {
    if (!config.livekit) return reply.code(503).send(OFF);
    const id = req.params.id;
    const c = await conversation(id);
    if (c.archived) return reply.code(403).send({ error: "This channel is archived" });
    const me = req.user.id;
    const before = (await people(app, id)).ids;
    const already = before.includes(me);
    if (!already && before.length >= max) return reply.code(409).send({ error: "This huddle is full" });
    await redis.hset(key(id), String(me), Date.now() + ttl);
    await redis.sadd(ACTIVE, String(id));
    if (!already) await announce(app, id, (await people(app, id)).ids); // read again: someone may have joined meanwhile
    if (!already) await began(app, id, me);
    if (!before.length && c.kind === "dm") {
      await publish(app, null, { type: "huddle.ring", to: c.memberIds.filter((u) => u !== me), conversationId: id, fromUserId: me });
    }
    const token = new AccessToken(config.livekit.apiKey, config.livekit.apiSecret, { identity: String(me), name: req.user.displayName, ttl: "10m" });
    token.addGrant({ room: `conv-${id}`, roomJoin: true, canPublish: true, canSubscribe: true });
    return { url: config.livekit.url, token: await token.toJwt() };
  });

  app.post<{ Params: { id: number } }>("/conversations/:id/huddle/heartbeat", pre, async (req, reply) => {
    if (!config.livekit) return reply.code(503).send(OFF);
    const id = req.params.id;
    const isNew = (await redis.hset(key(id), String(req.user.id), Date.now() + ttl)) === 1;
    await redis.sadd(ACTIVE, String(id));
    if (isNew) {
      await announce(app, id, (await people(app, id)).ids); // dropped out meanwhile: back in
      await began(app, id, req.user.id);
    }
    return reply.code(204).send();
  });

  app.post<{ Params: { id: number } }>("/conversations/:id/huddle/leave", pre, async (req, reply) => {
    const id = req.params.id;
    if (await redis.hdel(key(id), String(req.user.id))) await announce(app, id, (await people(app, id)).ids);
    return reply.code(204).send();
  });

  app.post<{ Params: { id: number } }>("/conversations/:id/huddle/decline", pre, async (req, reply) => {
    if ((await conversation(req.params.id)).kind !== "dm") return reply.code(400).send({ error: "Only calls in direct messages ring" });
    await publish(app, req.params.id, { type: "huddle.declined", conversationId: req.params.id, userId: req.user.id });
    return reply.code(204).send();
  });

  app.get("/huddles", { preHandler: requireUser }, async (req) => {
    const active = (await redis.smembers(ACTIVE)).map(Number);
    if (!active.length) return [];
    const { rows } = await db.query<{ id: number }>(
      "SELECT conversation_id::int AS id FROM members WHERE user_id = $1 AND conversation_id = ANY($2::bigint[]) ORDER BY conversation_id",
      [req.user.id, active],
    );
    const out = [];
    for (const { id } of rows) {
      const { ids } = await people(app, id);
      if (ids.length) out.push({ conversationId: id, userIds: ids });
    }
    return out;
  });
}
