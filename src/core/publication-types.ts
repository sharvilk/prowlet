// The types of the publication policy: what it is given and what it decides. No behaviour here.

import type { BigHold, NotApprovedWhy } from './approvalGates.js'
import type { PrState } from './prState.js'
import type { PreTrustResult } from './pretrust.js'
import type { RedactionKinds } from './redact.js'
import type { OwnPullRequests, ApprovalMode, PublishMode } from './watch-scope.js'

export type ReviewVerdict = {
  /** Why a big pull request was not reviewed as it should be; then it is never approved. */
  bigHold?: BigHold
  /** Compared exactly; anything but PASS, REVISE or STOP is treated as unknown. */
  gate: string
  /**
   * Why the review could not be fully confident apart from its findings (coverage, a cut diff, a
   * forbidden tool call); never the surviving finding that makes a REVISE, which is `blocking`, and never a
   * severity split, which only says that a finding counted in `blocking` was rated on both sides of the nit line. A PASS is only clean when this is empty.
   */
  reasons: string[]
  /** The commit the review read. */
  reviewedHead: string
  /**
   * Findings that block, counted as the review lists them: findings the cross-examiner called one problem are one,
   * and the four counts below add up to this one (a verdict where they do not is malformed).
   */
  blocking: number
  /** Of `blocking`, the minors that are not from the security lens. */
  blockingMinors: number
  /** Of `blocking`, the majors and blockers that are neither a security nor an intent finding. */
  blockingMajors: number
  /** Of `blocking`, the findings the security lens reported, and the majors and blockers of the security category from any pass. */
  blockingSecurity: number
  /** Of `blocking`, the majors and blockers from the intent lens, or tagged by any pass as not doing what the pull request says, that are not security findings. */
  blockingIntent: number
  /**
   * Of `blocking`, the entries that may ask for changes under the repository's levels: a confirmed finding of a kind
   * and severity that reaches its level. Absent counts as none; it is never more than `blocking`.
   */
  requesting?: number
  /**
   * Of `requesting`, the entries a request may be made for: a second, separate check agreed. Only making a request
   * reads it; keeping one and approval go by `requesting`. Absent counts as none; it is never more than `blocking`.
   */
  requestable?: number
  /**
   * Findings above a nit that the verifier dropped (refuted) and that are not questions: shown
   * in a draft, never posted in a Comment.
   */
  dropped: number
  /** Of `dropped`, the ones the trace pass reported (always at most `dropped`): with `refuted_holds_approval = "lens"` they do not hold an approval. */
  refutedTrace: number
  /**
   * Findings above a nit that the verifier could not disprove (an unsure verdict, whatever the
   * cross-examination said): posted as questions, and counted so a later approval can block on them.
   */
  questions: number
  /**
   * Of `questions`, the ones that are plain minors: rated minor, not from the security lens and not one of the
   * security category about whether the pull request does what it says. Such a question counts as one minor toward the approval mode's limit and does not stop an
   * approval by itself; every other question does. Absent counts as 0: every question stops the approval.
   */
  questionMinors?: number
  /**
   * Of the plain minors (`blockingMinors` and `questionMinors` together), the ones answered "no" to "must this be fixed
   * before merging?". A `balanced` approval needs every one of them. Absent (a verdict stored before the question was
   * asked) counts as 0.
   */
  minorsCleared?: number
  /** Of the same minors, the ones nobody answered for; they hold like a "yes". The owner is told how many. */
  minorsUnanswered?: number
  nits: number
  /**
   * What the follow-up check settled about the findings of earlier reviews of this pull request: cited as fixed, still
   * there (counted in `blocking` like any finding), and not settled (counted in `questions`). All 0 when there were none.
   * Required: a verdict without them is malformed.
   */
  earlierFixed: number
  earlierStill: number
  earlierUnsure: number
  /** Nits the verifier corrected down from a finding above a nit, or the tie-break settled as one: they are in `nits`, and hold an approval only with the repository's `lowered_holds_approval = true`. */
  lowered: number
  /**
   * Findings the owner's notes set aside in this review (absent counts as none). They hold nothing themselves. With
   * the repository's `note_aside_holds_approval` (the default) a review with any is left to the owner instead of
   * approving; without it the review may approve, and every review written to GitHub says how many a note set aside.
   */
  heldByNote?: number
  /** Files the review did not open (binary files, hashes-only lockfiles). */
  notOpened: string[]
  /** Required changed files no Read covered in full, and files no Read can open (links, submodules, binaries): reported, and the reason an approval can be held back. */
  unreadFiles: number
  /**
   * The change deletes files, has no file a review reads, and no pass ran a Grep or a Glob, so nothing looked for
   * what still uses what was deleted. Required: a verdict without it is malformed. Such a review is posted but never approved.
   */
  deletionsUnsearched: boolean
  riskFiles: string[]
  lensesRan: string[]
  /** The top-up's lists that did not finish while others answered; absent when all did. */
  unfinishedLists?: number
  /** The review was read lightly and has no completed deeper reading behind it: it is never approved. */
  lightRead?: boolean
  /** With `lightRead`: the deeper reading was needed and did not finish, rather than never being run. */
  unfinishedRead?: boolean
  /**
   * Secrets or paths the redaction step replaced with markers in the review's own text. It never changes a decision: the
   * review goes on with its markers, and the owner is told.
   */
  redactions: number
  /** The same replacements by kind (the marker's suffix); the counts add up to `redactions`. Absent on a verdict built without them. */
  redactionKinds?: RedactionKinds
  /** The diff was too big for the prompt. */
  tooBig: boolean
}

