### 🔴 Changes requested

3 problems have to be fixed before this merges; this request rests on the first. This request goes away by itself once a review of a new commit finds none of the problems it rests on, and a second check rules out whatever else it finds at this level, with its second, deeper reading finished where it needs one; @riley can also dismiss it.

**🔴 Fix before merging**

1. A retried refund pays the customer twice: [`refund.ts:42`](https://github.com/acme/shop/blob/af2655dccccccccccccccccccccccccccccccccc/src/billing/refund.ts#L42)

**🔴 Also fix before merging**

2. `amount_cents` can be negative: [`refund.ts:61`](https://github.com/acme/shop/blob/af2655dccccccccccccccccccccccccccccccccc/src/billing/refund.ts#L61)
3. The limit counts refused refunds too: [`routes.ts:18`](https://github.com/acme/shop/blob/af2655dccccccccccccccccccccccccccccccccc/src/api/routes.ts#L18)

**❓ To answer before merging**

This one could not be settled from the code, and it decides whether this can merge.

4. The job may start before its table is there: [`20261228_refunds.sql:3`](https://github.com/acme/shop/blob/af2655dccccccccccccccccccccccccccccccccc/db/20261228_refunds.sql#L3)
   The job starts with the deploy, and nothing in the repository says that the table is made first.

<details>
<summary>About this review · all 12 files read in full</summary>

Asked for: the engineering team. 7 passes in 3 minutes.

</details>

Posted by [PRowlet](https://github.com/sharvilk/prowlet) for @riley · af2655dccccccccccccccccccccccccccccccccc
**Checked for** bugs (3 found), broken flows, what the description promises and security (nothing found)
