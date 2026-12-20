import { createHash, randomBytes } from "node:crypto";
import type pg from "pg";

export type User = {
  id: number;
  email: string;
  displayName: string;
  title: string | null;
  statusText: string | null;
  statusEmoji: string | null;
  statusExpiresAt: string | null;
  avatar: string | null; // the photo's version, for its URL; null = initials
  awayManual: boolean;
  pausedUntil: string | null;
  deactivatedAt: string | null;
};

// id::int: bigint ids stay far below 2^31 here and must be JSON numbers for the web app.
export const userColumns = `u.id::int AS id, u.email, u.display_name AS "displayName", u.title,
  -- a status past its "clear after" time is simply not shown, so no job has to clear it
  CASE WHEN u.status_expires_at IS NULL OR u.status_expires_at > now() THEN u.status_text END AS "statusText",
  CASE WHEN u.status_expires_at IS NULL OR u.status_expires_at > now() THEN u.status_emoji END AS "statusEmoji",
  CASE WHEN u.status_expires_at > now() THEN u.status_expires_at END AS "statusExpiresAt",
  substring(u.avatar_key from '[^/]+$') AS avatar, u.away_manual AS "awayManual",
  CASE WHEN u.paused_until > now() THEN u.paused_until END AS "pausedUntil", u.deactivated_at AS "deactivatedAt", u.last_seen_at AS "lastSeenAt"`;

export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

export async function createSession(db: pg.Pool, userId: number, userAgent: string | undefined): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  await db.query(
    "INSERT INTO sessions (user_id, token_hash, expires_at, user_agent) VALUES ($1, $2, now() + interval '30 days', $3)",
    [userId, hashToken(token), userAgent?.slice(0, 512) ?? null],
  );
  return token;
}

/** The session's user, or null if the session is unknown, expired or its user deactivated. Renews the session at most once per hour. */
export async function userForToken(db: pg.Pool, token: string): Promise<User | null> {
  const hash = hashToken(token);
  await db.query(
    "UPDATE sessions SET last_used_at = now(), expires_at = now() + interval '30 days' WHERE token_hash = $1 AND expires_at > now() AND last_used_at < now() - interval '1 hour'",
    [hash],
  );
  const { rows } = await db.query(
    `SELECT ${userColumns} FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1 AND s.expires_at > now() AND u.deactivated_at IS NULL`,
    [hash],
  );
  return rows[0] ?? null;
}
