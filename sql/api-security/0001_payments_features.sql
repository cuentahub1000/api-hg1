-- The api-security `Feature` rows this service needs: one per operator route
-- that changes something (`requiresFeature` in `lambdas/_routes.ts`), with the
-- route's own `(api-hg, resource, method)`. Same shape as auth-lambda's
-- `migrations/api-security-*.sql`.
--
-- Applied by hand against the api-security database. This service only reads
-- that database, so `migrate` never runs this file (it lives in a
-- subdirectory, outside `sql/*.sql`):
--
--   psql -h <host> -p <port> -U <api-security user> -d <api-security db> \
--        -f sql/api-security/0001_payments_features.sql
--
-- Idempotent: a row that already exists (same api, resource, method) is left
-- alone, and so is an existing role link. A role name that does not exist is
-- skipped, not created. Resources carry the full path, as in `_routes.ts`:
-- the check compares against the route's own resource.

BEGIN;

CREATE TEMP TABLE new_features (op text, resource text, method text) ON COMMIT DROP;
INSERT INTO new_features VALUES
  ('approvePayment',     '/api/v1/payments/admin/payments/{id}/approve',                      'POST'),
  ('rejectPayment',      '/api/v1/payments/admin/payments/{id}/reject',                       'POST'),
  ('cancelPayment',      '/api/v1/payments/admin/payments/{id}/cancel',                       'POST'),
  ('resolvePayment',     '/api/v1/payments/admin/payments/{id}/resolve',                      'POST'),
  ('refreshPayment',     '/api/v1/payments/admin/payments/{id}/refresh',                      'POST'),
  ('prioritizePayment',  '/api/v1/payments/admin/payments/{id}/priority',                     'PUT'),
  ('updateSettings',     '/api/v1/payments/admin/settings',                                   'PUT'),
  ('reconcilePayments',  '/api/v1/payments/admin/reconcile',                                  'POST'),
  ('runWithdrawalQueue', '/api/v1/payments/admin/withdrawals/queue/run',                      'POST'),
  ('createTransfer',     '/api/v1/payments/admin/provider/transfers',                         'POST'),
  ('updatePlayerLimits', '/api/v1/payments/admin/players/{partyId}/limits',                   'PUT'),
  ('blockPlayer',        '/api/v1/payments/admin/players/{partyId}/blocks',                   'POST'),
  ('unblockPlayer',      '/api/v1/payments/admin/players/{partyId}/blocks/{blockId}/lift',    'POST');

INSERT INTO "Feature"
  (identifier, "operationId", api, resource, "resourceType", action, anonymity, effect, "updatedAt", status)
SELECT gen_random_uuid()::text, t.op, 'api-hg', t.resource, 'HTTP', t.method::"Action", 'PUBLIC', 'ALLOW', NOW(), 'ACTIVE'
  FROM new_features t
 WHERE NOT EXISTS (
   SELECT 1 FROM "Feature" f
    WHERE f.api = 'api-hg' AND f.resource = t.resource AND f.action::text = t.method
 );

-- _RoleFeatures: "A" = Feature.id, "B" = Role.id
-- The roles that may operate payments. Edit this list before applying.
INSERT INTO "_RoleFeatures" ("A", "B")
SELECT f.id, r.id
  FROM "Feature" f
  JOIN new_features t ON t.resource = f.resource AND t.method = f.action::text
  JOIN "Role" r ON r.name IN ('agent', 'support')
 WHERE f.api = 'api-hg'
   AND NOT EXISTS (SELECT 1 FROM "_RoleFeatures" rf WHERE rf."A" = f.id AND rf."B" = r.id);

COMMIT;

-- What is attached now.
SELECT f.resource, f.action, r.name AS role
  FROM "Feature" f
  JOIN "_RoleFeatures" rf ON rf."A" = f.id
  JOIN "Role" r ON r.id = rf."B"
 WHERE f.api = 'api-hg'
 ORDER BY f.resource, f.action, r.name;
