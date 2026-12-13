/** `POST /api/v1/payments/admin/payments/{id}/refresh` — a payment of the caller's chain subtree, after asking the provider for its current state (a missed webhook). */
import { paymentsHandler } from '../_common/handler';
import { paymentId } from '../_common/input';
import { refreshForOperator } from '../_domain/payments';

export const handler = paymentsHandler('admin-payments-refresh', async (ctx, event) => refreshForOperator(ctx, paymentId(event.path)));
