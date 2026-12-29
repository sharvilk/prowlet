### ❓ Two questions

Nothing has to be fixed as far as the code shows. Could you check these two? They could not be settled from it.

**❓ Questions**

- The job may start before its table is there: [`20261228_refunds.sql:3`](https://github.com/acme/shop/blob/af2655dccccccccccccccccccccccccccccccccc/db/20261228_refunds.sql#L3)
  The job starts with the deploy, and nothing in the repository says that the table is made first.

- Old clients may still send `amount`: [`routes.ts:18`](https://github.com/acme/shop/blob/af2655dccccccccccccccccccccccccccccccccc/src/api/routes.ts#L18)

<details>
<summary>About this review · all 12 files read in full</summary>

Asked for: the engineering team. 7 passes in 3 minutes.

</details>

Posted by [PRowlet](https://github.com/sharvilk/prowlet) for @riley · af2655dccccccccccccccccccccccccccccccccc
**Checked for** bugs (2 questions), broken flows, what the description promises and security (nothing found)
