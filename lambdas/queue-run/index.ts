/**
 * `<env>-hg-queue-run` — pays every tenant's withdrawal queue from its provider
 * account balance (`_domain/queue.ts`), then publishes the payment events the
 * run produced and any an earlier request left unpublished
 * (`_domain/events.ts`). Not an HTTP route: EventBridge invokes it every
 * minute; the HTTP runtime runs the same two steps on a timer.
 */
import { runQueue, type QueueRunResult } from '../_domain/queue';
import { flushEvents, sweepEvents } from '../_domain/events';

export async function handler(): Promise<{ ok: true; data: QueueRunResult[] }> {
  let data: QueueRunResult[];
  try {
    data = await runQueue();
  } finally {
    await flushEvents();
    await sweepEvents();
  }
  return { ok: true, data };
}