export type PullFacts = {
  /** null when GitHub did not say. */
  authorLogin: string | null
  /** The signed-in account; null when it could not be read. */
  viewerLogin: string | null
  /** GitHub's author association (MEMBER, OWNER, COLLABORATOR, CONTRIBUTOR, NONE, ...); null when unknown. */
  authorAssociation: string | null
  /** A bot opened it, as `parsePull` tells it. Absent means the facts cannot say, and it is not one. */
  authorIsBot?: boolean
  /** The head lives in a fork. */
  fork: boolean
  /** The request reached the viewer only through a team. */
  requestedOnlyViaTeam: boolean
  /** The viewer's teams could be listed, so a team request could be told from a direct one. */
  teamsListable: boolean
  /** GitHub's stable repository id, as a string; null when unknown. */
  repositoryId: string | null
}

export type OptIn = {
  /** The per-repository `approve = true` line. */
  approve: boolean
  /** The repository id the opt-in was recorded for; null when none was recorded. */
  repositoryId: string | null
}

/**
 * One changed file. `changedLines` are the diff's added and removed lines of that file, each still
 * starting with `+` or `-`; null when they are not known (which makes a lockfile not hashes-only).
 */
export type ChangedFile = {
  path: string
  /** The path before a rename, otherwise null. */
  oldPath: string | null
  changedLines: string[] | null
  /**
   * The git mode of every side of the change the diff shows (see `DiffFile.modes`); a side whose mode is not known is
   * null. Absent when the file came from a path alone. A document is judged as a document only when every mode is the
   * one of a regular file (100644): an unknown one keeps the stricter rule.
   */
  modes?: (string | null)[]
}

/** What an approval needs besides the review itself: the pull request's state and the two acknowledgements. */
export type ApprovalInput = {
  /** The pull request's state at its current head; null when it could not be read. */
  state: PrState | null
  /** The repository's `accept_stale_approval`: the owner accepts an approval that outlives a new push. */
  acceptStaleApproval: boolean
  /** The repository's `hold_for_others`: another reviewer's standing request for changes keeps the approval back. */
  holdForOthers: boolean
  /** The owner's `prowlet approvals` switch. */
  ownerSwitch: boolean
  /** A request for changes of PRowlet's own stands on the pull request: an approval waits until it is taken back. Absent counts as none. */
  ownRequestStands?: boolean
  /** The review ids of PRowlet's own requests on the pull request, so the owner's own request by hand is told from them. Absent counts as none. */
  ownRequestIds?: readonly number[]
  /** The branch the pull request targeted when the review read it; the state must still say so. */
  reviewedBaseRef: string
  /** The repository's `approve_requires_full_read`; absent counts as true. */
  requireFullRead?: boolean
  /** The repository's `lowered_holds_approval`; absent counts as false, the default. */
  loweredHoldsApproval?: boolean
  /** The repository's `note_aside_holds_approval`; absent counts as true, and any value but an explicit false holds. */
  noteAsideHoldsApproval?: boolean
  /** The repository's `refuted_holds_approval`; absent counts as `lens`. */
  refutedHoldsApproval?: 'lens' | 'all'
  /** The repository's `approval_mode`; absent counts as `balanced`, and any value that is not one of the three counts as `strict`. */
  approvalMode?: ApprovalMode
  /** The repository's `sensitive_files`: `post` (absent counts as `post`) posts the review but never approves; any other value hands it to the owner. */
  sensitiveFiles?: 'post' | 'hold'
  /** The repository's `unusual_files`: `post` (absent counts as `post`) posts the review as for any pull request; any other value hands it to the owner (with a draft when the review has findings). */
  unusualFiles?: 'post' | 'hold'
}

