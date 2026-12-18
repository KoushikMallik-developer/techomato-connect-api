import type tls from "node:tls";
import type { Fcm } from "./push/fcm.js";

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
  /** S3-compatible file storage; without it, file sharing is off. */
  s3?: { endpoint: string; region: string; bucket: string; accessKeyId: string; secretAccessKey: string };
  /** Largest upload; tests lower it. Default 100 MB. */
  maxFileBytes?: number;
  /** LiveKit for huddles and calls; without it, huddles are off. */
  livekit?: { url: string; apiKey: string; apiSecret: string };
  /** Firebase push to phones; without it, the Android app is not notified while closed. */
  fcm?: Fcm;
  /** Huddle presence expiry, size cap and sweep interval; tests shorten them. Defaults 30 s, 50, 5 s. */
  huddleTtlMs?: number;
  huddleMax?: number;
  huddleSweepMs?: number;
  /** How often scheduled messages and reminders are checked; tests shorten it. Default 30 s. */
  laterMs?: number;
  /** Tests only, never read from the environment: lets link previews reach the local test server. */
  previewAllowPrivate?: boolean;
};

/** FCM_SERVICE_ACCOUNT_BASE64: the Firebase service-account key (its JSON file), base64-encoded. A wrong value stops the start, rather than silently sending nothing. */
function loadFcm(value: string | undefined): Fcm | undefined {
  if (!value) return undefined;
  let j: { project_id?: string; client_email?: string; private_key?: string } | null = null;
  try {
    j = JSON.parse(Buffer.from(value, "base64").toString("utf8"));
  } catch {
    // the parser's own message would quote part of the key into the log
  }
  if (!j?.project_id || !j.client_email || !j.private_key) throw new Error("FCM_SERVICE_ACCOUNT_BASE64 is not a base64-encoded Firebase service-account key");
  return { projectId: j.project_id, clientEmail: j.client_email, privateKey: j.private_key };
}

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
    s3: env.S3_ENDPOINT && env.S3_BUCKET && env.S3_ACCESS_KEY && env.S3_SECRET_KEY
      ? { endpoint: env.S3_ENDPOINT, region: env.S3_REGION || "garage", bucket: env.S3_BUCKET, accessKeyId: env.S3_ACCESS_KEY, secretAccessKey: env.S3_SECRET_KEY }
      : undefined,
    livekit: env.LIVEKIT_URL && env.LIVEKIT_API_KEY && env.LIVEKIT_API_SECRET
      ? { url: env.LIVEKIT_URL, apiKey: env.LIVEKIT_API_KEY, apiSecret: env.LIVEKIT_API_SECRET }
      : undefined,
    fcm: loadFcm(env.FCM_SERVICE_ACCOUNT_BASE64),
  };
}
