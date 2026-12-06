/**
 * hg.cash API simulator. A standalone process that answers the provider's
 * endpoints the way the real one does (docs.hg.cash), so api-hg runs in its
 * normal `live` mode pointed at it (`PROVIDER_API_URL=http://127.0.0.1:9600/api/v1`).
 * Nothing here is imported by the app.
 *
 *   GET  /api/v1/accounts                       accounts of the token
 *   GET  /api/v1/account/{id}/balance           { id, balance, currency, pendingFees, netBalance, status }
 *   POST /api/v1/checkouts                      hosted checkout (deposit); accountId must match the country
 *   GET  /api/v1/checkouts/{id}
 *   POST /api/v1/checkouts/{id}/cancel
 *   POST /api/v1/transactions                   transfer out (withdrawal): 409 INSUFFICIENT_NET_BALANCE / DUPLICATE_EXTERNAL_ID
 *   GET  /api/v1/transaction/{id}/status
 *   GET  /checkout/{id}                         the hosted page: pay / review / reject / expire / cancel
 *
 * Simulator controls (no auth):
 *   GET  /sim                                   accounts, checkouts, transactions, webhook deliveries
 *   POST /sim/account/{id}/balance/{amount}     set a balance
 *   POST /sim/transaction/{id}/{done|error}     finish a transfer now (otherwise DONE after HG_SIM_PAYOUT_SECONDS)
 *   POST /sim/reset                             back to accounts.json
 *
 * Webhooks: POST to the request's `webhookUrl` or HG_SIM_WEBHOOK_URL, body
 * { topic: CHECKOUT | TRANSACTION_REQUEST, eventType, id, status, ... }, header
 * `X-HG-Webhook-Signature: sha256=<hmac of the raw body with HG_SIM_WEBHOOK_SECRET>`,
 * retried 4 times. Accounts are seeded from accounts.json; state persists in state.json.
 *
 * Env: HG_SIM_PORT (9600), HG_SIM_URL (http://127.0.0.1:9600), HG_SIM_TOKEN (any bearer when unset),
 *      HG_SIM_WEBHOOK_SECRET (hg-sim-secret), HG_SIM_WEBHOOK_URL (http://127.0.0.1:9500/webhook),
 *      HG_SIM_PAYOUT_SECONDS (15), HG_SIM_FEE_PCT (0: outbound fee charged on transfers).
 */

import type { IncomingMessage, ServerResponse } from 'node:http';

const { createHmac, randomUUID }: typeof import('node:crypto') = require('node:crypto');
const { existsSync, readFileSync, writeFileSync }: typeof import('node:fs') = require('node:fs');
const { createServer }: typeof import('node:http') = require('node:http');
const path: typeof import('node:path') = require('node:path');

const DIR = __dirname;
const PORT = Number(process.env.HG_SIM_PORT ?? '9600');
const BASE = (process.env.HG_SIM_URL ?? `http://127.0.0.1:${PORT}`).replace(/\/+$/, '');
const TOKEN = process.env.HG_SIM_TOKEN ?? '';
const WEBHOOK_SECRET = process.env.HG_SIM_WEBHOOK_SECRET ?? 'hg-sim-secret';
const WEBHOOK_URL = process.env.HG_SIM_WEBHOOK_URL ?? 'http://127.0.0.1:9500/webhook';
const PAYOUT_SECONDS = Number(process.env.HG_SIM_PAYOUT_SECONDS ?? '15') || 15;
const FEE_PCT = Number(process.env.HG_SIM_FEE_PCT ?? '0') || 0;
const STATE_FILE = path.join(DIR, 'state.json');
const SEED_FILE = path.join(DIR, 'accounts.json');

interface Account { id: string; name: string; country: string; currency: string; balance: number; pendingFees: number; status: string; number: string; alias: string | null }
interface Checkout { id: string; status: string; country: string; amount: string; accountId: string | null; successUrl: string; cancelUrl: string; webhookUrl: string | null; idempotencyKey: string | null; metadata: unknown; payer: unknown; locale: string; expiresAt: string; createdAt: string; transactionId: string | null }
interface Transaction { id: string; status: string; accountId: string; amount: number; fee: number; externalID: string; concept: string; data: unknown; destination: string; toName: string | null; webhookUrl: string | null; errorCode: string | null; errorMessage: string | null; createdAt: string; doneAt: string | null }
interface Delivery { at: string; url: string; topic: string; id: string; status: string; attempt: number; responseStatus: number | null; error: string | null }
interface State { accounts: Account[]; checkouts: Checkout[]; transactions: Transaction[]; deliveries: Delivery[] }

