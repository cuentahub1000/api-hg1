/**
 * Moving money between two provider accounts (root operators, back-office
 * "move funds"). The provider has no ledger move between own accounts: the
 * move is a transfer request from the source account to the destination
 * account's CBU/CVU, recorded in `fund_transfer` and followed like a payout:
 * the provider's webhook (`TRANSACTION_REQUEST` for a reference that is not a
 * payment) or the re-check on listing closes it.
 */

import { randomUUID } from 'node:crypto';
import { db } from '../_common/db';
import { getConfig } from '../_common/config';
import { ForbiddenError, InsufficientFundsError, InvalidStateError, NotConfiguredError, ValidationError } from '../_common/errors';
import { log } from '../_common/logger';
import { rootOf } from '../_common/chain';
import type { SecurityContext } from '../_common/auth';
import { provider, type ProviderAccount } from './providers';
import { money, moneyParam } from './types';

export type TransferStatus = 'processing' | 'completed' | 'failed' | 'cancelled';

interface Row {
  id: string;
  tenant: string;
  from_account_id: string;
  from_name: string | null;
  to_account_id: string;
  to_name: string | null;
  currency: string | null;
  amount: string;
  status: TransferStatus;
  provider: string;
  provider_ref: string | null;
  provider_status: string | null;
  error_code: string | null;
  note: string | null;
  created_by: string;
  created_by_name: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface TransferView {
  id: string;
  fromAccountId: string;
  fromName: string | null;
  toAccountId: string;
  toName: string | null;
  currency: string | null;
  amount: number;
  status: TransferStatus;
  providerRef: string | null;
  providerStatus: string | null;
  errorCode: string | null;
  note: string | null;
  createdBy: string;
  createdByName: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

function view(r: Row): TransferView {
  return {
    id: r.id, fromAccountId: r.from_account_id, fromName: r.from_name, toAccountId: r.to_account_id, toName: r.to_name,
    currency: r.currency, amount: money(r.amount) ?? 0, status: r.status, providerRef: r.provider_ref, providerStatus: r.provider_status,
    errorCode: r.error_code, note: r.note, createdBy: r.created_by, createdByName: r.created_by_name,
    createdAt: r.created_at, updatedAt: r.updated_at, completedAt: r.completed_at,
  };
}

function requireRoot(ctx: SecurityContext): string {
  if (ctx.chain !== '') throw new ForbiddenError('only a root operator may move funds between provider accounts');
  return rootOf(ctx.fullChain);
}

async function setStatus(id: string, status: TransferStatus, p: { ref?: string | null; providerStatus?: string | null; errorCode?: string | null } = {}): Promise<Row> {
  const row = await db.one<Row>(
    `UPDATE fund_transfer SET status = $2, provider_ref = coalesce($3, provider_ref), provider_status = coalesce($4, provider_status),
       error_code = $5, updated_at = now(), completed_at = CASE WHEN $2 = 'completed' THEN now() ELSE completed_at END
     WHERE id = $1 RETURNING *`,
    [id, status, p.ref ?? null, p.providerStatus ?? null, p.errorCode ?? null],
  );
  return row!;
}

export interface CreateTransferInput { fromAccountId: string; toAccountId: string; amount: number; note?: string }

export async function createTransfer(ctx: SecurityContext, input: CreateTransferInput): Promise<TransferView> {
  const tenant = requireRoot(ctx);
  const cfg = await getConfig();
  if (!cfg.provider) throw new NotConfiguredError('payments');
  const prov = await provider();
  const accounts: ProviderAccount[] = await prov.listAccounts();
  const from = accounts.find((a) => a.id === input.fromAccountId);
  const to = accounts.find((a) => a.id === input.toAccountId);
  const errors: string[] = [];
  if (!from) errors.push("'fromAccountId' is not one of the provider accounts");
  if (!to) errors.push("'toAccountId' is not one of the provider accounts");
  if (from && to && from.id === to.id) errors.push("'fromAccountId' and 'toAccountId' must differ");
  if (from && to && from.currency && to.currency && from.currency !== to.currency) errors.push('both accounts must have the same currency');
  if (to && !to.number) errors.push('the destination account has no CBU/CVU to receive the transfer');
  if (errors.length) throw new ValidationError('Validation failed', errors);
  if (from!.status && from!.status !== 'Operativa') throw new InvalidStateError('The source account is not operative');

  const id = randomUUID();
  await db.execute(
    `INSERT INTO fund_transfer (id, tenant, from_account_id, from_name, to_account_id, to_name, currency, amount, status, provider, note, created_by, created_by_name)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'processing', $9, $10, $11, $12)`,
    [id, tenant, from!.id, from!.name, to!.id, to!.name, from!.currency ?? to!.currency, moneyParam(input.amount), prov.name, input.note ?? null, ctx.partyId, ctx.displayName || ctx.username || null],
  );
  try {
    const number = to!.number!;
    const po = await prov.createPayout({
      paymentId: id, amount: input.amount, accountId: from!.id, concept: 'Transfer between accounts',
      destination: { type: number.startsWith('000') ? 'cvu' : 'cbu', value: number, holderName: to!.name },
    });
    return view(await setStatus(id, 'processing', { ref: po.id, providerStatus: po.status }));
  } catch (err) {
    const outcome = prov.payoutFailure(err);
    if (outcome === 'insufficient') {
      await setStatus(id, 'failed', { errorCode: 'PROVIDER_FUNDS' });
      throw new InsufficientFundsError('The source account does not have enough funds for this transfer');
    }
    if (outcome === 'refused') {
      await setStatus(id, 'failed', { errorCode: 'PROVIDER' });
    } else {
      // no usable answer: the transfer may exist; it stays processing without a
      // reference and is closed by the provider's webhook (by external id)
      log.error('fund transfer outcome unresolved', { id, outcome, err: String(err) });
    }
    throw err;
  }
}

/** The tenant's moves, newest first; open ones not refreshed for a while are re-checked with the provider. */
export async function listTransfers(ctx: SecurityContext, limit = 100): Promise<TransferView[]> {
  const tenant = requireRoot(ctx);
  const rows = await db.query<Row>('SELECT * FROM fund_transfer WHERE tenant = $1 ORDER BY created_at DESC LIMIT $2', [tenant, limit]);
  const { recheckAfterMs } = await getConfig();
  const out: Row[] = [];
  for (const r of rows) {
    if (r.status === 'processing' && r.provider_ref && Date.now() - Date.parse(r.updated_at) > recheckAfterMs) {
      try {
        const prov = await provider();
        const po = await prov.getPayout(r.provider_ref);
        if (po) { out.push((await applyTransferStatus(r, po.status, po.errorCode)) ?? r); continue; }
      } catch (err) {
        log.warn('fund transfer re-check failed', { id: r.id, err: String(err) });
      }
    }
    out.push(r);
  }
  return out.map(view);
}

async function applyTransferStatus(r: Row, status: string, errorCode: string | null): Promise<Row | null> {
  const prov = await provider();
  const mapped = prov.mapPayoutStatus(status);
  if (mapped === 'done') return setStatus(r.id, 'completed', { providerStatus: status });
  if (mapped === 'failed') return setStatus(r.id, 'failed', { providerStatus: status, errorCode: errorCode ?? 'PROVIDER_ERROR' });
  if (mapped === 'cancelled') return setStatus(r.id, 'cancelled', { providerStatus: status });
  return db.one<Row>('UPDATE fund_transfer SET provider_status = $2, updated_at = now() WHERE id = $1 RETURNING *', [r.id, status]);
}

/**
 * Webhook for a transfer request that is not a payment: by its reference, or
 * by the external id (our transfer id) when the reference was never recorded.
 * Returns false when it is not a fund transfer either.
 */
export async function applyTransfer(ref: string, status: string, errorCode: string | null, externalId?: string | null): Promise<boolean> {
  const prov = await provider();
  let row = await db.one<Row>('SELECT * FROM fund_transfer WHERE provider = $1 AND provider_ref = $2', [prov.name, ref]);
  if (!row && externalId) {
    row = await db.one<Row>('SELECT * FROM fund_transfer WHERE id::text = $1 AND provider_ref IS NULL', [externalId]);
    if (row) row = await setStatus(row.id, row.status, { ref });
  }
  if (!row) return false;
  if (row.status !== 'processing') return true;
  await applyTransferStatus(row, status, errorCode);
  return true;
}
