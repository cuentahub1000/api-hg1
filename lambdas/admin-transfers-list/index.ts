/** `GET /api/v1/payments/admin/provider/transfers` — root operators: the tenant's moves between provider accounts, newest first. */
import { paymentsHandler } from '../_common/handler';
import { listTransfers } from '../_domain/transfers';

export const handler = paymentsHandler('admin-transfers-list', async (ctx) => listTransfers(ctx));
