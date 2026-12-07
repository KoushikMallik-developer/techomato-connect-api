import { createHash, randomBytes } from "node:crypto";
import type pg from "pg";

export type User = {
  id: number;
  email: string;
  displayName: string;
  title: string | null;
  statusText: string | null;
  deactivatedAt: string | null;
};

// id::int: bigint ids stay far below 2^31 here and must be JSON numbers for the web app.
export const userColumns = `u.id::int AS id, u.email, u.display_name AS "displayName", u.title, u.status_text AS "statusText", u.deactivated_at AS "deactivatedAt"`;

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
