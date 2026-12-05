import type { FastifyInstance } from "fastify";
import { CHANNEL, type LiveEvent } from "./publish.js";

/**
 * Every instance, the publisher included, delivers what arrives on the Redis channel, so each event
 * is delivered once per instance. A subscribed connection can run no other command, hence its own.
 * Events are handled one at a time, in order, so a membership refresh lands before the next event.
 */
export async function subscribe(
  app: FastifyInstance,
  deliver: (conversationId: number | null, event: LiveEvent) => Promise<void>,
): Promise<void> {
  const sub = app.redis.duplicate();
  sub.on("error", (err) => app.log.error(err));
  let queue = Promise.resolve();
  sub.on("message", (_channel: string, raw: string) => {
    queue = queue
      .then(() => {
        const { conversationId, event } = JSON.parse(raw);
        return deliver(conversationId, event);
      })
      .catch((err) => app.log.error(err));
  });
  await sub.subscribe(CHANNEL);
  app.addHook("onClose", async () => {
    sub.disconnect();
  });
}
