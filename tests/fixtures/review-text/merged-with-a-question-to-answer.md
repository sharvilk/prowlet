### 👀 Merged while it was being read

One thing is worth fixing and one question answering in a follow-up.

**🔴 Fix in a follow-up**

1. A retried refund pays the customer twice: [`refund.ts:42`](https://github.com/acme/shop/blob/af2655dccccccccccccccccccccccccccccccccc/src/billing/refund.ts#L42)

**❓ To answer in a follow-up**

This one could not be settled from the code.

2. The job may start before its table is there: [`20261228_refunds.sql:3`](https://github.com/acme/shop/blob/af2655dccccccccccccccccccccccccccccccccc/db/20261228_refunds.sql#L3)
   The job starts with the deploy, and nothing in the repository says that the table is made first.

<details>
<summary>About this review · all 12 files read in full</summary>

Asked for: the engineering team. 7 passes in 3 minutes.

</details>

Posted by [PRowlet](https://github.com/sharvilk/prowlet) for @riley · af2655dccccccccccccccccccccccccccccccccc
**Checked for** bugs, broken flows, what the description promises and security: nothing found
