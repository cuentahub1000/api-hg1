/** `POST /api/v1/payments/admin/provider/transfers` — root operators: move money from one provider account to another. Body `{ fromAccountId, toAccountId, amount, note? }`. */
import { paymentsHandler } from '../_common/handler';
import { bodyObject, optionalString, requiredString } from '../_common/validate';
import { amount } from '../_common/input';
import { createTransfer } from '../_domain/transfers';

export const handler = paymentsHandler('admin-transfers-create', async (ctx, event) => {
  const body = bodyObject(event.body);
  return createTransfer(ctx, {
    fromAccountId: requiredString(body, 'fromAccountId', 128),
    toAccountId: requiredString(body, 'toAccountId', 128),
    amount: amount(body),
    note: optionalString(body, 'note', 500),
  });
});
