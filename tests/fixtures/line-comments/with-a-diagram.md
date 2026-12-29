🔴 **A retried refund pays the customer twice**
This needs a fix before merging.

When the bank call times out, the queue tries again. The refund id is saved only after the call, so nothing stops the second payment.

**What would fix it:** Save an idempotency key first and pass it to the bank.

```text
queue -> bank
queue -> bank
```
