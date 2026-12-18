import { createSign } from "node:crypto";

/** A Firebase service account; apiBase and tokenUrl are only changed by tests. */
export type Fcm = { projectId: string; clientEmail: string; privateKey: string; apiBase?: string; tokenUrl?: string };

const b64 = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url");
const cache = new WeakMap<Fcm, { value: string; expires: number }>();

/** An OAuth token for Firebase, from the service account's signed request; kept until a minute before it expires. */
async function accessToken(f: Fcm): Promise<string> {
  const hit = cache.get(f);
  if (hit && hit.expires > Date.now()) return hit.value;
  const url = f.tokenUrl ?? "https://oauth2.googleapis.com/token";
  const iat = Math.floor(Date.now() / 1000);
  const unsigned = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ iss: f.clientEmail, scope: "https://www.googleapis.com/auth/firebase.messaging", aud: url, iat, exp: iat + 3600 })}`;
  const assertion = `${unsigned}.${createSign("RSA-SHA256").update(unsigned).sign(f.privateKey, "base64url")}`;
  const res = await fetch(url, {
    method: "POST",
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Firebase sign-in answered ${res.status}`);
  const { access_token, expires_in } = (await res.json()) as { access_token: string; expires_in: number };
  cache.set(f, { value: access_token, expires: Date.now() + (expires_in - 60) * 1000 });
  return access_token;
}

/** "gone": Firebase no longer knows the token (app removed), so it should be forgotten. */
export async function sendPush(f: Fcm, token: string, data: Record<string, string>): Promise<"ok" | "gone"> {
  const res = await fetch(`${f.apiBase ?? "https://fcm.googleapis.com"}/v1/projects/${f.projectId}/messages:send`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${await accessToken(f)}` },
    // Data only: the app fetches the text itself, so message text never passes through Google.
    // A ring is stale after two minutes; everything else waits for a phone that is off (Google keeps it four weeks).
    body: JSON.stringify({ message: { token, data, android: { priority: "HIGH", ...(data.type === "ring" ? { ttl: "120s" } : {}) } } }),
    signal: AbortSignal.timeout(10_000),
  });
  if (res.ok) return "ok";
  const body = await res.text();
  if (res.status === 404 || body.includes("UNREGISTERED")) return "gone";
  throw new Error(`Firebase answered ${res.status}`);
}
