import type { Redis } from "ioredis";

const WINDOW_S = 15 * 60;
const MAX_PER_ADDRESS = 10;
const MAX_PER_IP = 50;
const addrKey = (email: string) => `signin-fail:addr:${email}`;
const ipKey = (ip: string) => `signin-fail:ip:${ip}`;

export async function tooManyFailures(redis: Redis, email: string, ip: string): Promise<boolean> {
  const [addr, byIp] = await redis.mget(addrKey(email), ipKey(ip));
  return Number(addr) >= MAX_PER_ADDRESS || Number(byIp) >= MAX_PER_IP;
}

export async function recordFailure(redis: Redis, email: string, ip: string): Promise<void> {
  // The window starts at the first failure (EXPIRE NX), so it is not extended by further tries.
  await redis
    .multi()
    .incr(addrKey(email))
    .expire(addrKey(email), WINDOW_S, "NX")
    .incr(ipKey(ip))
    .expire(ipKey(ip), WINDOW_S, "NX")
    .exec();
}

export async function clearAddressFailures(redis: Redis, email: string): Promise<void> {
  await redis.del(addrKey(email));
}
