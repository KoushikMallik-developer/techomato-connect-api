import type { FastifyInstance } from "fastify";

export type LiveEvent = { type: string; [key: string]: unknown };

declare module "fastify" {
  interface FastifyInstance {
    publishedEvents: { conversationId: number | null; event: LiveEvent }[];
  }
}

// shortcut: records events in memory only; Task 7 replaces the body with Redis fan-out.
export async function publish(app: FastifyInstance, conversationId: number | null, event: LiveEvent): Promise<void> {
  if (!app.hasDecorator("publishedEvents")) app.decorate("publishedEvents", []);
  app.publishedEvents.push({ conversationId, event });
}
