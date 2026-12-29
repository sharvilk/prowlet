### 🔴 The request for changes stands

The 2 problems below are in this commit.

**🔴 Fix before merging**

1. A retried refund pays the customer twice: [`refund.ts:42`](https://github.com/acme/shop/blob/af2655dccccccccccccccccccccccccccccccccc/src/billing/refund.ts#L42)

**🔴 Also fix before merging**

2. The limit counts refused refunds too: [`routes.ts:18`](https://github.com/acme/shop/blob/af2655dccccccccccccccccccccccccccccccccc/src/api/routes.ts#L18)

<details>
<summary>About this review · all 12 files read in full</summary>

Asked for: the engineering team. 7 passes in 3 minutes.

</details>

Posted by [PRowlet](https://github.com/sharvilk/prowlet) for @riley · af2655dccccccccccccccccccccccccccccccccc
**Checked for** bugs, broken flows, what the description promises and security: nothing found
