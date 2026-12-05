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
  trustProxy: boolean;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const required = ["DATABASE_URL", "REDIS_URL", "WEB_ORIGIN", "MAIL_IMAP_HOST"];
  const missing = required.filter((k) => !env[k]);
  if (missing.length) throw new Error(`Missing environment variables: ${missing.join(", ")}`);
  return {
    port: Number(env.PORT ?? 3000),
    databaseUrl: env.DATABASE_URL!,
    redisUrl: env.REDIS_URL!,
    webOrigin: env.WEB_ORIGIN!,
    cookieDomain: env.COOKIE_DOMAIN ?? "",
    imap: { host: env.MAIL_IMAP_HOST!, port: Number(env.MAIL_IMAP_PORT ?? 993) },
    allowedDomain: env.ALLOWED_DOMAIN ?? "techomato.com",
    adminEmails: new Set(
      (env.ADMIN_EMAILS ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
    ),
    trustProxy: (env.TRUST_PROXY ?? "true") !== "false",
  };
}
