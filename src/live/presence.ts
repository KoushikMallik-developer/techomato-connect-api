import type { FastifyInstance } from "fastify";
import { publish } from "./publish.js";

export type Status = "online" | "away" | "offline";

export const AWAY_MS = 10 * 60_000;
const TTL = 30_000;
const lastActive = (id: number) => `presence:${id}`; // last-active ms
const status = (id: number) => `presence-status:${id}`; // last published status, so instances announce a change once
const conns = (id: number) => `presence-conns:${id}`; // instance ids holding a socket of the user, scored by expiry

const manual = (id: number) => `away-manual:${id}`; // set while the person marked themselves away
// shortcut: the flag lives in Redis (the users column is what /me shows); a Redis wipe ends manual away until set again.

async function setStatus(app: FastifyInstance, userId: number, next: Status) {
  if (next === "online" && (await app.redis.exists(manual(userId)))) next = "away";
  const prev =
    next === "offline"
      ? await app.redis.getdel(status(userId))
      : await app.redis.set(status(userId), next, "PX", 2 * TTL, "GET");
  if ((prev ?? "offline") !== next) await publish(app, null, { type: "presence", userId, status: next });
}

/** The user did something (opened a socket or sent `active`). */
export async function markActive(app: FastifyInstance, userId: number, instance: string) {
  await app.redis.zadd(conns(userId), Date.now() + TTL, instance);
  await app.redis.set(lastActive(userId), Date.now(), "PX", TTL);
  await setStatus(app, userId, "online");
}

/** Ping tick for a user with sockets here: refresh the keys and announce online <-> away. */
export async function refresh(app: FastifyInstance, userId: number, instance: string, activeAt: number) {
  await app.redis.zadd(conns(userId), Date.now() + TTL, instance);
  await app.redis.pexpire(conns(userId), TTL);
  const at = Math.max(Number(await app.redis.get(lastActive(userId))) || 0, activeAt);
  await app.redis.set(lastActive(userId), at, "PX", TTL);
  await setStatus(app, userId, Date.now() - at > AWAY_MS ? "away" : "online");
}

/** The user's last socket on this instance closed: offline unless another instance still holds one. */
export async function leave(app: FastifyInstance, userId: number, instance: string) {
  await app.redis.zrem(conns(userId), instance);
  await app.redis.zremrangebyscore(conns(userId), "-inf", Date.now());
  if ((await app.redis.zcard(conns(userId))) > 0) return;
  await app.redis.del(lastActive(userId));
  await setStatus(app, userId, "offline");
}

/** "Set yourself as away": reported as away while connected, until switched back. */
export async function setManualAway(app: FastifyInstance, userId: number, on: boolean) {
  if (on) await app.redis.set(manual(userId), "1");
  else await app.redis.del(manual(userId));
  // Only someone connected has a status to change; the next tick corrects an idle "away".
  if (await app.redis.exists(status(userId))) await setStatus(app, userId, on ? "away" : "online");
}

/** Everyone currently online or away, for a newly connected socket. */
export async function snapshot(app: FastifyInstance): Promise<{ userId: number; status: Status }[]> {
  // shortcut: KEYS walks the whole keyspace; fine for one company's Redis, switch to SCAN if it grows large.
  const keys = await app.redis.keys("presence-status:*");
  if (!keys.length) return [];
  const values = await app.redis.mget(keys);
  return keys.flatMap((k, i) => (values[i] ? [{ userId: Number(k.split(":")[1]), status: values[i] as Status }] : []));
}
