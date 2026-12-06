import type { FastifyInstance } from "fastify";
import { CHANNEL, type LiveEvent } from "./publish.js";

/**
 * Every instance, the publisher included, delivers what arrives on the Redis channel, so each event
 * is delivered once per instance. A subscribed connection can run no other command, hence its own.
 * Events are handled one at a time, in order, so a membership refresh lands before the next event;
 * the returned enqueue runs other membership work in that same order. Events published while the
 * subscriber was reconnecting are lost, so every later 'ready' calls reconnected for clients to catch up.
 */
export async function subscribe(
  app: FastifyInstance,
  deliver: (conversationId: number | null, event: LiveEvent) => Promise<void>,
  reconnected: () => void,
): Promise<(job: () => unknown) => void> {
  const sub = app.redis.duplicate();
  sub.on("error", (err) => app.log.error(err));
  let readies = 0;
  sub.on("ready", () => readies++ && reconnected());
  let queue: Promise<unknown> = Promise.resolve();
  const enqueue = (job: () => unknown) => {
    queue = queue.then(job).catch((err) => app.log.error(err));
  };
  sub.on("message", (_channel: string, raw: string) =>
    enqueue(() => {
      const { conversationId, event } = JSON.parse(raw);
      return deliver(conversationId, event);
    }),
  );
  await sub.subscribe(CHANNEL);
  app.addHook("onClose", async () => {
    sub.disconnect();
  });
  return enqueue;
}
