/** `GET /api/v1/payments/admin/provider/accounts` — root operators: the provider accounts for the settings' account pickers. */
import { paymentsHandler } from '../_common/handler';
import { getConfig } from '../_common/config';
import { ForbiddenError, NotConfiguredError } from '../_common/errors';
import { provider } from '../_domain/providers';

export const handler = paymentsHandler('admin-provider-accounts', async (ctx) => {
  if (ctx.chain !== '') throw new ForbiddenError('only a root operator may list provider accounts');
  const cfg = await getConfig();
  if (!cfg.provider) throw new NotConfiguredError('payments');
  const accounts = await (await provider()).listAccounts();
  return { default: cfg.provider.accountId, accounts };
});
