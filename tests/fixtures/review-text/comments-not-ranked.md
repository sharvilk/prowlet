### 💬 Three comments

There is also one question. Not approved yet: the checks are still running. If they pass and nothing else has changed, an approval follows.

**❓ A question**

Could you check this one? It could not be settled from the code.

- The job may start before its table is there: [`20261228_refunds.sql:3`](https://github.com/acme/shop/blob/af2655dccccccccccccccccccccccccccccccccc/db/20261228_refunds.sql#L3)
  The job starts with the deploy, and nothing in the repository says that the table is made first.

**💬 Comments**

- `amount_cents` can be negative: [`refund.ts:61`](https://github.com/acme/shop/blob/af2655dccccccccccccccccccccccccccccccccc/src/billing/refund.ts#L61)
- The limit counts refused refunds too: [`routes.ts:18`](https://github.com/acme/shop/blob/af2655dccccccccccccccccccccccccccccccccc/src/api/routes.ts#L18)
- The retry has no limit: [`retry.ts:12`](https://github.com/acme/shop/blob/af2655dccccccccccccccccccccccccccccccccc/src/billing/retry.ts#L12)

<details>
<summary>2 nits</summary>

- [`refund.ts:88`](https://github.com/acme/shop/blob/af2655dccccccccccccccccccccccccccccccccc/src/billing/refund.ts#L88) The log line names the wrong amount
- [`README.md:14`](https://github.com/acme/shop/blob/af2655dccccccccccccccccccccccccccccccccc/README.md#L14) The example still uses the old field

</details>

<details>
<summary>About this review · all 12 files read in full</summary>

Asked for: the engineering team. 7 passes in 3 minutes.

</details>

Posted by [PRowlet](https://github.com/sharvilk/prowlet) for @riley · af2655dccccccccccccccccccccccccccccccccc
**Checked for** bugs (1 found), broken flows (2 found), what the description promises (nothing found), security (nothing found)
