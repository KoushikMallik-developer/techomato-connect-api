import type { FastifyInstance } from "fastify";

export type LiveEvent = { type: string; [key: string]: unknown };

declare module "fastify" {
  interface FastifyInstance {
    publishedEvents: { conversationId: number | null; event: LiveEvent }[];
  }
}

export const CHANNEL = "connect:events";

/** Fans the event out over Redis to every instance, this one included (see bus.ts); null = everyone. */
export async function publish(app: FastifyInstance, conversationId: number | null, event: LiveEvent): Promise<void> {
  // A record for tests only: in a long-running server it would grow without bound.
  if (process.env.VITEST) app.publishedEvents.push({ conversationId, event });
  await app.redis.publish(CHANNEL, JSON.stringify({ conversationId, event }));
}
