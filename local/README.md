# Running the functions locally (the Lambda shim)

`local/server.cts` answers Lambda `Invoke` and Secrets Manager
`GetSecretValue` on `127.0.0.1:9500` and runs the real handlers in-process,
exactly like auth-lambda's `local/`. The front-ends switch hg to lambda mode
and point only the hg client at it.

```sh
cp local/lambda.env.example local/lambda.env      # fill JWT_SECRET, PROVIDER_ACCOUNT_ID, wallet settings
cp local/secrets.example.json local/secrets.json  # fill PROVIDER_API_TOKEN, PROVIDER_WEBHOOK_SECRET, WALLET_API_KEY
docker compose -f infra/docker-compose.yml up -d  # Postgres on 5433
npm run migrate:local                             # tables
npm run local                                     # http://127.0.0.1:9500, restarts when lambdas/ changes
```

## hg.cash API simulator (`npm run hg-sim`)

`local/hg-sim/server.cts` is a fake of the provider's API on
http://127.0.0.1:9600/api/v1: accounts with country, balance and status
(`local/hg-sim/accounts.json`), hosted checkouts with the fake payment page,
transfer requests that debit the account and are refused with
`INSUFFICIENT_NET_BALANCE` / `DUPLICATE_EXTERNAL_ID` like the real one,
balance endpoint for the withdrawal queue, and signed webhooks to the shim.
api-hg runs against it in its normal `live` mode:

```sh
# local/lambda.env
PROVIDER_MODE=live
PROVIDER_API_URL=http://127.0.0.1:9600/api/v1
PROVIDER_ACCOUNT_ID=7f1c2a40-6b3e-4a7d-9c21-0a5e8d3b1f01
PROVIDER_WEBHOOK_URL=http://127.0.0.1:9500/webhook
# local/secrets.json, local/HgSecrets: PROVIDER_API_TOKEN any non-empty value,
# PROVIDER_WEBHOOK_SECRET = HG_SIM_WEBHOOK_SECRET (default hg-sim-secret)
```

Accounts have UUID ids like the provider's (`GET /api/v1/accounts` lists them):
`7f1c2a40-6b3e-4a7d-9c21-0a5e8d3b1f01` AR main (the default), `…1f02` AR
payouts with 150 000 (set it as `withdrawalAccountId` to watch the queue),
`…1f03` BR (a deposit on it is refused "Account is not supported for this
checkout country"), `…1f04` AR blocked. Controls: `GET /sim` (everything, including webhook
deliveries), `POST /sim/account/<id>/balance/<amount>`,
`POST /sim/transaction/<id>/done|error`, `POST /sim/reset`. Transfers complete
on their own after `HG_SIM_PAYOUT_SECONDS` (15). Env: `HG_SIM_PORT`,
`HG_SIM_URL`, `HG_SIM_TOKEN`, `HG_SIM_WEBHOOK_SECRET`, `HG_SIM_WEBHOOK_URL`,
`HG_SIM_PAYOUT_SECONDS`, `HG_SIM_FEE_PCT`. State persists in
`local/hg-sim/state.json` (gitignored).

## Pointing front-self and the back-office at it

```sh
PAYMENTS_ENABLED=true
API_HG_MODE=lambda
API_HG_LAMBDA_ENDPOINT=http://127.0.0.1:9500
LAMBDA_ENV_NAME=local
```

`ENV_NAME` / `LAMBDA_ENV_NAME` keep whatever value they have: the shim matches
`-hg-<slug>` by suffix. Nothing else changes: the other services keep their
mode, and the auth shim on 9400 (`AWS_ENDPOINT_URL_LAMBDA`) keeps working at
the same time.

## Smoke test

```sh
curl -s http://127.0.0.1:9500/            # functions and secrets served
local/invoke.sh admin-settings-get        # tests/events/admin-settings-get.json (replace <jwt>)
```

## Provider webhook locally

hg.cash cannot reach your machine. `POST http://127.0.0.1:9500/webhook` takes
the same body and `X-HG-Webhook-Signature` header the provider sends (sign it
with `PROVIDER_WEBHOOK_SECRET`), or expose the port with a tunnel and put
that URL in `PROVIDER_WEBHOOK_URL`.
