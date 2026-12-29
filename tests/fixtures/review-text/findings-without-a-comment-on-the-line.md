### 🛠️ Two fixes before this merges

**🔴 Fix before merging**

1. A retried refund pays the customer twice: [`refund.ts:42`](https://github.com/acme/shop/blob/af2655dccccccccccccccccccccccccccccccccc/src/billing/refund.ts#L42)
   Money leaves on every retry.

   When the bank call times out, the queue tries again.

   **What would fix it:** Save an idempotency key first and pass it to the bank.

   The same goes for [`refund.ts:77`](https://github.com/acme/shop/blob/af2655dccccccccccccccccccccccccccccccccc/src/billing/refund.ts#L77), [`refund.ts:90`](https://github.com/acme/shop/blob/af2655dccccccccccccccccccccccccccccccccc/src/billing/refund.ts#L90) and one more place.

   ```text
   queue -> bank
   queue -> bank
   ```

2. The other caller still sends cents: Not in the changed files: [pay.ts](https://github.com/acme/shop/blob/af2655dccccccccccccccccccccccccccccccccc/src/legacy/pay.ts)
   It was not changed.

   It clears when the file is changed and a review sees it fixed, or when the maintainer dismisses it.

<details>
<summary>About this review · all 12 files read in full</summary>

Asked for: the engineering team. 7 passes in 3 minutes.

</details>

Posted by [PRowlet](https://github.com/sharvilk/prowlet) for @riley · af2655dccccccccccccccccccccccccccccccccc
**Checked for** bugs, broken flows, what the description promises and security: nothing found
