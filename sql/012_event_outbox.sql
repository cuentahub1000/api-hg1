-- payment_event doubles as the outbox of the events published to the platform
-- hooks topic (`_domain/events.ts`). `published_at` is set once a row has been
-- handled: sent, or found to need no sending (an internal step, or publishing
-- switched off). Rows written before this migration are history, not news:
-- they are marked handled so nothing is replayed.
ALTER TABLE payment_event ADD COLUMN IF NOT EXISTS published_at timestamptz;
UPDATE payment_event SET published_at = at WHERE published_at IS NULL;
CREATE INDEX IF NOT EXISTS payment_event_unpublished_idx ON payment_event (id) WHERE published_at IS NULL;
