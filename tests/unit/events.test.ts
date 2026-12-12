import { strict as assert } from 'node:assert';
import { afterEach, describe, it } from 'node:test';
import { PUBLISHED, deliver, flushEvents, toMessage, type OutboxRow } from '../../lambdas/_domain/events';
import { eventsEnabled, publish } from '../../lambdas/_common/sns';
import { ALL_STATUSES } from '../../lambdas/_domain/types';

const base: OutboxRow = {
  id: '41', at: '2026-12-12T10:00:00.000Z', type: 'completed', payment_id: '3f0c0a2e-0000-4000-8000-000000000001',
  kind: 'deposit', tenant: 'root1', party_id: 'p1', account_id: '42', currency: 'ARS', amount: '1500.50',
};
const row = (over: Partial<OutboxRow>): OutboxRow => ({ ...base, ...over });

describe('payment event message', () => {
  it('names the event by kind and status and carries the payment, nothing else', () => {
    assert.deepEqual(toMessage(base), {
      event: 'API-HG:DEPOSIT:COMPLETED',
      payload: {
        id: '41', at: '2026-12-12T10:00:00.000Z', paymentId: base.payment_id, kind: 'deposit', status: 'completed',
        tenant: 'root1', partyId: 'p1', accountId: '42', amount: 1500.5, currency: 'ARS',
      },
    });
  });
  it('maps the audit steps that mark a status', () => {
    assert.equal(toMessage(row({ type: 'checkout_opened' }))?.event, 'API-HG:DEPOSIT:PENDING');
    assert.equal(toMessage(row({ type: 'held' }))?.event, 'API-HG:DEPOSIT:AWAITING_APPROVAL');
    assert.equal(toMessage(row({ type: 'held', kind: 'withdrawal' }))?.event, 'API-HG:WITHDRAWAL:AWAITING_APPROVAL');
    assert.equal(toMessage(row({ type: 'queued', kind: 'withdrawal' }))?.event, 'API-HG:WITHDRAWAL:QUEUED');
    assert.equal(toMessage(row({ type: 'submitting', kind: 'withdrawal' }))?.event, 'API-HG:WITHDRAWAL:PROCESSING');
    assert.equal(toMessage(row({ type: 'failed', kind: 'withdrawal' }))?.payload.status, 'failed');
  });
  it('keeps internal steps to itself', () => {
    for (const type of ['created', 'paid', 'approved', 'wallet_blocked', 'wallet_created', 'submitted', 'reprioritized', 'provider_ref_attached', 'provider_funds_short', 'submit_unknown', 'submit_duplicate']) {
      assert.equal(toMessage(row({ type })), null, type);
    }
  });
  it('can announce every status a payment has', () => {
    assert.deepEqual([...new Set(Object.values(PUBLISHED))].sort(), [...ALL_STATUSES].sort());
  });
});

describe('deliver', () => {
  const rows = [row({ id: '1', type: 'created' }), row({ id: '2', type: 'checkout_opened' }), row({ id: '3', type: 'paid' }), row({ id: '4', type: 'completed' })];

  it('sends the statuses in order and marks every row handled', async () => {
    const sent: string[] = [];
    let marked: string[] = [];
    const r = await deliver(rows, async (event) => { sent.push(event); return true; }, async (ids) => { marked = ids; });
    assert.deepEqual(sent, ['API-HG:DEPOSIT:PENDING', 'API-HG:DEPOSIT:COMPLETED']);
    assert.deepEqual(marked, ['1', '2', '3', '4']);
    assert.deepEqual(r, { published: 2, internal: 2, failed: false });
  });
  it('stops at the first refusal and leaves that row and the later ones unpublished', async () => {
    const sent: string[] = [];
    let marked: string[] = [];
    const r = await deliver(rows, async (event) => { sent.push(event); return event !== 'API-HG:DEPOSIT:PENDING'; }, async (ids) => { marked = ids; });
    assert.deepEqual(sent, ['API-HG:DEPOSIT:PENDING']);
    assert.deepEqual(marked, ['1']);
    assert.deepEqual(r, { published: 0, internal: 1, failed: true });
  });
  it('sends them on the retry, the failed one first', async () => {
    const sent: Array<{ event: string; id: string }> = [];
    await deliver(rows.slice(1), async (event, payload) => { sent.push({ event, id: (payload as { id: string }).id }); return true; }, async () => undefined);
    assert.deepEqual(sent, [{ event: 'API-HG:DEPOSIT:PENDING', id: '2' }, { event: 'API-HG:DEPOSIT:COMPLETED', id: '4' }]);
  });
  it('marks nothing when there is nothing to mark', async () => {
    let calls = 0;
    await deliver([], async () => true, async () => { calls++; });
    assert.equal(calls, 0);
  });
});

describe('publishing switch', () => {
  const saved = { arn: process.env.SNS_HOOKS_TOPIC_ARN, use: process.env.USE_SNS_EVENTS };
  const set = (name: string, value: string | undefined) => { if (value === undefined) delete process.env[name]; else process.env[name] = value; };
  afterEach(() => { set('SNS_HOOKS_TOPIC_ARN', saved.arn); set('USE_SNS_EVENTS', saved.use); });

  it('needs both the topic and the flag', () => {
    set('SNS_HOOKS_TOPIC_ARN', undefined); set('USE_SNS_EVENTS', 'true');
    assert.equal(eventsEnabled(), false);
    set('SNS_HOOKS_TOPIC_ARN', 'arn:aws:sns:us-east-1:000000000000:hooks'); set('USE_SNS_EVENTS', undefined);
    assert.equal(eventsEnabled(), false);
    set('USE_SNS_EVENTS', 'true');
    assert.equal(eventsEnabled(), true);
  });
  it('publishes nothing and touches nothing when off', async () => {
    set('SNS_HOOKS_TOPIC_ARN', undefined); set('USE_SNS_EVENTS', undefined);
    assert.equal(await publish('API-HG:DEPOSIT:COMPLETED', {}), false);
    await flushEvents(); // no payment touched: returns without a database
  });
});
