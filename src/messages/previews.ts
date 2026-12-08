import type { FastifyInstance } from "fastify";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import dns from "node:dns";
import { createHash, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { publish } from "../live/publish.js";
import { requireUser } from "../auth/guard.js";
import { storage, storedHeaders } from "../files/storage.js";
import { findMessage, type Message } from "./query.js";

// Link previews are fetched by this server only, so people's browsers never contact other sites.
// The fetch must not become a way into our own network: every address it connects to, after every
// redirect, must be public. The check sits in the DNS lookup the connection itself uses, so a name
// cannot resolve to a public address for the check and a private one for the connection.
const MAX_BYTES = 1024 * 1024;
const TIMEOUT_MS = 5_000;
const MAX_REDIRECTS = 3;
const FRESH = "7 days";
const IMAGES: Record<string, string> = { "image/png": "png", "image/jpeg": "jpeg", "image/gif": "gif", "image/webp": "webp" };

// No ::ffff:0:0/96 rule: Node applies it to every IPv4 address. Mapped addresses are handled in isPublicAddress.
const blocked = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blocked.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [
  ["::", 128], ["::1", 128], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["100::", 64], ["2001::", 23],
  ["2001:db8::", 32], ["2002::", 16], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8],
] as const) blocked.addSubnet(net, bits, "ipv6");

/** True only for an address on the public internet. IPv4-mapped IPv6 is judged by its IPv4 part. */
export function isPublicAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) return !blocked.check(ip, "ipv4");
  if (v !== 6) return false;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped) return isPublicAddress(mapped[1]);
  if (/^::ffff:/i.test(ip)) return false; // the hex form of an IPv4-mapped address: refused rather than decoded
  return !blocked.check(ip, "ipv6");
}

/** A DNS lookup that refuses a name if any of its addresses is not public. */
const publicLookup: LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, "", 4);
    const list = addresses as dns.LookupAddress[];
    if (!list.length || list.some((a) => !isPublicAddress(a.address))) {
      return callback(Object.assign(new Error("Address not allowed"), { code: "EPREVIEWBLOCKED" }), "", 4);
    }
    if ((options as { all?: boolean }).all) return (callback as unknown as (e: null, a: dns.LookupAddress[]) => void)(null, list);
    callback(null, list[0].address, list[0].family);
  });
};

type Fetched = { body: Buffer; type: string; url: URL; over: boolean };

/** GET with the guards above; follows at most 3 redirects. Null when refused, failed or not the wanted type. */
export async function safeFetch(raw: string, want: (type: string) => boolean, allowPrivate = false): Promise<Fetched | null> {
  const signal = AbortSignal.timeout(TIMEOUT_MS); // one deadline for the whole fetch, redirects and body included
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
    if (!allowPrivate) {
      if (url.port && url.port !== "80" && url.port !== "443") return null;
      const host = url.hostname.replace(/^\[|\]$/g, "");
      if (isIP(host) && !isPublicAddress(host)) return null; // a literal address skips the DNS lookup
    }
    let res: http.IncomingMessage;
    try {
      res = await new Promise<http.IncomingMessage>((resolve, reject) => {
        const mod = url.protocol === "https:" ? https : http;
        const req = mod.get(url, {
          signal, agent: false, lookup: allowPrivate ? undefined : publicLookup,
          headers: { "user-agent": "TechomatoConnect-LinkPreview/1.0", accept: "text/html, image/*;q=0.8", "accept-encoding": "identity" },
        }, resolve);
        req.on("error", reject);
      });
    } catch {
      return null;
    }
    const status = res.statusCode ?? 0;
    if (status >= 300 && status < 400 && res.headers.location) {
      res.resume();
      try {
        url = new URL(res.headers.location, url);
      } catch {
        return null;
      }
      continue;
    }
    const type = (res.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
    if (status !== 200 || !want(type)) {
      res.destroy();
      return null;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    try {
      for await (const chunk of res as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > MAX_BYTES) {
          over = true;
          break; // leaving the loop destroys the response
        }
        chunks.push(chunk);
      }
    } catch {
      return null;
    }
    return { body: Buffer.concat(chunks), type, url, over };
  }
  return null;
}

/** The first web link in a message, outside code; null if none. */
export function firstUrl(body: string): string | null {
  const text = body.replace(/```[\s\S]*?(```|$)/g, " ").replace(/`[^`\n]*`/g, " ");
  const m = /https?:\/\/[^\s<>"'`]+/i.exec(text);
  if (!m) return null;
  // A sentence's trailing punctuation is not part of the link; a ")" stays when it closes a "(" in the link.
  let raw = m[0];
  const count = (c: string) => raw.split(c).length - 1;
  while (/[.,;:!?)\]}'"*_~]$/.test(raw) && !(raw.endsWith(")") && count("(") >= count(")"))) raw = raw.slice(0, -1);
  if (raw.length > 2000) return null;
  try {
    return new URL(raw).href;
  } catch {
    return null;
  }
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const decode = (s: string) =>
  s.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,6});/gi, (all, e: string) => {
    if (e[0] !== "#") return ENTITIES[e.toLowerCase()] ?? all;
    const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return code > 0 && code < 0x110000 ? String.fromCodePoint(code) : all;
  }).replace(/\s+/g, " ").trim();

