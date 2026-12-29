🔴 **A retried refund pays the customer twice**
This needs a fix before merging.

When the bank call times out, the queue tries again. The refund id is saved only after the call, so nothing stops the second payment.

**What would fix it:** Save an idempotency key first and pass it to the bank.

The same goes for [`refund.ts:77`](https://github.com/acme/shop/blob/af2655dccccccccccccccccccccccccccccccccc/src/billing/refund.ts#L77), [`refund.ts:90`](https://github.com/acme/shop/blob/af2655dccccccccccccccccccccccccccccccccc/src/billing/refund.ts#L90) and 2 more places.
