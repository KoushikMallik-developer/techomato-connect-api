import type tls from "node:tls";

export type Config = {
  port: number;
  databaseUrl: string;
  redisUrl: string;
  webOrigin: string;
  cookieDomain: string;
  imap: { host: string; port: number; tls?: tls.ConnectionOptions };
  allowedDomain: string;
  adminEmails: Set<string>;
  /** Number of proxies in front of the API whose X-Forwarded-For entries are trusted; 0 trusts none. */
  trustProxy: number;
  /** WebSocket ping (and session re-check) interval; tests shorten it. Default 25 s. */
  pingMs?: number;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const required = ["DATABASE_URL", "REDIS_URL", "WEB_ORIGIN", "MAIL_IMAP_HOST"];
  const missing = required.filter((k) => !env[k]);
  if (missing.length) throw new Error(`Missing environment variables: ${missing.join(", ")}`);
  const proxy = env.TRUST_PROXY ?? "1";
  if (proxy !== "false" && !/^\d+$/.test(proxy)) throw new Error("TRUST_PROXY must be a number of proxies (or false)");
  const trustProxy = proxy === "false" ? 0 : Number(proxy);
  return {
    port: Number(env.PORT ?? 3000),
    databaseUrl: env.DATABASE_URL!,
    redisUrl: env.REDIS_URL!,
    webOrigin: env.WEB_ORIGIN!,
    cookieDomain: env.COOKIE_DOMAIN ?? "",
    imap: { host: env.MAIL_IMAP_HOST!, port: Number(env.MAIL_IMAP_PORT ?? 993) },
    allowedDomain: (env.ALLOWED_DOMAIN ?? "techomato.com").toLowerCase(),
    adminEmails: new Set(
      (env.ADMIN_EMAILS ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
    ),
    trustProxy,
  };
}