/**
 * What a request for changes needs besides the review: the repository's own opt-in, the owner's switch, and whether a
 * request of PRowlet's own already stands on the pull request. Absent counts as off.
 */
export type ChangesInput = {
  /** The repository's own exact entry says `request_changes = true` (and `publish = "post"`, which the policy reads itself). */
  enabled: boolean
  /** The owner's `prowlet request-changes` switch. */
  ownerSwitch: boolean
  /**
   * `stands`: the ledger has a standing request on this pull request, so no second one is made and the Comment says so.
   * `unknown`: the ledger could not be read, or its row is still being written: nothing is requested and nothing is claimed.
   */
  standing: 'none' | 'stands' | 'unknown'
}

export type PolicyInput = {
  verdict: ReviewVerdict
  /** The pull request's head commit now. */
  currentHead: string
  facts: PullFacts
  optIn: OptIn
  labels: string[]
  paused: boolean
  files: ChangedFile[]
  preTrust: PreTrustResult
  /** What the repository's `publish` setting says. Only the exact string `post` posts, and not while paused; anything else is a draft. */
  publish: PublishMode
  approval: ApprovalInput
  /** What a request for changes needs; absent counts as off. */
  changes?: ChangesInput
  /** `own_pull_requests` for this repository; read only for the owner's own pull request, where anything but `post` posts nothing. */
  ownPullRequests?: OwnPullRequests
}

export type SilentReason = 'own_pull_request' | 'clean_pass_not_approved'

export type NeedsYouReason =
  | 'malformed_facts'
  | 'malformed_verdict'
  | 'no_lenses'
  | 'files_unknown'
  | 'unknown_gate'
  | 'unknown_author'
  | 'unknown_viewer'
  | 'untrusted_author'
  | 'fork'
  | 'teams_not_listable'
  | 'repository_mismatch'
  | 'head_moved'
  | 'pretrust_hit'
  | 'too_big'
  | 'gate_reasons'
  | 'inconsistent_verdict'
  | 'gate_stop'
  | 'steered_tool_call'
  | 'sensitive_files'
  | 'files_not_ordinary'
  | 'note_set_aside'

export type DraftReason =
  | 'gate_revise'
  | 'dropped_findings'
  | 'lowered_findings'
  | 'nits'
  | 'hidden_in_code'
  | 'scan_signal'

/**
 * `findings`: a finding above a nit stands or a question is open, so the Comment carries it.
 * `no_blocking`: nothing above a nit; the Comment is the short "No blocking findings" one, and says why it is not an approval.
 */
export type CommentReason = 'findings' | 'no_blocking'

/** `findings`: a finding the verifier confirmed reaches the level its kind sets, so the review requests changes. */
export type RequestChangesReason = 'findings'

/**
 * `clean_pass_opted_in`: nothing above a nit survived. `approved_with_comments`: only minors survived, and the
 * repository's approval mode allows approving with them, which the approval lists.
 */
export type ApproveReason = 'clean_pass_opted_in' | 'approved_with_comments'

export type Decision =
  | {
      kind: 'silent'
      reason: SilentReason
      /** True after a clean PASS that is not approved: the owner is told there were no findings. */
      noFindingsDue: boolean
    }
  | {
      kind: 'needs-you'
      reason: NeedsYouReason
      summary: string
      /** True when the review is still worth posting as a private draft beside the notice. */
      draftAllowed: boolean
    }
  | { kind: 'draft'; reason: DraftReason }
  | {
      kind: 'comment'
      reason: CommentReason
      notApproved?: NotApprovedWhy
      /** A request for changes of PRowlet's own already stands and a finding still asks for it: the Comment says so, and no second request is made. */
      requestStands?: true
    }
  | { kind: 'request-changes'; reason: RequestChangesReason }
  | { kind: 'approve'; reason: ApproveReason }

export type SensitiveKind =
  | 'ci-workflow'
  | 'dependency-manifest'
  | 'lockfile'
  | 'repository-settings'
  | 'review-instructions'
  | 'migration'
  | 'secrets'
  | 'infrastructure'
  | 'access-policy'
  | 'auto-run'
