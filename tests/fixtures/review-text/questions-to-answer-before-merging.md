### ❓ Two questions before this merges

The rest can wait.

**❓ To answer before merging**

These could not be settled from the code, and they decide whether this can merge.

1. The job may start before its table is there: [`20261228_refunds.sql:3`](https://github.com/acme/shop/blob/af2655dccccccccccccccccccccccccccccccccc/db/20261228_refunds.sql#L3)
   The job starts with the deploy, and nothing in the repository says that the table is made first.

2. Old clients may still send `amount`: [`routes.ts:18`](https://github.com/acme/shop/blob/af2655dccccccccccccccccccccccccccccccccc/src/api/routes.ts#L18)

**🟡 Can wait**

- The limit counts refused refunds too: [`routes.ts:18`](https://github.com/acme/shop/blob/af2655dccccccccccccccccccccccccccccccccc/src/api/routes.ts#L18)

<details>
<summary>About this review · all 12 files read in full</summary>

Asked for: the engineering team. 7 passes in 3 minutes.

</details>

Posted by [PRowlet](https://github.com/sharvilk/prowlet) for @riley · af2655dccccccccccccccccccccccccccccccccc
**Checked for** bugs, broken flows, what the description promises and security: nothing found
