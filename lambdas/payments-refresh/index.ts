/** `POST /api/v1/payments/{id}/refresh` — the caller's own payment, after asking the provider for its current state (a missed webhook). */
import { paymentsHandler } from '../_common/handler';
import { paymentId } from '../_common/input';
import { refreshForPlayer } from '../_domain/payments';

export const handler = paymentsHandler('payments-refresh', async (ctx, event) => refreshForPlayer(ctx, paymentId(event.path)));
