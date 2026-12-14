import type { FastifyReply, FastifyRequest } from "fastify";
import { userForToken, type User } from "./sessions.js";

declare module "fastify" {
  interface FastifyRequest {
    user: User & { isAdmin: boolean };
  }
}

export const COOKIE = "connect_session";

export function cookieOptions(cookieDomain: string) {
  return {
    httpOnly: true,
    secure: true,
    sameSite: "lax" as const,
    path: "/",
    maxAge: 30 * 24 * 60 * 60,
    ...(cookieDomain ? { domain: cookieDomain } : {}),
  };
}

/** Native apps send `X-Client: app`: browsers cannot add that header across origins, so the web-origin check does not apply. */
export const isApp = (req: FastifyRequest) => req.headers["x-client"] === "app";

/** The session token: an app sends it as `Authorization: Bearer`, the web app as the cookie. */
export function sessionToken(req: FastifyRequest): string | undefined {
  const bearer = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "")?.[1];
  return bearer ?? req.cookies[COOKIE];
}

/** preHandler: sets req.user from the session token, or answers 401. */
export async function requireUser(req: FastifyRequest, reply: FastifyReply) {
  const token = sessionToken(req);
  const user = token ? await userForToken(req.server.db, token) : null;
  if (!user) return reply.code(401).send({ error: "Not signed in" });
  req.user = { ...user, isAdmin: req.server.config.adminEmails.has(user.email) };
  // Keep the browser cookie as long-lived as the (renewed) session.
  if (!isApp(req)) reply.setCookie(COOKIE, token!, cookieOptions(req.server.config.cookieDomain));
}
