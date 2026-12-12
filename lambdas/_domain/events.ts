/**
 * Payment events for the rest of the platform. Every status a deposit or a
 * withdrawal reaches is published to the hooks topic (`_common/sns.ts`) as
 *
 *   { "event": "API-HG:<DEPOSIT|WITHDRAWAL>:<STATUS>", "payload": { ... } }
 *
 * `payment_event` is the outbox: the lifecycle (`payments.ts`) writes its
 * audit row as it always did, and the row is published afterwards, once the
 * work that wrote it is done. A row stays unpublished until SNS has accepted
 * it, so a failed publish is retried: by the next request touching the same
 * payment, or by the sweep that runs every minute with the withdrawal queue.
 *
 * Delivery is therefore at least once, in order per payment. `payload.id` is
 * the same on every delivery of one event; subscribers de-duplicate on it.
 *
 * Only statuses travel. The audit steps in between (`paid`, `approved`,
 * `wallet_blocked`, `submitted`, ...) are internal and are marked handled
 * without being sent. The payload carries no bank destination, payer data,
 * provider reference, note, IP or operator identity.
 */

import { db } from '../_common/db';
import { log } from '../_common/logger';
import { eventsEnabled, publish, type Publish } from '../_common/sns';
import type { PaymentKind, PaymentStatus } from './types';

/** Audit event type -> the status the payment reached with it. Types not listed are internal. */
export const PUBLISHED: Readonly<Record<string, PaymentStatus>> = {
  checkout_opened: 'pending',
  under_review: 'under_review',
  held: 'awaiting_approval',
  queued: 'queued',
  submitting: 'processing',
  completed: 'completed',
  rejected: 'rejected',
  expired: 'expired',
  cancelled: 'cancelled',
  failed: 'failed',
};

/** An unpublished `payment_event` row with the payment it belongs to. */
export interface OutboxRow {
  id: string;
  at: string;
  type: string;
  payment_id: string;
  kind: PaymentKind;
  tenant: string;
  party_id: string;
  account_id: string;
  currency: string;
  amount: string;
}

export interface PaymentEventPayload {
  /** Id of this event: stable across redeliveries, increasing per payment. */
  id: string;
  at: string;
  paymentId: string;
  kind: PaymentKind;
  status: PaymentStatus;
  tenant: string;
  partyId: string;
  accountId: string;
  amount: number;
  currency: string;
}

/** The message for a row, or null when the row is an internal step. */
export function toMessage(row: OutboxRow): { event: string; payload: PaymentEventPayload } | null {
  const status = PUBLISHED[row.type];
  if (!status) return null;
  return {
    event: `API-HG:${row.kind.toUpperCase()}:${status.toUpperCase()}`,
    payload: {
      id: String(row.id), at: row.at, paymentId: row.payment_id, kind: row.kind, status,
      tenant: row.tenant, partyId: row.party_id, accountId: row.account_id, amount: Number(row.amount), currency: row.currency,
    },
  };
}

export interface DeliverResult { published: number; internal: number; failed: boolean }

/**
 * Send `rows` (oldest first) and report the ids that are done. Stops at the
 * first row SNS does not accept: everything after it waits too, so a payment's
 * events never overtake one another.
 */
export async function deliver(rows: readonly OutboxRow[], send: Publish, mark: (ids: string[]) => Promise<void>): Promise<DeliverResult> {
  const done: string[] = [];
  const result: DeliverResult = { published: 0, internal: 0, failed: false };
  for (const row of rows) {
    const message = toMessage(row);
    if (!message) { done.push(row.id); result.internal++; continue; }
    if (!(await send(message.event, message.payload))) { result.failed = true; break; }
    done.push(row.id);
    result.published++;
  }
  if (done.length > 0) await mark(done);
  return result;
}

const OUTBOX_SELECT = `SELECT e.id::text AS id, e.at, e.type, e.payment_id, p.kind, p.tenant, p.party_id, p.account_id, p.currency, p.amount::text AS amount
  FROM payment_event e JOIN payment p ON p.id = e.payment_id
 WHERE e.published_at IS NULL`;

async function markPublished(ids: string[]): Promise<void> {
  await db.execute('UPDATE payment_event SET published_at = now() WHERE id = ANY($1::bigint[]) AND published_at IS NULL', [ids]);
}

/** Payments that got an event since the last flush of this process. */
const touched = new Set<string>();

/** Called by the lifecycle for every `payment_event` row it writes. */
export function noteEvent(paymentId: string): void {
  touched.add(paymentId);
}

/**
 * Publish what this request wrote. Called once the handler's work is over
 * (success or failure), never inside it; never throws, because the payment
 * already happened and the sweep will send whatever stays behind.
 */
export async function flushEvents(): Promise<void> {
  if (touched.size === 0) return;
  const ids = [...touched];
  touched.clear();
  if (!eventsEnabled()) return; // the sweep closes these rows
  try {
    // Everything unpublished of these payments, not only this request's rows:
    // an earlier event that failed goes out first.
    const rows = await db.query<OutboxRow>(`${OUTBOX_SELECT} AND e.payment_id = ANY($1::uuid[]) ORDER BY e.id LIMIT 200`, [ids]);
    const r = await deliver(rows, publish, markPublished);
    if (r.failed) log.warn('events left for the sweep', { payments: ids.length });
  } catch (err) {
    log.error('event flush failed', { err: String(err) });
  }
}

/** Rows younger than this belong to a request that is still about to flush them. */
const SWEEP_MIN_AGE_SECONDS = 30;

/**
 * The safety net, every minute (`queue-run`, or the HTTP runtime's timer):
 * publish what no request managed to. With publishing switched off the rows
 * are closed instead, so turning it on later starts from that moment and does
 * not replay the past. Never throws.
 */
export async function sweepEvents(limit = 500): Promise<DeliverResult | null> {
  try {
    if (!eventsEnabled()) {
      await db.execute('UPDATE payment_event SET published_at = now() WHERE published_at IS NULL');
      return null;
    }
    const rows = await db.query<OutboxRow>(
      `${OUTBOX_SELECT} AND e.at < now() - ($1::text || ' seconds')::interval ORDER BY e.id LIMIT $2`,
      [String(SWEEP_MIN_AGE_SECONDS), limit],
    );
    if (rows.length === 0) return { published: 0, internal: 0, failed: false };
    const r = await deliver(rows, publish, markPublished);
    log.info('event sweep', { ...r });
    return r;
  } catch (err) {
    log.error('event sweep failed', { err: String(err) });
    return null;
  }
}
