import type { Redis } from "ioredis";

const WINDOW_S = 15 * 60;
const MAX_PER_ADDRESS = 10;
const MAX_PER_IP = 50;
const addrKey = (email: string) => `signin-fail:addr:${email}`;
const ipKey = (ip: string) => `signin-fail:ip:${ipBucket(ip)}`;

/**
 * IPv4 (also IPv4-mapped IPv6) as is; other IPv6 by its /64, since one client usually holds a whole /64.
 * Only the first 4 hextets matter: they are the part before "::", padded with zeros.
 */
export function ipBucket(ip: string): string {
  const v4 = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (v4) return v4[1];
  if (!ip.includes(":")) return ip;
  const head = ip.split("::")[0].split(":").filter(Boolean);
  return [...head, "0", "0", "0", "0"].slice(0, 4).map((h) => parseInt(h, 16).toString(16)).join(":") + "::/64";
}

/**
 * Counts the attempt as a failure before the mail server is asked (one atomic INCR per key), so
 * parallel attempts cannot all slip under the limit. Returns false when over a limit.
 */
export async function reserveAttempt(redis: Redis, email: string, ip: string): Promise<boolean> {
  // The window starts at the first failure (EXPIRE NX), so it is not extended by further tries.
  const res = await redis
    .multi()
    .incr(addrKey(email))
    .expire(addrKey(email), WINDOW_S, "NX")
    .incr(ipKey(ip))
    .expire(ipKey(ip), WINDOW_S, "NX")
    .exec();
  if (!res || res.some(([err]) => err)) throw new Error("sign-in limit update failed");
  return (res[0][1] as number) <= MAX_PER_ADDRESS && (res[2][1] as number) <= MAX_PER_IP;
}

/** The mail server could not answer: the attempt does not count. */
export async function releaseAttempt(redis: Redis, email: string, ip: string): Promise<void> {
  await redis.multi().decr(addrKey(email)).decr(ipKey(ip)).exec();
}

/** Success: clear the address's failures and do not count this attempt against the IP. */
export async function attemptSucceeded(redis: Redis, email: string, ip: string): Promise<void> {
  await redis.multi().del(addrKey(email)).decr(ipKey(ip)).exec();
}
