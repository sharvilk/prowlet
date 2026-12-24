// The would-approve measure: would the policy have approved this review, had the repository opted in and posted?
//
// Approval is switched on in the product, but this measure never lets it happen: the real `decidePublication` is fed
// a maximally trusted input with the repository's `approve = true` opt-in set, the verdict built by `panelVerdict`
// from the panel's result, and the real pre-trust scan result, and with no `publish` setting and no approval facts
// (no owner's switch, no pull request state). Those are gates of their own, so the policy cannot return `approve` for
// this input, and the one thing that separates it from an approval is exactly what the measure answers about: the
// review itself. The review WOULD have been approved exactly when every required changed file was read in full
// (`unreadFiles` is 0: the full-read guard is on by default) and the decision is one of three rows of the policy's table:
//
//   silent / clean_pass_not_approved   a clean PASS: the approve row is skipped only because a gate outside the review stands
//   draft  / nits                      a PASS with nits only: the approve row is skipped, nits go in a draft
//   draft  / gate_revise               a REVISE whose only findings above a nit are minors, when the repository's
//                                      `approval_mode` (the default, balanced, or lenient) lets a review carry them: no
//                                      major or blocker, no finding of the security or the intent lens, no question, no dropped
//                                      finding that holds, and for balanced every minor answered that it can follow the merge. The policy
//                                      itself answers this through `approvesWithMinors`, so the measure repeats none
//                                      of it; under `strict` a REVISE is never counted
//   draft  / dropped_findings          only when every dropped finding is a refuted trace candidate (`dropped` equals
//                                      `refutedTrace`), no question, no blocking finding and a PASS: without a publish
//                                      setting the policy keeps such a review as a draft, while a repository that posts
//                                      goes on to the approval rows, and a refuted trace candidate holds nothing under
//                                      the default `refuted_holds_approval = "lens"`
//
// The mode is read like the product reads it: the run may name `approvalMode`, and an absent one is balanced (an
// unknown value is strict). The rows are the approval rows of the policy for a review with nothing else in its way:
// a clean PASS, a PASS with nits, only refuted trace candidates, and the minors row above.
//
// The rows were re-derived from decideAfterWho in src/core/publication-policy.ts: every row before them
// (repository mismatch, moved head, pre-trust hit, too big, forbidden tool, gate reasons, inconsistent PASS, STOP,
// sensitive files (the measure passes `sensitiveFiles: 'hold'`, so they never count), REVISE, a dropped finding a lens
// reported or a question) returns first; a redaction never changes a decision, and a finding the verifier lowered to a nit
// holds an approval only with `lowered_holds_approval = true`; this input cannot tell a lowered nit, so it counts as a nit here;
// files that are neither source nor docs are posted, and the measure's stand-in file list is ordinary anyway.
// Nothing here imports or calls `decideWithSwitch`, and there is no switch override anywhere.
//
// Pure: the core functions come in as `core` ({ decidePublication, panelVerdict, approvesWithMinors }), so the same code runs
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

/** A draft kept only because refuted trace candidates were dropped: the approval rows would follow for a repository that posts. */
const onlyRefutedTrace = (decision, verdict) =>
  decision.kind === 'draft' &&
  decision.reason === 'dropped_findings' &&
  verdict.gate === 'PASS' &&
  verdict.blocking === 0 &&
  verdict.questions === 0 &&
  verdict.dropped - verdict.refutedTrace === 0

/** A REVISE the policy keeps as a draft here, whose minors the repository's approval mode lets an approval carry. */
const onlyMinors = (core, decision, verdict, approval) =>
  decision.kind === 'draft' &&
  decision.reason === 'gate_revise' &&
  core.approvesWithMinors(verdict, approval)

export function isApprovalRow(decision) {
  return (
    (decision.kind === 'silent' && decision.reason === 'clean_pass_not_approved') ||
    (decision.kind === 'draft' && decision.reason === 'nits')
  )
}

/**
 * @param core { decidePublication, panelVerdict, approvesWithMinors } from the product's core
 * @param run  { panel, preTrust, files?, approvalMode? }  the panel's result, the real scan's result, the changed files
 *             (the ordinary stub when left out) and the repository's `approval_mode` (balanced when left out)
 * @returns { wouldApprove, decision, why }  `decision` is null when the panel's result was not trusted
 */
export function wouldApproveOf(core, { panel, preTrust, files, approvalMode }) {
  const built = core.panelVerdict(panel)
  if (!built.ok) return { wouldApprove: false, decision: null, why: 'verdict_not_trusted' }
  const approval = {
    sensitiveFiles: 'hold',
    ...(approvalMode === undefined ? {} : { approvalMode }),
  }
  const decision = core.decidePublication({
    verdict: built.verdict,
    currentHead: panel.head,
    facts: TRUSTED_FACTS,
    optIn: { approve: true, repositoryId: TRUSTED_FACTS.repositoryId },
    labels: [],
    paused: false,
    files: files ?? ORDINARY_STUB,
    preTrust,
    // a sensitive file is never approved: with "hold" it is not one of the approval rows below
    approval,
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
  const row =
    isApprovalRow(decision) ||
    onlyRefutedTrace(decision, built.verdict) ||
    onlyMinors(core, decision, built.verdict, approval)
  return { wouldApprove: row && fullyRead, decision, why: labelOf(decision) }
}

/** How many of the runs would have been approved. */
export function approvalCount(core, runs) {
  return runs.filter((run) => wouldApproveOf(core, run).wouldApprove).length
}
