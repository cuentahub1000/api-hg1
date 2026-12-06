-- Moves of money between two provider accounts of the same tenant, done by a
-- root operator from the back-office. The provider has no ledger move: it is a
-- transfer request from one account to the other's CBU/CVU, followed like a
-- payout (webhook / re-check) until done.
CREATE TABLE IF NOT EXISTS fund_transfer (
  id               uuid PRIMARY KEY,
  tenant           text NOT NULL,
  from_account_id  text NOT NULL,
  from_name        text,
  to_account_id    text NOT NULL,
  to_name          text,
  currency         text,
  amount           numeric(18,2) NOT NULL CHECK (amount > 0),
  status           text NOT NULL,                -- processing | completed | failed | cancelled
  provider         text NOT NULL,
  provider_ref     text,
  provider_status  text,
  error_code       text,
  note             text,
  created_by       text NOT NULL,
  created_by_name  text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  completed_at     timestamptz
);
CREATE INDEX IF NOT EXISTS fund_transfer_tenant_idx ON fund_transfer (tenant, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS fund_transfer_ref_idx ON fund_transfer (provider, provider_ref) WHERE provider_ref IS NOT NULL;
