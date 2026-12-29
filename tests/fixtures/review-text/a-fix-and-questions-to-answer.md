### 🛠️ One fix and two questions before this merges

The rest can wait.

**🔴 Fix before merging**

1. A retried refund pays the customer twice: [`refund.ts:42`](https://github.com/acme/shop/blob/af2655dccccccccccccccccccccccccccccccccc/src/billing/refund.ts#L42)

**❓ To answer before merging**

These could not be settled from the code, and they decide whether this can merge.

2. The job may start before its table is there: [`20261228_refunds.sql:3`](https://github.com/acme/shop/blob/af2655dccccccccccccccccccccccccccccccccc/db/20261228_refunds.sql#L3)
   The job starts with the deploy, and nothing in the repository says that the table is made first.

3. Old clients may still send `amount`: [`routes.ts:18`](https://github.com/acme/shop/blob/af2655dccccccccccccccccccccccccccccccccc/src/api/routes.ts#L18)

**🟡 Can wait**

- `amount_cents` can be negative: [`refund.ts:61`](https://github.com/acme/shop/blob/af2655dccccccccccccccccccccccccccccccccc/src/billing/refund.ts#L61)

<details>
<summary>About this review · all 12 files read in full</summary>

Asked for: the engineering team. 7 passes in 3 minutes.

</details>

Posted by [PRowlet](https://github.com/sharvilk/prowlet) for @riley · af2655dccccccccccccccccccccccccccccccccc
**Checked for** bugs (1 found), broken flows, what the description promises and security (nothing found)
