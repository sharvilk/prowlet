// The would-approve measure: would the policy have approved this review, had the repository opted in and posted?
//
// Approval is switched on in the product, but this measure never lets it happen: the real `decidePublication` is fed
// a maximally trusted input with the repository's `approve = true` opt-in set, the verdict built by `panelVerdict`
// from the panel's result, and the real pre-trust scan result, and with no `publish` setting and no approval facts
// (no owner's switch, no pull request state). Those are gates of their own, so the policy cannot return `approve` for
// this input, and the one thing that separates it from an approval is exactly what the measure answers about: the
// review itself. The review WOULD have been approved exactly when the decision is one of two rows of the policy's
// table and every required changed file was read in full (`unreadFiles` is 0: the full-read guard is on by default):
//
//   silent / clean_pass_not_approved   a clean PASS: the approve row is skipped only because a gate outside the review stands
//   draft  / nits                      a PASS with nits only: the approve row is skipped, nits go in a draft
//
// Both rows were re-derived from decideAfterWho in src/core/publication-policy.ts: every row before them
// (repository mismatch, moved head, pre-trust hit, too big, redactions, forbidden tool, gate reasons,
// inconsistent PASS, STOP, sensitive files (the measure passes `sensitiveFiles: 'hold'`, so they never count), REVISE, dropped findings, findings the verifier lowered to a
// nit) returns first; files that are neither source nor docs are no longer a row that returns first (they are posted),
// and the measure's stand-in file list is ordinary anyway, and
// after the approval-gates test only the nits row and the clean-PASS row are left.
// Nothing here imports or calls `decideWithSwitch`, and there is no switch override anywhere.
//
// Pure: the core functions come in as `core` ({ decidePublication, panelVerdict }), so the same code runs
// against dist/ in the scripts and against src/ in the tests.

/** A stand-in for "only ordinary source, test and documentation files", so the measure sees content signals only. */
export const ORDINARY_STUB = [{ path: 'src/example.ts', oldPath: null, changedLines: null }]

const TRUSTED_FACTS = {
  authorLogin: 'some-author',
  viewerLogin: 'the-owner',
  authorAssociation: 'OWNER',
  fork: false,
  requestedOnlyViaTeam: false,
  teamsListable: true,
  repositoryId: '1',
}

/** What the policy decided, as a short label; the reason is a fixed code, never text from the pull request. */
export const labelOf = (decision) => `${decision.kind} / ${decision.reason}`

export function isApprovalRow(decision) {
  return (
    (decision.kind === 'silent' && decision.reason === 'clean_pass_not_approved') ||
    (decision.kind === 'draft' && decision.reason === 'nits')
  )
}

/**
 * @param core { decidePublication, panelVerdict } from the product's core
 * @param run  { panel, preTrust, files? }  the panel's result, the real scan's result, and the changed files
 *             (the ordinary stub when left out)
 * @returns { wouldApprove, decision, why }  `decision` is null when the panel's result was not trusted
 */
export function wouldApproveOf(core, { panel, preTrust, files }) {
  const built = core.panelVerdict(panel)
  if (!built.ok) return { wouldApprove: false, decision: null, why: 'verdict_not_trusted' }
  const decision = core.decidePublication({
    verdict: built.verdict,
    currentHead: panel.head,
    facts: TRUSTED_FACTS,
    optIn: { approve: true, repositoryId: TRUSTED_FACTS.repositoryId },
    labels: [],
    paused: false,
    files: files ?? ORDINARY_STUB,
    preTrust,
    // a sensitive file is never approved: with "hold" it is not one of the two approval rows below
    approval: { sensitiveFiles: 'hold' },
  })
  if (decision.kind === 'approve') {
    // The measure's input carries no publish setting or approval facts, so the policy cannot approve it; if it does,
    // the policy changed and the two rows above must be re-derived.
    throw new Error(
      "the policy approved the measure's input: the approval gates changed, so this measure no longer applies",
    )
  }
  // The full-read guard is part of the review: with every repository's default (guard on), a review that left a
  // required changed file unread is not one the product would approve, whatever row the policy gave it.
  const fullyRead = built.verdict.unreadFiles === 0
  return { wouldApprove: isApprovalRow(decision) && fullyRead, decision, why: labelOf(decision) }
}

/** How many of the runs would have been approved. */
export function approvalCount(core, runs) {
  return runs.filter((run) => wouldApproveOf(core, run).wouldApprove).length
}