export type Meta = { title: string | null; description: string | null; site: string; image: string | null };

/** Title, description, site name and picture from a page's Open Graph tags, falling back to <title>. */
export function parseMeta(html: string, base: URL): Meta {
  const head = html.slice(0, 300_000);
  const tags = head.match(/<meta\b[^>]*>/gi) ?? [];
  const meta = (...names: string[]) => {
    for (const name of names)
      for (const tag of tags) {
        const key = /\b(?:property|name)\s*=\s*["']?([^"'\s>]+)/i.exec(tag)?.[1]?.toLowerCase();
        if (key !== name) continue;
        const c = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
        const v = decode(c?.[1] ?? c?.[2] ?? c?.[3] ?? "");
        if (v) return v;
      }
    return null;
  };
  const titleTag = /<title[^>]*>([\s\S]{0,1000}?)<\/title>/i.exec(head)?.[1];
  const cut = (s: string | null, n: number) => (s && s.length > n ? s.slice(0, n - 1) + "…" : s);
  let image = meta("og:image", "og:image:url", "og:image:secure_url", "twitter:image");
  try {
    image = image ? new URL(image, base).href : null;
    if (image && !/^https?:/.test(image)) image = null;
  } catch {
    image = null;
  }
  return {
    title: cut(meta("og:title", "twitter:title") ?? (titleTag ? decode(titleTag) || null : null), 200),
    description: cut(meta("og:description", "twitter:description", "description"), 300),
    site: cut(meta("og:site_name"), 80) ?? base.hostname.replace(/^www\./, ""),
    image,
  };
}

/** Fetches and caches the preview of a message's link, then shows it to the conversation. */
export async function schedulePreview(app: FastifyInstance, message: Message): Promise<void> {
  const url = firstUrl(message.body);
  if (!url || message.preview) return;
  try {
    const hit = await app.db.query("SELECT 1 FROM link_previews WHERE url = $1 AND fetched_at > now() - $2::interval", [url, FRESH]);
    if (hit.rowCount) return; // fresh: a failure stays failed, a hidden preview stays hidden
    // shortcut: when another instance is already fetching this link, this message shows its preview on the next reload.
    const lock = `preview-lock:${createHash("sha256").update(url).digest("hex")}`;
    if (!(await app.redis.set(lock, "1", "EX", 30, "NX"))) return;
    const allowPrivate = !!app.config.previewAllowPrivate;
    const page = await safeFetch(url, (t) => t === "text/html" || t === "application/xhtml+xml", allowPrivate);
    const meta = page ? parseMeta(page.body.toString("utf8"), page.url) : null;
    let imageKey: string | null = null;
    if (meta?.image && app.config.s3) {
      const img = await safeFetch(meta.image, (t) => t in IMAGES, allowPrivate);
      if (img && !img.over && img.body.length) {
        imageKey = `previews/${randomUUID()}.${IMAGES[img.type]}`;
        await storage(app).put(imageKey, Readable.from(img.body), img.type);
      }
    }
    const failed = !meta || (!meta.title && !meta.description);
    // shortcut: a refetch after 7 days leaves the old preview picture in storage; fine at a few links a day.
    await app.db.query(
      `INSERT INTO link_previews (url, title, description, site, image_key, failed) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (url) DO UPDATE SET title = $2, description = $3, site = $4, image_key = $5, failed = $6, fetched_at = now()`,
      [url, meta?.title ?? null, meta?.description ?? null, meta?.site ?? null, imageKey, failed],
    );
    if (failed) return;
    const fresh = await findMessage(app.db, message.id);
    if (fresh && !fresh.deletedAt && fresh.preview) await publish(app, fresh.conversationId, { type: "message.updated", message: fresh });
  } catch (err) {
    app.log.error({ err }, "link preview failed");
  }
}

export async function previewRoutes(app: FastifyInstance) {
  // The preview's picture, through our server; any signed-in person may see it, as anyone could open the link.
  app.get<{ Params: { id: number } }>(
    "/previews/:id/image",
    { preHandler: requireUser, schema: { params: { type: "object", required: ["id"], properties: { id: { type: "integer", minimum: 1 } } } } },
    async (req, reply) => {
      const key = (await app.db.query<{ key: string | null }>("SELECT image_key AS key FROM link_previews WHERE id = $1", [req.params.id])).rows[0]?.key;
      if (!key || !app.config.s3) return reply.code(404).send({ error: "Not found" });
      const obj = await storage(app).get(key).catch(() => null);
      if (!obj) return reply.code(404).send({ error: "Not found" });
      return storedHeaders(reply, `image/${key.split(".").pop()}`, "private, max-age=86400").send(obj.body);
    },
  );
}