function seed(): State {
  const raw = JSON.parse(readFileSync(SEED_FILE, 'utf8')) as Array<Partial<Account>>;
  return {
    accounts: raw.map((a) => ({ id: String(a.id), name: a.name ?? String(a.id), country: (a.country ?? 'AR').toUpperCase(), currency: a.currency ?? 'ARS', balance: round(Number(a.balance ?? 0)), pendingFees: 0, status: a.status ?? 'Operativa', number: a.number ?? '', alias: a.alias ?? null })),
    checkouts: [], transactions: [], deliveries: [],
  };
}
let state: State = existsSync(STATE_FILE) ? (JSON.parse(readFileSync(STATE_FILE, 'utf8')) as State) : seed();
function save(): void { writeFileSync(STATE_FILE, JSON.stringify(state, null, 2)); }
function round(n: number): number { return Math.round(n * 100) / 100; }
function now(): string { return new Date().toISOString(); }

// ---- responses ----------------------------------------------------------------

class ApiError extends Error {
  status: number; code: string; details: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) { super(message); this.status = status; this.code = code; this.details = details; }
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, { 'content-type': typeof body === 'string' ? 'text/html; charset=utf-8' : 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(text);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function json(raw: string): Record<string, unknown> {
  try {
    const v: unknown = raw ? JSON.parse(raw) : {};
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error();
    return v as Record<string, unknown>;
  } catch { throw new ApiError(400, 'INVALID_JSON', 'Body is not a JSON object'); }
}

function authorize(req: IncomingMessage): void {
  const h = req.headers.authorization ?? '';
  const m = h.match(/^Bearer\s+(.+)$/i);
  if (!m || (TOKEN && m[1] !== TOKEN)) throw new ApiError(401, 'UNAUTHORIZED', 'Unauthorized');
}

function accountById(id: string): Account {
  const a = state.accounts.find((x) => x.id === id);
  if (!a) throw new ApiError(404, 'ACCOUNT_NOT_FOUND', 'Account not found');
  return a;
}

function balanceView(a: Account) {
  return { id: a.id, balance: a.balance, currency: a.currency, pendingFees: a.pendingFees, netBalance: round(a.balance - a.pendingFees), status: a.status };
}

function accountView(a: Account) {
  return { ...balanceView(a), name: a.name, number: a.number, alias: a.alias, platform: { id: '00000000-0000-4000-8000-000000000001', name: 'hg-sim' }, company: null };
}

function checkoutView(c: Checkout) {
  return { id: c.id, status: c.status, checkoutUrl: `${BASE}/checkout/${c.id}`, expiresAt: c.expiresAt, amount: c.amount, country: c.country, accountId: c.accountId, successUrl: c.successUrl, cancelUrl: c.cancelUrl, metadata: c.metadata, locale: c.locale, createdAt: c.createdAt, transactionId: c.transactionId };
}

function transactionStatusView(t: Transaction) {
  return { id: t.id, status: t.status, errorCode: t.errorCode, errorMessage: t.errorMessage, amount: t.amount, externalID: t.externalID, createdAt: t.createdAt };
}

function validUrl(v: unknown): v is string {
  if (typeof v !== 'string') return false;
  try { const u = new URL(v); return u.protocol === 'http:' || u.protocol === 'https:'; } catch { return false; }
}

// ---- webhooks ------------------------------------------------------------------

async function deliver(url: string | null, payload: Record<string, unknown>): Promise<void> {
  const target = url || WEBHOOK_URL;
  if (!target) return;
  const body = JSON.stringify(payload);
  const signature = `sha256=${createHmac('sha256', WEBHOOK_SECRET).update(body).digest('hex')}`;
  for (let attempt = 1; attempt <= 4; attempt++) {
    const entry: Delivery = { at: now(), url: target, topic: String(payload.topic), id: String(payload.id), status: String(payload.status), attempt, responseStatus: null, error: null };
    try {
      const res = await fetch(target, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hg-webhook-signature': signature }, body, signal: AbortSignal.timeout(10_000) });
      entry.responseStatus = res.status;
      state.deliveries.unshift(entry); state.deliveries = state.deliveries.slice(0, 200); save();
      console.log(`[hg-sim] webhook ${payload.topic} ${payload.id} ${payload.status} -> ${res.status}`);
      if (res.status < 500) return;
    } catch (err) {
      entry.error = String(err);
      state.deliveries.unshift(entry); state.deliveries = state.deliveries.slice(0, 200); save();
      console.log(`[hg-sim] webhook ${payload.topic} ${payload.id} failed: ${String(err)}`);
    }
    await new Promise((r) => setTimeout(r, attempt * 2000));
  }
}

function checkoutWebhook(c: Checkout): void {
  void deliver(c.webhookUrl, { topic: 'CHECKOUT', eventType: `checkout.${c.status}`, id: c.id, status: c.status, amount: c.amount, country: c.country, metadata: c.metadata, transactionId: c.transactionId, occurredAt: now() });
}

function transactionWebhook(t: Transaction): void {
  void deliver(t.webhookUrl, { topic: 'TRANSACTION_REQUEST', eventType: `transaction_request.${t.status.toLowerCase()}`, id: t.id, status: t.status, amount: t.amount, externalID: t.externalID, data: t.data, errorCode: t.errorCode, errorMessage: t.errorMessage, occurredAt: now() });
}

// ---- state changes -------------------------------------------------------------

function setCheckout(c: Checkout, status: string): void {
  if (c.status === status) return;
  c.status = status;
  if (status === 'completed') {
    c.transactionId = c.transactionId ?? randomUUID();
    const target = c.accountId ? state.accounts.find((a) => a.id === c.accountId) : state.accounts.find((a) => a.country === c.country && a.status === 'Operativa');
    if (target) target.balance = round(target.balance + Number(c.amount));
  }
  save();
  checkoutWebhook(c);
}

function finishTransaction(t: Transaction, status: 'DONE' | 'ERROR', errorCode: string | null = null): void {
  if (t.status !== 'PROCESSING' && t.status !== 'PENDING') return;
  t.status = status;
  t.doneAt = now();
  if (status === 'ERROR') {
    t.errorCode = errorCode ?? 'DESTINATION_ERROR';
    t.errorMessage = 'The destination account rejected the transfer';
    const a = state.accounts.find((x) => x.id === t.accountId);
    if (a) a.balance = round(a.balance + t.amount + t.fee); // refund
  } else {
    // a transfer to one of our own accounts (by its CBU/CVU) lands there
    const to = state.accounts.find((x) => x.number && x.number === t.destination.slice(4));
    if (to) to.balance = round(to.balance + t.amount);
  }
  save();
  transactionWebhook(t);
}

function expireCheckouts(): void {
  for (const c of state.checkouts) if (c.status === 'pending' && Date.parse(c.expiresAt) < Date.now()) setCheckout(c, 'expired');
}

function settleTransactions(): void {
  const due = Date.now() - PAYOUT_SECONDS * 1000;
  for (const t of state.transactions) if (t.status === 'PROCESSING' && Date.parse(t.createdAt) < due) finishTransaction(t, 'DONE');
}

// ---- the API -------------------------------------------------------------------

async function api(method: string, pathname: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  authorize(req);
  let m: RegExpMatchArray | null;

  if (method === 'GET' && pathname === '/accounts') return send(res, 200, { data: state.accounts.map(accountView), count: state.accounts.length });

  if (method === 'GET' && (m = pathname.match(/^\/account\/([^/]+)\/balance$/))) return send(res, 200, balanceView(accountById(decodeURIComponent(m[1]))));

  if (method === 'POST' && pathname === '/checkouts') {
    const b = json(await readBody(req));
    const key = typeof b.idempotencyKey === 'string' ? b.idempotencyKey : null;
    const existing = key ? state.checkouts.find((c) => c.idempotencyKey === key) : undefined;
    if (existing) return send(res, 200, checkoutView(existing));
    const country = String(b.country ?? '').toUpperCase();
    const amount = Number(b.amount);
    if (!/^[A-Z]{2}$/.test(country)) throw new ApiError(400, 'VALIDATION_ERROR', 'country is required');
    if (!Number.isFinite(amount) || amount <= 0) throw new ApiError(400, 'VALIDATION_ERROR', 'amount must be a positive decimal string');
    if (!validUrl(b.successUrl) || !validUrl(b.cancelUrl)) throw new ApiError(400, 'VALIDATION_ERROR', 'Invalid url', { fields: ['successUrl', 'cancelUrl'].filter((f) => !validUrl(b[f])) });
    let accountId: string | null = null;
    if (b.accountId !== undefined && b.accountId !== null && b.accountId !== '') {
      const a = accountById(String(b.accountId));
      if (a.country !== country) throw new ApiError(400, 'ACCOUNT_COUNTRY_NOT_SUPPORTED', 'Account is not supported for this checkout country');
      accountId = a.id;
    }
    const seconds = Number(b.expiresInSeconds ?? 86400) || 86400;
    const c: Checkout = {
      id: randomUUID(), status: 'pending', country, amount: amount.toFixed(2), accountId,
      successUrl: b.successUrl, cancelUrl: b.cancelUrl, webhookUrl: validUrl(b.webhookUrl) ? b.webhookUrl : null,
      idempotencyKey: key, metadata: b.metadata ?? null, payer: b.payer ?? null, locale: String(b.locale ?? 'es'),
      expiresAt: new Date(Date.now() + seconds * 1000).toISOString(), createdAt: now(), transactionId: null,
    };
    state.checkouts.unshift(c); save();
    console.log(`[hg-sim] checkout ${c.id} ${c.amount} ${c.country} account=${accountId ?? '-'}`);
    return send(res, 201, checkoutView(c));
  }

  if ((m = pathname.match(/^\/checkouts\/([^/]+)$/)) && method === 'GET') {
    expireCheckouts();
    const c = state.checkouts.find((x) => x.id === decodeURIComponent(m![1]));
    if (!c) throw new ApiError(404, 'NOT_FOUND', 'Checkout not found');
    return send(res, 200, checkoutView(c));
  }

  if ((m = pathname.match(/^\/checkouts\/([^/]+)\/cancel$/)) && method === 'POST') {
    const c = state.checkouts.find((x) => x.id === decodeURIComponent(m![1]));
    if (!c) throw new ApiError(404, 'NOT_FOUND', 'Checkout not found');
    if (c.status !== 'pending') throw new ApiError(409, 'INVALID_STATE', `Checkout is ${c.status}`);
    setCheckout(c, 'cancelled');
    return send(res, 200, checkoutView(c));
  }

  if (method === 'POST' && pathname === '/transactions') {
    const b = json(await readBody(req));
    const a = accountById(String(b.accountId ?? ''));
    const amount = round(Number(b.amount));
    const externalID = b.externalID === undefined || b.externalID === null ? '' : String(b.externalID);
    if (!Number.isFinite(amount) || amount <= 0) throw new ApiError(400, 'VALIDATION_ERROR', 'amount must be a positive number');
    const destination = typeof b.toCVU === 'string' ? `cvu:${b.toCVU}` : typeof b.toCBU === 'string' ? `cbu:${b.toCBU}` : null;
    if (!destination || !/^\d{22}$/.test(destination.slice(4))) throw new ApiError(400, 'VALIDATION_ERROR', 'toCBU or toCVU (22 digits) is required');
    if (a.status !== 'Operativa') throw new ApiError(403, 'ACCOUNT_NOT_OPERATIVE', `Account is ${a.status}`);
    if (externalID && state.transactions.some((t) => t.accountId === a.id && t.externalID === externalID)) throw new ApiError(409, 'DUPLICATE_EXTERNAL_ID', 'externalID already used for this account');
    const fee = round(amount * FEE_PCT / 100);
    const net = round(a.balance - a.pendingFees);
    if (amount + fee > net) {
      throw new ApiError(409, 'INSUFFICIENT_NET_BALANCE', 'Insufficient net balance', { amount, outboundFee: fee, requiredTotal: round(amount + fee), balance: a.balance, pendingFees: a.pendingFees, netBalance: net, maxWithdrawableAmount: round(Math.max(0, net / (1 + FEE_PCT / 100))) });
    }
    a.balance = round(a.balance - amount - fee);
    const t: Transaction = {
      id: randomUUID(), status: 'PROCESSING', accountId: a.id, amount, fee, externalID, concept: String(b.concept ?? ''), data: b.data ?? null,
      destination, toName: typeof b.toName === 'string' ? b.toName : null, webhookUrl: validUrl(b.webhookUrl) ? b.webhookUrl : null,
      errorCode: null, errorMessage: null, createdAt: now(), doneAt: null,
    };
    state.transactions.unshift(t); save();
    console.log(`[hg-sim] transaction ${t.id} ${t.amount} from ${a.id} (balance now ${a.balance})`);
    return send(res, 201, { id: t.id, externalID: t.externalID, createdAt: t.createdAt, status: t.status });
  }

  if ((m = pathname.match(/^\/transaction\/([^/]+)\/status$/)) && method === 'GET') {
    settleTransactions();
    const t = state.transactions.find((x) => x.id === decodeURIComponent(m![1]));
    if (!t) throw new ApiError(404, 'NOT_FOUND', 'Transaction not found');
    return send(res, 200, transactionStatusView(t));
  }

  throw new ApiError(404, 'NOT_FOUND', 'Not found');
}

// ---- hosted page and simulator controls -----------------------------------------

function page(c: Checkout): string {
  const amount = Number(c.amount).toLocaleString('es-AR', { minimumFractionDigits: 2 });
  const button = (action: string, label: string, kind = '') => `<form method="post" action="/checkout/${c.id}/${action}"><button class="${kind}">${label}</button></form>`;
  const actions = c.status === 'pending'
    ? button('pay', 'I transferred the money (completes)', 'primary') + button('review', 'I already paid, upload receipt (manual review)') + button('reject', 'Reject') + button('expire', 'Let it expire') + button('cancel', 'Cancel')
    : c.status === 'awaiting_manual_review' ? button('pay', 'Merchant approves the receipt', 'primary') + button('reject', 'Merchant rejects the receipt')
      : `<p>This payment is <b>${c.status}</b>.</p>`;
  return `<!doctype html><html><head><meta charset="utf-8"><title>hg-sim checkout</title>
<style>body{font-family:system-ui;max-width:520px;margin:40px auto;padding:0 16px;color:#222}.card{border:1px solid #ddd;border-radius:12px;padding:20px}dl{display:grid;grid-template-columns:1fr 2fr;gap:6px 12px}dt{color:#666}button{margin:6px 0;padding:10px 14px;border-radius:8px;border:1px solid #999;background:#f6f6f6;cursor:pointer;width:100%}button.primary{background:#1a7f37;color:#fff;border-color:#1a7f37}.tag{display:inline-block;padding:2px 8px;border-radius:999px;background:#eee;font-size:12px}</style></head>
<body><h2>Simulated checkout <span class="tag">${c.status}</span></h2>
<div class="card"><p>This stands in for the provider's hosted page. Nothing here is real.</p>
<dl><dt>Amount</dt><dd><b>${amount} ${c.country === 'AR' ? 'ARS' : c.country}</b></dd><dt>Account</dt><dd>${c.accountId ?? 'default for ' + c.country}</dd><dt>Checkout id</dt><dd><code>${c.id}</code></dd><dt>Expires</dt><dd>${c.expiresAt}</dd></dl>
${actions}
<p><a href="${c.successUrl}">Back to the site</a></p></div></body></html>`;
}

async function sim(method: string, pathname: string, res: ServerResponse): Promise<boolean> {
  let m: RegExpMatchArray | null;
  if ((m = pathname.match(/^\/checkout\/([0-9a-f-]{36})$/)) && method === 'GET') {
    expireCheckouts();
    const c = state.checkouts.find((x) => x.id === m![1]);
    send(res, c ? 200 : 404, c ? page(c) : '<h1>Unknown checkout</h1>');
    return true;
  }
  if ((m = pathname.match(/^\/checkout\/([0-9a-f-]{36})\/(pay|review|reject|expire|cancel)$/)) && method === 'POST') {
    const c = state.checkouts.find((x) => x.id === m![1]);
    if (!c) { send(res, 404, '<h1>Unknown checkout</h1>'); return true; }
    const next = ({ pay: 'completed', review: 'awaiting_manual_review', reject: 'rejected', expire: 'expired', cancel: 'cancelled' } as Record<string, string>)[m[2]];
    if (c.status === 'pending' || (c.status === 'awaiting_manual_review' && (next === 'completed' || next === 'rejected'))) setCheckout(c, next);
    const back = next === 'completed' ? c.successUrl : next === 'cancelled' ? c.cancelUrl : `/checkout/${c.id}`;
    res.writeHead(303, { location: back }); res.end();
    return true;
  }
  if (pathname === '/sim' && method === 'GET') {
    expireCheckouts(); settleTransactions();
    send(res, 200, { accounts: state.accounts.map(accountView), checkouts: state.checkouts.slice(0, 50).map(checkoutView), transactions: state.transactions.slice(0, 50).map((t) => ({ ...transactionStatusView(t), accountId: t.accountId, fee: t.fee, destination: t.destination })), webhooks: state.deliveries.slice(0, 50), webhookUrl: WEBHOOK_URL, payoutSeconds: PAYOUT_SECONDS, feePct: FEE_PCT });
    return true;
  }
  if ((m = pathname.match(/^\/sim\/account\/([^/]+)\/balance\/(\d+(?:\.\d{1,2})?)$/)) && method === 'POST') {
    const a = accountById(decodeURIComponent(m[1]));
    a.balance = round(Number(m[2])); save();
    send(res, 200, balanceView(a));
    return true;
  }
  if ((m = pathname.match(/^\/sim\/transaction\/([0-9a-f-]{36})\/(done|error)$/)) && method === 'POST') {
    const t = state.transactions.find((x) => x.id === m![1]);
    if (!t) throw new ApiError(404, 'NOT_FOUND', 'Transaction not found');
    finishTransaction(t, m[2] === 'done' ? 'DONE' : 'ERROR');
    send(res, 200, transactionStatusView(t));
    return true;
  }
  if (pathname === '/sim/reset' && method === 'POST') {
    state = seed(); save();
    send(res, 200, { accounts: state.accounts.map(accountView) });
    return true;
  }
  return false;
}

// ---- server -------------------------------------------------------------------

const API_PREFIX = '/api/v1';

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const method = (req.method ?? 'GET').toUpperCase();
  (async () => {
    if (url.pathname === '/' || url.pathname === '/health') return send(res, 200, { ok: true, api: `${BASE}${API_PREFIX}`, accounts: state.accounts.length, controls: `${BASE}/sim` });
    if (await sim(method, url.pathname, res)) return;
    if (url.pathname.startsWith(API_PREFIX)) return api(method, url.pathname.slice(API_PREFIX.length) || '/', req, res);
    throw new ApiError(404, 'NOT_FOUND', 'Not found');
  })().catch((err: unknown) => {
    if (err instanceof ApiError) {
      console.log(`[hg-sim] ${method} ${url.pathname} -> ${err.status} ${err.code}`);
      return send(res, err.status, { error: err.message, code: err.code, ...(err.details !== undefined ? { details: err.details } : {}) });
    }
    console.error('[hg-sim] crashed', err);
    send(res, 500, { error: 'Internal Server Error', code: 'INTERNAL' });
  });
});

setInterval(() => { expireCheckouts(); settleTransactions(); }, 2000).unref();

server.listen(PORT, () => {
  console.log(`[hg-sim] hg.cash API simulator on ${BASE}${API_PREFIX}  (${state.accounts.length} accounts from ${path.relative(process.cwd(), SEED_FILE)}; state in ${path.relative(process.cwd(), STATE_FILE)})`);
  console.log(`[hg-sim] webhooks -> ${WEBHOOK_URL} signed with HG_SIM_WEBHOOK_SECRET; controls at ${BASE}/sim`);
  console.log(`[hg-sim] api-hg side: PROVIDER_MODE=live PROVIDER_API_URL=${BASE}${API_PREFIX} PROVIDER_ACCOUNT_ID=${state.accounts[0]?.id ?? 'sandbox'} + PROVIDER_API_TOKEN${TOKEN ? '=<HG_SIM_TOKEN>' : ' (any)'} / PROVIDER_WEBHOOK_SECRET=<HG_SIM_WEBHOOK_SECRET> in local/secrets.json`);
});
