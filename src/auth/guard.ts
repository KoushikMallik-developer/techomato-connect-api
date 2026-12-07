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

/** preHandler: sets req.user from the session cookie, or answers 401. */
export async function requireUser(req: FastifyRequest, reply: FastifyReply) {
  const token = req.cookies[COOKIE];
  const user = token ? await userForToken(req.server.db, token) : null;
  if (!user) return reply.code(401).send({ error: "Not signed in" });
  req.user = { ...user, isAdmin: req.server.config.adminEmails.has(user.email) };
  // Keep the browser cookie as long-lived as the (renewed) session.
  reply.setCookie(COOKIE, token!, cookieOptions(req.server.config.cookieDomain));
}
