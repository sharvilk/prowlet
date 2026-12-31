### 🔴 Changes requested

One problem has to be fixed before this merges. This request goes away by itself once a review of a new commit finds none of these problems, and a second check rules out whatever else it finds at this level, with its second, deeper reading finished where it needs one; @riley can also dismiss it.

**🔴 Fix before merging**

1. A retried refund pays the customer twice: [`refund.ts:42`](https://github.com/acme/shop/blob/af2655dccccccccccccccccccccccccccccccccc/src/billing/refund.ts#L42)

<details>
<summary>About this review · all 12 files read in full</summary>

Asked for: the engineering team. 7 passes in 3 minutes.

</details>

Posted by [PRowlet](https://github.com/sharvilk/prowlet) for @riley · af2655dccccccccccccccccccccccccccccccccc
**Checked for** bugs (1 found), broken flows (2 found), what the description promises (nothing found), security (nothing found)
