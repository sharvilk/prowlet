// The review panel: several sandboxed `claude -p` passes, one after another, and a gate made by code.
//
//   request ─► diff over the cap, cut, or not matching git's file list? ─► STOP, no pass runs
//        │
//        ▼  checkout + sanitize (withCheckout, runner.ts), then, strictly in this order, one run each:
//   0 trace (the judge model, unless `[review] trace` is off): follows each changed flow and reads callers; its
//     candidates are kept from the lenses and join the panel afterwards
//   1 correctness lens ─► 2 intent lens ─► 3 security lens ─► 4 scrutiny lens (only if a changed file is on the risk list)
//        │                      each answer ─► findings (validated), each pass's Reads recorded
//        ▼   every lens decides for itself what to read; coverage is then worked out from the Reads
//   files or hunks still unread? yes ─► top-up: extra passes that only open them, a few files each, and once
//        │                              more for what is still unread (topUp.ts; under the default `balanced` mode
//        │                              only a lens's major or blocker stops them: a minor can be approved with
//        │                              comments, and the verifier may refute a trace candidate; under `strict` a
//        │                              minor stops them too); their findings join the panel like a lens's
//        ▼
//   code: shuffle every finding, relabel F1.., strip lens names (nothing is merged: each finding is its own)
//        │   any finding above a nit?  no ─► skip 4 and 5
//        ▼
//   cross-examination: one call over all findings, anonymous ─► agree / dispute, own severity
//   refuter: one call over the findings above a nit (at most `max_verified_findings` of them when that is set, the most severe first), shown the lens's
//     severity, never the examiner's; it tries to disprove each with code ─► confirmed (with a corrected severity,
//     or not) / refuted / unsure. An answer that drops or softens a finding counts only when the pass opened the file;
//     those lost for that alone are asked once more
//        ▼
//   code: group findings of different lenses on overlapping lines, coverage of every
//   pass's Reads (the top-up's included)
//        │   any group or finding rated on both sides of the nit line, and `lenses_disagree` is "tiebreak"?
//        ▼
//   tie-break: one call over every such unit at once (the judge model); a severity it gives a unit counts only when it
//     opened the unit's file and said why; unsettled units stay split
//        ▼
//   decideGate ─► PanelResult
//        │   would the review be approved (`wouldApprove`), and did the trace read below `approval_trace_effort`?
//        ▼
//   the trace again at that effort, on the same head and the same prompt ─► what it adds is cross-examined, verified
//   and tie-broken like any other finding ─► decideGate again
//        │   would the review ask for changes (`wouldRequest`)?
//        ▼
//   second check: the refuter's prompt again, in a fresh run on the refuter's model and effort, over the findings the
//     request would rest on; where it agrees the finding is marked `confirmedTwice`, and it changes nothing else
//
// The panel is atomic: a pass that fails or answers badly fails the whole review with its typed
// failure and the name of the pass; there is never a result from fewer passes. A lens, the cross-examination or the
// refuter that ended normally with an answer that cannot be read is first asked once more (at most two such passes in
// a review), and the second answer alone is judged. The exceptions are the trace, the
// second trace with the checks of what it found (its failure leaves the review complete and not approvable), the
// top-up, the second try of the follow-up check and of the refuter, the second check, and the tie-break: when one fails in an ordinary way the review goes on without it (the top-up's files stay unread, the
// split findings stay split, and the lens record says the pass did not finish). A model never decides
// the gate, never sets coverage and never exempts a file: nothing it writes is an input to either.

import { bigRead, bigRunOf, judgeDiff, runBigFinders } from './bigReview.js'
import type { Again, KeptHandle } from './bigReview.js'
import { createPassKeeper } from './keptPasses.js'
import type { KeptPassSettings, PassKeeper, TakenPass } from './keptPasses.js'
import { shownText, scanPreTrust } from './pretrust.js'
import { namesAcceptedRisk } from './changeRequest.js'
import type { AskingFinding } from './changeRequest.js'
import type { BigDone, BigOptions } from './bigReview.js'
import { locate, unopenable } from './outsideDiff.js'
import type { LookupFacts } from './lookupFacts.js'
import type { PullEnd } from './headWatch.js'
import { lookupBlock, passHistory, passTools } from './lookups.js'
import { halfSpent, passBudgetUsd, MIN_PASS_BUDGET_USD } from './budget.js'
import type { PassName } from './budget.js'
import { computeCoverage, filesRead, noReadCanCover } from './coverage.js'
import { toolLabel } from './refusedTools.js'
import type { Coverage } from './coverage.js'
import { parseCrossExam } from './crossExam.js'
import { comparablePath, findDiffFile, parseDiff } from './diffParse.js'
import type { ParsedDiff } from './diffParse.js'
import {
  answerAfter,
  askedOf,
  carryEarlier,
  countFixed,
  linkEarlier,
  partsOf,
  fateOf,
  fingerprintOf,
  fixStands,
  forFollowup,
  restatusGroups,
  setAsideDismissed,
  settleEarlier,
  isSerious,
  sinceAnswered,
  sinceRaised,
  unmetDismissedEarlier,
} from './earlierFindings.js'
import type { DismissedFacts, EarlierFinding, ReviewLists, SinceRaised } from './earlierFindings.js'
import { fail } from './engineTypes.js'
import type { EngineFailure, FailureKind, FindingVerdict, Result } from './engineTypes.js'
import { riskFiles } from './fileKinds.js'
import { changedFilesOf } from './changedFiles.js'
import {
  READ_PASS_MAX_DOC_BYTES,
  READ_PASS_MAX_FILES,
  readPassTakes,
  isTestPath,
  isDocumentPath,
  readTargets,
} from './docsAndTests.js'
import {
  NO_SIGNALS,
  SEVERITIES,
  addSignals,
  isAboveNit,
  overlap,
  weighsAsSecurity,
  withoutNote,
} from './findings.js'
import type { Finding, LeftOut, MustFix, Severity, TextSignals } from './findings.js'
import { answerTail } from './limitSignals.js'
import {
  parseFindings,
  parseFindingsKeeping,
  parseFollowup,
  parseTiebreak,
  parseVerdicts,
} from './passOutput.js'
import type { FollowupAnswer, Unusable } from './passOutput.js'
import { holdAgainBySecurity, setAsideByNotes } from './noteAside.js'
import { alsoLost, makePanelResult } from './panelResult.js'
import type {
  FixedCounts,
  DismissedFinding,
  Examiner,
  NoteAsideFinding,
  FindingGroup,
  LensName,
  LensRecord,
  PanelFinding,
  PanelResult,
  PassRecord,
} from './panelResult.js'
import type { Rng } from './ports.js'
import { DEFAULT_REVIEW_SETTINGS } from './reviewSettings.js'
import type { LensesDisagree } from './reviewSettings.js'
import type { ApprovalMode, RefutedHolds, TopupMode } from './watch-scope.js'
import {
  askAgainPrompt,
  crossPrompt,
  disprovePrompt,
  followupPrompt,
  intentPrompt,
  readPrompt,
  reviewerPrompt,
  scrutinyPrompt,
  securityPrompt,
  tiebreakPrompt,
  topUpPrompt,
  tracePrompt,
} from './prompts.js'
import type { TiebreakUnit } from './prompts.js'
import {
  inBatches,
  listAhead,
  starvesTheChecks,
  TOPUP_MAX_ASKS,
  topUpTargets,
  unrepeated,
} from './topUp.js'
import type { ForApproval } from './topUp.js'
import { endsPastOneRead, READ_WHOLE_MAX_BYTES, readWindows } from './readWindows.js'
import type { ReadWindow } from './readWindows.js'
import { locateClaude, runPass, withCheckout } from './runner.js'
import { isLighterEffort } from './usage.js'
import type { Effort } from './usage.js'
import type { ReviewDeps } from './runner.js'
import { DEFAULT_TIMEOUTS, MAX_PASSES_ASKED_AGAIN, READ_PASS_TIMEOUT_MS } from './giveUp.js'
import { foldName } from './sanitize.js'
import { OUTSIDE_READ_DETAIL, outsideTouches } from './tripwire.js'
import { FORBIDDEN_UNREFUSED_DETAIL } from './streamRun.js'
import type { StreamRun, ToolCall } from './streamRun.js'
import { NO_USAGE } from './usage.js'
import type { PassUsage } from './usage.js'
import type { ShownNote } from './noteAside.js'
import type { RepoMemory } from './repoMemory.js'
import { createNoteGuard } from './noteQuotes.js'
import type { ReviewMd } from './watch-types.js'

const COMMIT = /^[0-9a-f]{40}$/

export type PanelOptions = {
  /** Run the trace pass first. Absent means yes. */
  trace?: boolean
  /**
   * When a pull request is large enough to be reviewed in parts, and what the whole of one may spend (bigReview.ts);
   * then `totalBudgetUsd` bounds each part. Absent means every review is the ordinary one.
   */
  big?: BigOptions
  /** Keep a big review's finished finder passes and take them again (keptPasses.ts); absent means neither. */
  keptPasses?: KeptPassSettings
  /** Give the passes that look for problems the lookup tools (lookups.ts). Absent means no pass has them. */
  lookups?: boolean
  /** The model the trace pass runs on; absent means the built-in `opus`, null means `model`. */
  traceModel?: string | null
  /** How long the trace pass may run; absent means the built-in time. */
  traceTimeoutMs?: number
  /** The model the tie-break pass runs on; absent means the built-in `opus`, null means `model`. */
  tiebreakModel?: string | null
  /** How long the tie-break pass may run; absent means the built-in time. */
  tiebreakTimeoutMs?: number
  /** The effort of every pass but the trace and the tie-break; absent means the built-in `medium`. */
  effort?: Effort
  /** The effort of the trace pass; absent means the built-in `medium`. */
  traceEffort?: Effort
  /** The effort of the trace that runs again before an approval; absent means the built-in `xhigh`. */
  approvalTraceEffort?: Effort
  /**
   * Whether this finished review would be approved: asked once, and only when the trace effort is below
   * `approvalTraceEffort`. A yes runs the second trace. Absent means the caller approves nothing, and no result says
   * anything about a second reading.
   */
  wouldApprove?: (look: ApprovalLook) => Promise<boolean>
  /**
   * The findings of this finished review that a request for changes could rest on: empty when none would be made.
   * Asked once, at the end, and only when something confirmed must be fixed; they get the second check. Absent means
   * the caller makes no request.
   */
  wouldRequest?: (look: ApprovalLook) => Promise<readonly AskingFinding[]>
  /** The effort of the tie-break pass; absent means the built-in `xhigh`. */
  tiebreakEffort?: Effort
  /** What happens to findings the lenses rated on both sides of the nit line; absent means a tie-break pass. */
  lensesDisagree?: LensesDisagree
  /**
   * What one review may spend in all, in US dollars, shared out between the passes (see budget.ts);
   * null for no budget: no pass is given `--max-budget-usd` and each keeps only its time limit.
   */
  totalBudgetUsd: number | null
  /**
   * Asked before each pass to be paid for, except the review's first, while the review has spent less than half of its
   * budget; a big review that keeps its passes asks however much it has spent. The new head's commit id when the pull
   * request's head moved on, null when it did not or could not be read. A commit id ends the review there with
   * `head-moved`, before any further pass is paid for. Absent means the head is never asked about.
   */
  headMoved?: () => Promise<string | null>
  /**
   * Asked before each pass after the first, whatever the review has spent: whether the pull request was closed without
   * merging, merged, or neither. `closed` ends the review there with `pull-request-closed`. `merged` lets it go on, with
   * no head check and without what only an approval needs: the second reading, the pass over documents and tests, and a
   * top-up set to `for_approval`. Absent, or a question that fails, counts as neither.
   */
  pullEnded?: () => Promise<PullEnd | null>
  /**
   * Called by a big review between its parts, before the pass across them and between its deep readings: it resolves
   * when the ordinary reviews that were waiting have run. No pass of this review is running meanwhile, and none of its
   * time limits or money is used. Absent means the review never gives way, and an ordinary review never calls it.
   */
  standAside?: () => Promise<void>
  lensTimeoutMs: number
  topupTimeoutMs: number
  crossTimeoutMs: number
  verifyTimeoutMs: number
  graceMs?: number
  /** The verifier is asked about at most this many findings above a nit, the most severe first; the rest stay blocking, unverified (REVISE). Null asks about them all. */
  maxVerifiedFindings: number | null
  /** The model every pass but the trace runs on (`--model`), an alias or a full name; null for the owner's own default. */
  model?: string | null
  /** The repository's `topup` setting; absent means `for_approval`. */
  topup?: TopupMode
  /**
   * Whether this review could end as an approval as far as the settings go (approvals on, the repository's
   * `approve = true`, posting, and the full-read guard on). Absent means yes.
   */
  approvalPossible?: boolean
  /**
   * The repository approves and posts (`approve = true`), with or without the full-read guard and whatever the owner's
   * switch says now: a big review then takes fewer kept passes (keptPasses.ts). Absent means yes.
   */
  approvingRepository?: boolean
  /**
   * The repository's `refuted_holds_approval`; absent means `lens`. Under `lens` the trace pass's candidates do not
   * count when the top-up decides whether an approval could follow, since the verifier may refute them and a refuted
   * trace candidate holds nothing.
   */
  refutedHoldsApproval?: RefutedHolds
  /**
   * The repository's `lowered_holds_approval`; absent means false. While false, only a lens's major or blocker stops the
   * top-up. While true, a minor the verifier lowers to a nit still holds the approval, so under `strict` any lens finding
   * above a nit stops it; in `balanced` and `lenient` a confirmed minor can be approved with comments, so it still runs.
   */
  loweredHoldsApproval?: boolean
  /**
   * The findings an earlier review of this pull request made (see earlierFindings.ts). When there are any, a follow-up
   * pass checks each one at this commit, and the ones it does not cite as fixed stay in this review's findings.
   */
  earlier?: readonly EarlierFinding[]
  /**
   * The findings the owner dismissed on this pull request, by fingerprint, each with when it was dismissed and the
   * severity and security flag it had. A finding of this review with one of them that the dismissal reaches does not hold
   * the approval: it is set aside in `dismissed`. One rated higher, or a security finding the dismissed one was not,
   * holds and is listed in `dismissedRaised`.
   */
  dismissed?: ReadonlyMap<string, DismissedFacts>
  /**
   * The earlier findings the owner dismissed, taken out of `earlier` (see `splitDismissedEarlier`). They are not asked
   * about; they are set aside in `dismissed` when this review did not report them again, on every path including an
   * early stop, so the record keeps them and undoing the dismissal makes them hold at the next review.
   */
  dismissedEarlier?: readonly DismissedFinding[]
  /**
   * The earlier findings one of the owner's notes set aside that the note still covers (see `splitNoteAsideEarlier`).
   * They are not asked about; they are set aside in `noteAside` when this review did not report them again.
   */
  noteAsideEarlier?: readonly NoteAsideFinding[]
  /** Called with the number of findings that held a part of a note; it was taken out of them first. */
  onNoteQuoted?: (findings: number) => void
  /** The owner's notes for this review; see `PanelNotes`. */
  notes?: PanelNotes
  /**
   * The repository's `read_docs_and_tests`; absent means on. When the full-read guard would hold an approval and every
   * file left unread is an ordinary documentation or test file, one small pass opens just those files (see docsAndTests.ts).
   */
  readDocsAndTests?: boolean
  /** How long that pass may run; absent means the built-in time. */
  readTimeoutMs?: number
  /**
   * The repository's `approval_mode`; absent means `balanced`, and a value that is not one of the three counts as
   * `strict` for the top-up. It decides whether the findings left would still allow an approval, so neither the top-up
   * nor the read pass is paid for in vain.
   */
  approvalMode?: ApprovalMode
}

/** The finished review as `wouldApprove` is given it, with the pull request's full text when the caller read it. */
export type ApprovalLook = {
  panel: PanelResult
  diff: string
  pullText?: { body: string; commitMessages: readonly string[] }
}

/**
 * The owner's notes about this repository together with the repository the review is of, so a note is never checked
 * against a repository nobody named. The trace and the four lenses are told the notes up front; no pass that judges
 * findings is, so a note never excuses a finding there. Absent or empty leaves every prompt as it was and takes no
 * step to set a finding aside. A note written for another repository never sets anything aside.
 */
export type PanelNotes = {
  list: readonly ShownNote[]
  /** The repository under review as `owner/name` in lower case. */
  repo: string
}

export const DEFAULT_PANEL_OPTIONS: PanelOptions = {
  totalBudgetUsd: null,
  lensTimeoutMs: DEFAULT_TIMEOUTS.lensMs,
  topupTimeoutMs: DEFAULT_TIMEOUTS.topupMs,
  crossTimeoutMs: DEFAULT_TIMEOUTS.crossMs,
  verifyTimeoutMs: DEFAULT_TIMEOUTS.verifyMs,
  maxVerifiedFindings: null,
  model: null,
}

export type PanelRequest = {
  /** A local clone that has the commit. */
  repoDir: string
  /** The commit to review: 40 hex digits. */
  commit: string
  title: string
  /** The pull request's description. */
  body: string
  /** The subject and body of each commit. */
  commitMessages: readonly string[]
  /** The description was cut by a size cap, so the intent lens did not get all of it. */
  bodyCut?: boolean
  /** A commit message was cut or left out by a size cap. */
  commitsCut?: boolean
  diff: string
  /** The diff was cut by a size cap or by git, so it is not the whole change. */
  diffTruncated?: boolean
  /** The paths git lists as changed (the new path of a rename). */
  changedFiles: readonly string[]
  /** A SHA-256 of the title and description above, kept in the record to tell later whether they were edited. */
  textHash?: string
  /**
   * The paths git lists as changed between an earlier commit and `commit`, both sides of a rename; null when it cannot
   * say. Without it a serious earlier finding is never cleared.
   */
  changedSince?: (from: string) => Promise<readonly string[] | null>
  /** The repository's `REVIEW.md` at the pull request's base commit; only the correctness lens is shown it. */
  reviewMd?: ReviewMd | null
  /**
   * The repository's own instruction files read at the default branch's tip. The trace, the correctness lens and the
   * intent lens are given their text as context; no pass that judges findings is, nor the security lens or the closer
   * look at risky files, and nothing in it can be cited or set a finding aside.
   */
  repoMemory?: RepoMemory | null
  signal?: AbortSignal
  /** Reads what the lookup tools answer from on GitHub; asked once, before the first pass, only when `lookups` is on. */
  lookupFacts?: () => Promise<LookupFacts>
}

export type PanelDeps = ReviewDeps & {
  /** The shuffle that hides which lens found what. */
  rng: Rng
  /** The hash of a pass's text and settings; without it no pass is kept. */
  hash?: (text: string) => string
}

export type PanelStage = 'workspace' | PassName

/**
 * A result never carries an exception. If removing the workspace fails after the passes finished,
 * the result is kept as it was and `cleanupWarning` says what was left behind.
 */
export type PanelReviewResult = (
  | {
      ok: true
      panel: PanelResult
      diff: string
      /** The pull request's text as read, before any size cap; the runner that read it sets it. */
      pullText?: { body: string; commitMessages: readonly string[] }
    }
  | { ok: false; failure: EngineFailure; stage: PanelStage }
) & {
  cleanupWarning?: string
  /** What every pass that ran used, in order, failed passes included; empty when no pass ran. */
  passUsage?: PassUsage[]
}

/** The lenses in the order they run; the trace and the top-up are not lenses of this list. */
const ALWAYS_ON_LENSES: readonly LensName[] = ['correctness', 'intent', 'security']
const RISK_LENS: LensName = 'scrutiny'
const LENSES: readonly LensName[] = [...ALWAYS_ON_LENSES, RISK_LENS]

/**
 * Failures that end the review even from an optional pass (the trace or the top-up): a stop the owner asked for, the outside-read tripwire, a
 * call to a tool outside the sandbox that was not refused, a prompt too big for any pass, and the limits that pause the whole service. Any other failure of an optional pass is soft.
 */
const HARD_OPTIONAL_FAILURES: ReadonlySet<FailureKind> = new Set([
  'aborted',
  'head-moved',
  'pull-request-closed',
  'outside-read',
  'forbidden-tool',
  'prompt-too-large',
  'usage-limit',
  'throttle',
  'admin-pause',
])

/**
 * Whether the findings that stand would still let a review approve, as far as what the read pass could change: under
 * `strict` any finding above a nit holds, otherwise only a major, a blocker or a finding of
 * the security lens does.
 * Only a guess to keep the pass from being paid for in vain; the publication policy decides for real.
 */
function findingsAllowApproval(blocking: readonly PanelFinding[], mode: ApprovalMode): boolean {
  if (mode === 'strict') return blocking.length === 0
  return blocking.every(
    (finding) =>
      finding.severity === 'minor' &&
      !weighsAsSecurity(finding.category, finding.lens, finding.severity),
  )
}

/** The most new findings the follow-up check is shown, most severe first. */
const MAX_NEW_SHOWN = 50

type Work = { finding: PanelFinding }

/** An unusable answer keeps its last characters in the failure's tail, so `prowlet log --failure` can show what was written. */
function withAnswerTail(failure: EngineFailure, answer: string): EngineFailure {
  return { ...failure, tail: answerTail(answer) }
}

function highest(a: Severity, b: Severity): Severity {
  return SEVERITIES.indexOf(a) >= SEVERITIES.indexOf(b) ? a : b
}

function idNumber(id: string): number {
  return Number(id.slice(1))
}

function shuffled<T>(items: readonly T[], rng: Rng): T[] {
  const out = [...items]
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.min(i, Math.floor(rng.next() * (i + 1)))
    const held = out[i] as T
    out[i] = out[j] as T
    out[j] = held
  }
  return out
}

/**
 * Whether a tie-break unit can already form, so the refuter's budget share leaves room for it: a finding is split
 * (its lens and the examiner are on both sides of the nit line), or two findings of different lenses overlap on a path
 * with one rated a nit by its lens and the other above a nit.
 */
function splitCanForm(findings: readonly PanelFinding[]): boolean {
  if (findings.some((finding) => finding.split)) return true
  return findings.some((a) =>
    findings.some(
      (b) =>
        a.lens !== b.lens &&
        a.path === b.path &&
        overlap(a, b) &&
        !isAboveNit(a.lensSeverity) &&
        isAboveNit(b.lensSeverity),
    ),
  )
}

/** One work item per finding. Nothing is merged: two findings that look alike are still verified one by one. */
function itemsOf(found: readonly { lens: LensName; findings: Finding[] }[]): Work[] {
  return found.flatMap(({ lens, findings }) =>
    findings.map((finding) => ({
      finding: {
        ...finding,
        lens,
        group: null,
        lensSeverity: finding.severity,
        examiner: null,
        verdict: 'unverified' as const,
        verifierReason: '',
        split: false,
        lowered: false,
        tiebreak: null,
      },
    })),
  )
}

/** The lens's severity and the examiner's are on different sides of the nit line. */
function isSplit(work: Work): boolean {
  const examiner = work.finding.examiner
  if (examiner === null) return false
  return isAboveNit(work.finding.lensSeverity) !== isAboveNit(examiner.severity)
}

function settle(work: Work): void {
  const examiner = work.finding.examiner
  work.finding.severity =
    examiner === null
      ? work.finding.lensSeverity
      : highest(work.finding.lensSeverity, examiner.severity)
  work.finding.split = isSplit(work)
}

/**
 * After every verdict: findings of different lenses on the same path with overlapping lines go in one
 * group. A group blocks when any member blocks and counts as dropped only when every member was
 * dropped. Sets `group` on each member. A group whose members' own lens severities fall on both
 * sides of the nit line is split, whatever the verifier did to the members (a nit the examiner rated
 * higher is verified and can be dropped too); it and its members are marked, and the gate lists it beside the surviving finding (it never stops the review), unless
 * the tie-break settled it (`settled` holds the ids of the findings in units it settled).
 */
function groupFindings(
  all: readonly PanelFinding[],
  blocking: ReadonlySet<PanelFinding>,
  dropped: ReadonlySet<PanelFinding>,
  settled: ReadonlySet<string> = new Set(),
): FindingGroup[] {
  const parent = all.map((_, i) => i)
  const root = (i: number): number => {
    let at = i
    while (parent[at] !== at) at = parent[at] as number
    return at
  }
  all.forEach((a, i) => {
    all.forEach((b, j) => {
      if (j <= i || a.lens === b.lens || a.path !== b.path || !overlap(a, b)) return
      parent[root(j)] = root(i)
    })
  })
  const byRoot = new Map<number, PanelFinding[]>()
  all.forEach((finding, i) => byRoot.set(root(i), [...(byRoot.get(root(i)) ?? []), finding]))
  const groups: FindingGroup[] = []
  for (const members of byRoot.values()) {
    if (members.length < 2) continue
    const ordered = [...members].sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)))
    const split =
      !ordered.some((member) => settled.has(member.id)) &&
      ordered.some((member) => !isAboveNit(member.lensSeverity)) &&
      ordered.some((member) => isAboveNit(member.lensSeverity))
    if (split) for (const member of ordered) member.split = true
    groups.push({
      id: '',
      path: ordered[0]?.path ?? '',
      members: ordered.map((member) => member.id),
      status: ordered.some((member) => blocking.has(member))
        ? 'blocking'
        : ordered.every((member) => dropped.has(member))
          ? 'dropped'
          : 'clear',
      split,
    })
  }
  groups.sort(
    (a, b) => Number((a.members[0] ?? 'F0').slice(1)) - Number((b.members[0] ?? 'F0').slice(1)),
  )
  groups.forEach((group, index) => {
    group.id = `G${index + 1}`
    for (const member of all) if (group.members.includes(member.id)) member.group = group.id
  })
  return groups
}

/** Findings the tie-break is asked about together: a split group, or a blocking finding whose lens and examiner split. */
type SplitUnit = { id: string; path: string; members: PanelFinding[] }

function splitUnits(
  all: readonly PanelFinding[],
  groups: readonly FindingGroup[],
  blocking: ReadonlySet<PanelFinding>,
): SplitUnit[] {
  const units: SplitUnit[] = []
  for (const group of groups) {
    if (!group.split) continue
    units.push({
      id: group.id,
      path: group.path,
      members: all.filter((finding) => group.members.includes(finding.id)),
    })
  }
  for (const finding of all) {
    const inSplitGroup = groups.some((group) => group.split && group.id === finding.group)
    if (finding.split && blocking.has(finding) && !inSplitGroup) {
      units.push({ id: finding.id, path: finding.path, members: [finding] })
    }
  }
  return units
}

/** A member the refuter let stand: it confirmed it, or left it above a nit unverified (over the cap, or its word was unfounded). */
const letStand = (member: PanelFinding): boolean =>
  member.verdict === 'confirmed' || (isAboveNit(member.severity) && member.verdict === 'unverified')

/**
 * Applies the severity the tie-break settled on a unit, and says whether the unit is settled. A member the refuter
 * dropped stays dropped. Settled as a nit, every other member becomes a nit marked `lowered`, which holds an approval only where the repository sets `lowered_holds_approval = true` (the default is false).
 * Settled above a nit, only the members the refuter let stand take that severity (and block); a nit nobody verified
 * stays a nit. A unit with no member let stand has nothing verified to stand on, so it is not settled and stays split.
 */
function applySettlement(unit: SplitUnit, severity: Severity, reason: string): boolean {
  const aboveNit = isAboveNit(severity)
  if (aboveNit && !unit.members.some(letStand)) return false
  for (const member of unit.members) {
    member.split = false
    member.tiebreak = { severity, reason }
    const dropped =
      isAboveNit(member.severity) && (member.verdict === 'refuted' || member.verdict === 'unsure')
    if (dropped) continue
    if (aboveNit) {
      if (!letStand(member)) continue
      member.severity = severity
      member.lowered = false
    } else {
      member.severity = severity
      member.lowered = true
    }
  }
  return true
}

/**
 * Whether the second reading reported what the first already did: the same file, category and title, no more severe,
 * on the same or overlapping lines (or both without one), and the first one still standing. One it rates higher, or that
 * the first had refuted or lowered, is checked afresh.
 */
function repeats(finding: Finding, earlier: readonly PanelFinding[]): boolean {
  const key = fingerprintOf(finding.path, finding.category, finding.title)
  return earlier.some(
    (one) =>
      one.verdict !== 'refuted' &&
      !one.lowered &&
      fingerprintOf(one.path, one.category, one.title) === key &&
      ((one.line === null && finding.line === null) || overlap(one, finding)) &&
      SEVERITIES.indexOf(one.severity) >= SEVERITIES.indexOf(finding.severity),
  )
}

/**
 * Failures that end the review even from the second reading: a stop, a pass that broke out of its sandbox, and Claude
 * turning the seat away (a usage limit, a throttle, an administrator's pause), which puts the job back as for any pass.
 */
const HARD_SECOND_READING_FAILURES: ReadonlySet<FailureKind> = new Set([
  'aborted',
  'pull-request-closed',
  'outside-read',
  'forbidden-tool',
  'usage-limit',
  'throttle',
  'admin-pause',
])

/** The lookup calls of one pass and its slips, as fields its records carry only when it made any. */
function lookupCount(calls: readonly ToolCall[]): { lookups?: number; slips?: number } {
  const lookups = calls.filter((call) => call.lookup === true).length
  const slips = calls.filter((call) => call.slip === true).length
  return { ...(lookups === 0 ? {} : { lookups }), ...(slips === 0 ? {} : { slips }) }
}

/** The tools a run was refused, by label; nothing when it was refused none. */
function refusedNames(toolCalls: readonly ToolCall[]): { refusedTools?: string[] } {
  const names = toolCalls
    .filter((call) => call.forbidden === true && call.ok === false)
    .map((call) => toolLabel(call.tool))
  return names.length === 0 ? {} : { refusedTools: [...new Set(names)] }
}

/** The lenses' own cost, Reads and findings, for the record. */
function readCount(calls: readonly ToolCall[]): number {
  return calls.filter((call) => call.tool === 'Read').length
}

function emptyCoverage(changedPaths: readonly string[], diff: ParsedDiff): Coverage {
  return computeCoverage({ changedPaths, diff, toolCalls: [], root: '' })
}

export async function runPanel(
  deps: PanelDeps,
  request: PanelRequest,
  options: PanelOptions = DEFAULT_PANEL_OPTIONS,
): Promise<PanelReviewResult> {
  if (!COMMIT.test(request.commit)) {
    return {
      ok: false,
      stage: 'workspace',
      failure: { kind: 'checkout-failed', detail: 'the commit is not 40 hex digits' },
    }
  }
  const diff = parseDiff(request.diff)
  const listed = emptyCoverage(request.changedFiles, diff)
  const gateFacts = {
    diffTruncated: request.diffTruncated === true || diff.incomplete,
    fileListMismatch: listed.unparsed.length > 0 || listed.unlisted.length > 0,
    changedFiles: request.changedFiles.length,
  }
  // A rename out of a risk path is still a change to that path: classify the old side too.
  const classified = new Set(request.changedFiles)
  for (const file of diff.files) if (file.oldPath !== null) classified.add(file.oldPath)
  const risk = riskFiles([...classified])

  if (gateFacts.diffTruncated || gateFacts.fileListMismatch || request.changedFiles.length === 0) {
    const earlier = options.earlier ?? []
    const names: LensName[] = earlier.length > 0 ? [...LENSES, 'followup'] : [...LENSES]
    const lenses: LensRecord[] = names.map((lens) => ({
      lens,
      ran: false,
      why: 'stopped before any pass',
    }))
    // No pass ran, so nothing was cleared: every earlier finding stays open, and the record this review leaves holds it.
    const settled = settleEarlier({ earlier, answers: null, founded: () => false })
    const carried = carryEarlier(settled, { blocking: [], dropped: [], nits: [] })
    return {
      ok: true,
      diff: request.diff,
      panel: makePanelResult({
        ...gateFacts,
        head: request.commit,
        ...(request.textHash === undefined ? {} : { textHash: request.textHash }),
        blocking: carried.blocking,
        nits: carried.nits,
        dropped: carried.dropped,
        groups: [],
        coverage: listed,
        riskFiles: risk,
        lenses,
        unsureOnSerious: 0,
        verifierUnread: 0,
        forbiddenRefused: 0,
        passRecords: [],
        passes: 0,
        costUsd: 0,
        signals: NO_SIGNALS,
        ...(settled.entries.length === 0 ? {} : { earlier: { entries: settled.entries } }),
        ...((options.dismissedEarlier ?? []).length === 0
          ? {}
          : { dismissed: [...(options.dismissedEarlier ?? [])] }),
        ...((options.noteAsideEarlier ?? []).length === 0
          ? {}
          : { noteAside: [...(options.noteAsideEarlier ?? [])] }),
      }),
    }
  }

  const passUsage: PassUsage[] = []
  const result = await withCheckout(deps, request, (root, realRoot) =>
    runPasses(deps, request, options, root, realRoot, diff, risk, gateFacts, passUsage),
  )
  return passUsage.length === 0 ? result : { ...result, passUsage }
}

type GateFacts = {
  diffTruncated: boolean
  fileListMismatch: boolean
  changedFiles: number
}

/**
 * The owner's notes setting findings aside in one review: the findings this review cites a note on, and the ones an
 * earlier review's note set aside that this review did not report again. A carried one holds again (goes back to the
 * list it came from) when this review has a security finding on the same path or the note no longer covers it.
 */
function noteStep(
  { list: notes, repo }: PanelNotes,
  lists: ReviewLists,
  all: readonly PanelFinding[],
  groups: readonly FindingGroup[],
  options: PanelOptions,
  dismissedAside: readonly { finding: PanelFinding }[],
): ReturnType<typeof setAsideByNotes> & { carried: NoteAsideFinding[] } {
  const byNotes = setAsideByNotes({
    lists,
    all,
    groups,
    notes,
    repo,
    loweredHoldsApproval: options.loweredHoldsApproval,
  })
  const unmet = unmetDismissedEarlier(
    options.noteAsideEarlier ?? [],
    byNotes.lists,
    [...dismissedAside, ...byNotes.aside].map(({ finding }) => ({ finding })),
  )
  const checked = holdAgainBySecurity(unmet, {
    findings: [...all, ...byNotes.lists.blocking, ...byNotes.lists.dropped, ...byNotes.lists.nits],
    groups,
    notes,
    repo,
  })
  const holding = (held: NoteAsideFinding['held']): PanelFinding[] =>
    checked.again.filter((one) => one.held === held).map((one) => one.finding)
  return {
    ...byNotes,
    lists: {
      blocking: [...byNotes.lists.blocking, ...holding('blocking')],
      dropped: [...byNotes.lists.dropped, ...holding('dropped')],
      nits: [...byNotes.lists.nits, ...holding('nit')],
    },
    carried: checked.stands,
  }
}

async function runPasses(
  deps: PanelDeps,
  request: PanelRequest,
  options: PanelOptions,
  root: string,
  realRoot: string | undefined,
  diff: ParsedDiff,
  risk: ReturnType<typeof riskFiles>,
  gateFacts: GateFacts,
  passUsage: PassUsage[],
): Promise<PanelReviewResult> {
  const located = await locateClaude(deps, root)
  if (!located.ok) return { ok: false, stage: 'correctness', failure: located.failure }
  const claudeFile = located.value
  // The checkout as the lenses see it: a link was removed by the sanitizer and a submodule is a folder,
  // so a changed path that is missing here is not a file a Read can open.
  const regularFiles = new Map<string, string>()
  for (const entry of await deps.workspace.list(root)) {
    if (entry.kind === 'file') regularFiles.set(comparablePath(entry.path), entry.path)
  }
  // Two paths in the commit's tree that differ only in case or Unicode form are one file on macOS,
  // holding whichever twin git wrote last, so a Read or a fact about a changed path may be about the
  // other twin. A changed path with a twin is therefore not a file the review can vouch for, on any
  // system: on Linux, where both exist, coverage compares paths in NFC form and cannot tell
  // Unicode-form twins apart; case twins follow the same rule so a verdict does not depend on the system.
  const treePaths = await deps.workspace.treePaths(root)
  // A tree that lists nothing while the folder holds files means the index is gone; the twin check
  // would then pass everything.
  if (treePaths.length === 0 && regularFiles.size > 0) throw new Error('the tree listing is empty')
  const inCommit = new Set(treePaths.map(comparablePath))
  const byFold = new Map<string, Set<string>>()
  for (const path of treePaths) {
    const fold = foldName(path)
    byFold.set(fold, (byFold.get(fold) ?? new Set<string>()).add(path))
  }
  const hasTwin = (path: string): boolean => {
    return (byFold.get(foldName(path))?.size ?? 0) > 1
  }
  for (const path of request.changedFiles) {
    if (hasTwin(path)) regularFiles.delete(comparablePath(path))
  }
  // A file git shows no content for (no hunks, no Binary line: a rename at 100% or a mode change alone)
  // may still be a binary or an executable, which only the checkout can say.
  const binaryByContent = new Set<string>()
  const executable = new Set<string>()
  for (const path of request.changedFiles) {
    const key = comparablePath(path)
    const file = findDiffFile(diff, path)
    const listed = regularFiles.get(key)
    if (
      file === undefined ||
      listed === undefined ||
      file.status === 'deleted' ||
      file.binary ||
      file.hunks.length > 0
    )
      continue
    const facts = await deps.workspace.fileFacts(root, listed)
    if (!facts.regular) regularFiles.delete(key)
    if (facts.hasNul) binaryByContent.add(key)
    if (facts.executable) executable.add(key)
  }

  const big = bigRunOf(
    options.big,
    options.totalBudgetUsd,
    request.diff,
    request.changedFiles,
    diff,
  )
  if (big !== null) {
    options = { ...options, totalBudgetUsd: big.totalUsd }
    // The text is read before anything is paid for: what the scan cannot read whole could never be posted.
    // A match does not stop the review here.
    const scan = scanPreTrust({
      title: request.title,
      body: request.body,
      commitMessages: [...request.commitMessages],
      diff: request.diff,
      inSlices: true,
    })
    const limits = scan.signals.filter((signal) => signal.kind === 'limit')
    if (limits.length > 0) {
      // More matches than it keeps is its own reason: the pull request is not too big.
      const { failure } = limits.every((signal) => signal.code === 'signal-limit')
        ? fail('scan-overflow', 'the safety scan found more matches than it can list')
        : fail(
            'too-big',
            'the text of this large pull request could not be scanned whole for hidden or steering text',
          )
      return { ok: false, stage: 'correctness', failure }
    }
  }
  const lensesDisagree = options.lensesDisagree ?? DEFAULT_REVIEW_SETTINGS.lensesDisagree
  const earlier = options.earlier ?? []
  const asked = askedOf(earlier)
  const fu: PassName[] = asked.length > 0 ? ['followup'] : []
  // With the tie-break on, its share is held back from every pass that runs before it.
  const tb: PassName[] = lensesDisagree === 'tiebreak' ? ['tiebreak'] : []
  let spentUsd = 0
  let forbiddenRefused = 0
  let signals: TextSignals = NO_SIGNALS
  /** The second reading before an approval has begun: what fails from here on is told as its failure. */
  let rereading = false
  /** The findings the refuter was asked about whose answer did not count. */
  const unjudged = new Set<PanelFinding>()
  const passRecords: PassRecord[] = []
  const coverageCalls: ToolCall[] = []
  let followupOpened: ReadonlySet<string> = new Set()
  /** Some pass that the review went on without stopped at its budget. */
  let overBudget = false
  // The second try of the follow-up check answered these findings from its own Reads.
  let openedByFinding: ReadonlyMap<string, ReadonlySet<string>> = new Map()
  // The checkout may be reached through a link, and Claude Code reports paths by the real folder.
  const spellings = realRoot === undefined ? root : [root, realRoot]

  // Read and written once, before the first pass. Without it the review runs as it would with the tools off.
  let lookupDir: string | null = null
  const program = deps.lookupProgram
  if (
    options.lookups === true &&
    program !== undefined &&
    request.lookupFacts !== undefined &&
    deps.workspace.shareWithLookups !== undefined
  ) {
    try {
      const facts = await request.lookupFacts()
      lookupDir = await deps.workspace.shareWithLookups(root, request.repoDir, facts)
    } catch {
      // the tools only add to a review: none is better than no review
    }
  }

  // What was last asked about the end, good until a pass or a gap has gone by: one read for everything asked between.
  let lastEnd: { ended: PullEnd | null } | null = null
  /** How the pull request ended, as far as it can be told; a question that fails is a pull request still open. */
  const endedNow = async (): Promise<PullEnd | null> => {
    if (lastEnd !== null) return lastEnd.ended
    let ended: PullEnd | null = null
    try {
      ended = (await options.pullEnded?.()) ?? null
    } catch {
      // still open
    }
    lastEnd = { ended }
    return ended
  }
  const mergedNow = async (): Promise<boolean> => (await endedNow()) === 'merged'
  const keeper: PassKeeper | null =
    big === null || options.keptPasses === undefined || deps.hash === undefined
      ? null
      : createPassKeeper({
          settings: options.keptPasses,
          hash: deps.hash,
          commit: request.commit,
          changedSince: request.changedSince,
          roots: typeof spellings === 'string' ? [spellings] : spellings,
          diff,
          inCommit,
          approving: options.approvingRepository !== false,
        })
  /** How many passes were taken from an earlier review: they cost this one nothing. */
  let takenPasses = 0

  /** What a pass would be sent, and what tells it from another. */
  function askOf(
    pass: PassName,
    prompt: string,
    model: string | null,
    effort: Effort,
    noTools: boolean,
    again: Again,
  ) {
    const tools = lookupDir === null || noTools ? [] : passTools(pass)
    const lookups =
      lookupDir === null || program === undefined || tools.length === 0
        ? undefined
        : { program, runDir: lookupDir, tools, history: passHistory(pass) }
    const after = lookups === undefined ? '' : lookupBlock(tools)
    const ask = {
      pass,
      same: `${again.same ?? prompt}${after}`,
      model,
      effort,
      tools: noTools ? [] : ['Read', 'Grep', 'Glob', ...(lookups?.tools ?? [])],
      ...(again.usable === undefined ? {} : { usable: again.usable }),
    }
    return { lookups, sent: `${prompt}${after}`, ask }
  }

  async function run(
    pass: PassName,
    prompt: string,
    timeoutMs: number,
    ahead: PassName[],
    model: string | null = options.model ?? null,
    effort: Effort = options.effort ?? DEFAULT_REVIEW_SETTINGS.effort,
    noTools = false,
    again: Again = {},
  ): Promise<
    | {
        ok: true
        value: StreamRun
        chargedUsd: number
        /** A finder pass of a big review: how to keep it once its answer is read, or what restores a kept one. */
        kept?: KeptHandle
      }
    | {
        ok: false
        failure: EngineFailure
        /** What the failed pass itself is charged: its reported cost, else its whole share. */
        chargedUsd: number
        forbiddenRefused: number
        record: PassRecord
      }
  > {
    const total = options.totalBudgetUsd
    const { lookups, sent, ask } = askOf(pass, prompt, model, effort, noTools, again)
    const taken: TakenPass | null =
      keeper === null || request.signal?.aborted === true
        ? null
        : again.taken === undefined
          ? await keeper.take(ask)
          : again.taken
    if (taken !== null) {
      takenPasses++
      passRecords.push({
        pass,
        costUsd: 0,
        readCalls: readCount(taken.toolCalls),
        ...lookupCount(taken.toolCalls),
        forbiddenRefused: 0,
        outsideRefused: 0,
        kept: true,
      })
      return {
        ok: true,
        value: {
          text: taken.text,
          costUsd: 0,
          usage: NO_USAGE,
          toolCalls: taken.toolCalls,
          forbiddenRefused: 0,
        },
        chargedUsd: 0,
        kept: {
          taken: true,
          restore: taken.restore,
          earlier: taken.earlier,
          createdAt: taken.createdAt,
        },
      }
    }
    // Between passes a review stops when its pull request was closed, whatever it has spent, and when the head of one
    // still open moved on: always when it keeps its passes, for nothing is lost by stopping, else only while it has
    // spent less than half of its budget. Nothing has been started for this pass, so
    // there is nothing to end and nothing more to pay.
    if (passUsage.length + takenPasses > 0 && request.signal?.aborted !== true) {
      const ended = await endedNow()
      let stop: { kind: 'pull-request-closed' | 'head-moved'; detail: string } | null =
        ended === 'closed'
          ? { kind: 'pull-request-closed', detail: 'the pull request was closed during the review' }
          : null
      if (
        ended === null &&
        options.headMoved !== undefined &&
        (keeper !== null ||
          !halfSpent({
            totalUsd: total,
            spentUsd,
            ran: passUsage.map((used) => used.pass),
            ahead,
          }))
      ) {
        let moved: string | null = null
        try {
          moved = await options.headMoved()
        } catch {
          // a head that cannot be read is a head that did not move
        }
        if (moved !== null) {
          stop = { kind: 'head-moved', detail: 'the pull request moved on during the review' }
        }
      }
      if (stop !== null) {
        return {
          ok: false,
          failure: { ...stop, ...(spentUsd > 0 ? { spentUsd } : {}) },
          chargedUsd: 0,
          forbiddenRefused: 0,
          record: { pass, costUsd: 0, readCalls: 0, forbiddenRefused: 0, outsideRefused: 0 },
        }
      }
    }
    lastEnd = null
    // A part of a big review shares out its own money, not the whole review's.
    const scope = big?.scope ?? null
    const budgetUsd =
      scope !== null
        ? passBudgetUsd({
            totalUsd: scope.totalUsd,
            spentUsd: spentUsd - scope.startSpent,
            ahead,
          })
        : total === null
          ? null
          : passBudgetUsd({ totalUsd: total, spentUsd, ahead })
    const ran = await runPass(
      deps,
      claudeFile,
      root,
      {
        prompt: sent,
        budgetUsd,
        timeoutMs,
        model,
        effort,
        ...(noTools ? { noTools } : {}),
        ...(lookups === undefined ? {} : { lookups }),
      },
      {
        ...(options.graceMs === undefined ? {} : { graceMs: options.graceMs }),
        ...(realRoot === undefined ? {} : { realRoot }),
      },
      request.signal,
    )
    // The tripwire, for every kind of pass and for a pass that failed after its calls (a time limit, a stream
    // over the cap, an engine error): a call that worked on a path outside the checkout ends the review, with no
    // retry and a fixed reason. A stop the owner asked for is left as it is: the review runs again from nothing.
    // Whatever the failure, it keeps what the review had spent on the seat (the earlier passes' cost and its own),
    // and the calls are removed before it goes any further.
    if (!ran.ok) {
      const { toolCalls, ...failure } = ran.failure
      // Every pass that ran is recorded; one cut off before claude reported has no figures.
      passUsage.push({
        pass,
        usage: failure.usage ?? NO_USAGE,
        ...lookupCount(toolCalls ?? []),
      })
      const charged = spentUsd + (failure.spentUsd ?? 0)
      const outsideCalls = outsideTouches(toolCalls ?? [], spellings)
      const reported = failure.spentUsd
      const ownUsd =
        reported !== undefined && Number.isFinite(reported) && reported >= 0
          ? reported
          : (budgetUsd ?? 0)
      const refused = (toolCalls ?? []).filter(
        (call) => call.forbidden === true && call.ok === false,
      ).length
      const record: PassRecord = {
        pass,
        costUsd: ownUsd,
        readCalls: readCount(toolCalls ?? []),
        ...lookupCount(toolCalls ?? []),
        forbiddenRefused: refused,
        ...refusedNames(toolCalls ?? []),
        outsideRefused: outsideCalls.refused,
      }
      const extra = { chargedUsd: ownUsd, forbiddenRefused: refused, record }
      if (failure.kind !== 'aborted' && outsideCalls.succeeded > 0) {
        const tripped = fail('outside-read', OUTSIDE_READ_DETAIL)
        if (charged > 0) tripped.failure.spentUsd = charged
        return { ...tripped, ...extra }
      }
      // A call outside the sandbox's tools that was not refused (or whose result never arrived) is a breach whatever
      // else went wrong with the pass: the stream is only judged for it when it parses whole.
      if (
        failure.kind !== 'aborted' &&
        (toolCalls ?? []).some((call) => call.forbidden === true && call.ok !== false)
      ) {
        const breached = fail('forbidden-tool', FORBIDDEN_UNREFUSED_DETAIL)
        if (charged > 0) breached.failure.spentUsd = charged
        return { ...breached, ...extra }
      }
      return {
        ok: false,
        failure: charged > 0 ? { ...failure, spentUsd: charged } : failure,
        ...extra,
      }
    }
    // A cost that is missing, negative or not finite is not believed: the pass is taken to have spent
    // its whole share, so the pool left for later passes can only shrink.
    const reported = ran.value.costUsd
    const costUsd =
      reported !== null && Number.isFinite(reported) && reported >= 0 ? reported : (budgetUsd ?? 0)
    passUsage.push({ pass, usage: ran.value.usage, ...lookupCount(ran.value.toolCalls) })
    const outside = outsideTouches(ran.value.toolCalls, spellings)
    if (outside.succeeded > 0) {
      const tripped = fail('outside-read', OUTSIDE_READ_DETAIL)
      if (spentUsd + costUsd > 0) tripped.failure.spentUsd = spentUsd + costUsd
      const record: PassRecord = {
        pass,
        costUsd,
        readCalls: readCount(ran.value.toolCalls),
        ...lookupCount(ran.value.toolCalls),
        forbiddenRefused: ran.value.forbiddenRefused,
        ...refusedNames(ran.value.toolCalls),
        outsideRefused: outside.refused,
      }
      return {
        ...tripped,
        chargedUsd: costUsd,
        forbiddenRefused: ran.value.forbiddenRefused,
        record,
      }
    }
    spentUsd += costUsd
    forbiddenRefused += ran.value.forbiddenRefused
    passRecords.push({
      pass,
      costUsd,
      readCalls: readCount(ran.value.toolCalls),
      ...lookupCount(ran.value.toolCalls),
      forbiddenRefused: ran.value.forbiddenRefused,
      ...refusedNames(ran.value.toolCalls),
      outsideRefused: outside.refused,
    })
    const done = ran.value
    return {
      ok: true,
      value: done,
      chargedUsd: costUsd,
      ...(keeper === null
        ? {}
        : {
            kept: {
              taken: false as const,
              save: (content: Parameters<PassKeeper['save']>[1], since?: number) =>
                keeper.save(
                  ask,
                  content,
                  {
                    toolCalls: done.toolCalls,
                    forbiddenRefused: done.forbiddenRefused + outside.refused,
                  },
                  since,
                ),
            },
          }),
    }
  }

  type OkRun = Extract<Awaited<ReturnType<typeof run>>, { ok: true }>
  type FailedRun = Extract<Awaited<ReturnType<typeof run>>, { ok: false }>
  /** How many passes of this review were asked again. */
  let askedAgain = 0
  /**
   * A pass the review cannot do without, with its answer read. One that ended normally but whose answer cannot be read
   * is run once more on the same prompt, and only that run is judged: `chargedUsd` and `readCalls` are both runs'.
   * Anything else that ended either run is returned as it is, so a safety failure is never asked again. A big review
   * and the second reading before an approval go on without a pass, so neither asks again. With no money left for a
   * second run, one that stops at its cap or one whose prompt is too large, the first answer stands and the review fails
   * on it.
   */
  async function readPass<A>(
    pass: PassName,
    prompt: string,
    timeoutMs: number,
    ahead: PassName[],
    parse: (text: string) => Result<A>,
  ): Promise<
    | { ok: true; ran: OkRun; answer: Result<A>; chargedUsd: number; readCalls: number }
    | { ok: false; ran: FailedRun }
  > {
    const ran = await run(pass, prompt, timeoutMs, ahead)
    if (!ran.ok) return { ok: false, ran }
    const first = {
      ok: true as const,
      ran,
      answer: parse(ran.value.text),
      chargedUsd: ran.chargedUsd,
      readCalls: readCount(ran.value.toolCalls),
    }
    const total = options.totalBudgetUsd
    if (
      first.answer.ok ||
      big !== null ||
      rereading ||
      askedAgain >= MAX_PASSES_ASKED_AGAIN ||
      (total !== null && total - spentUsd < MIN_PASS_BUDGET_USD)
    ) {
      return first
    }
    askedAgain++
    const at = passUsage.length
    const second = await run(pass, askAgainPrompt(prompt), timeoutMs, ahead)
    const used = passUsage[at]
    if (used !== undefined) passUsage[at] = { ...used, askedAgain: true }
    if (!second.ok) {
      // Too large is said of the longer second prompt alone, and would end the job for good.
      const none = second.failure.kind === 'budget' || second.failure.kind === 'prompt-too-large'
      return none ? first : { ok: false, ran: second }
    }
    return {
      ok: true,
      ran: second,
      answer: parse(second.value.text),
      chargedUsd: first.chargedUsd + second.chargedUsd,
      readCalls: first.readCalls + readCount(second.value.toolCalls),
    }
  }

  /**
   * An optional pass (the top-up, the follow-up check, the tie-break): a hard failure ends the review, any other failure
   * or an unusable answer is charged, recorded as not finished and returns null, and a usable answer comes back with
   * its run.
   */
  async function optionalPass<A>(
    name: 'top-up' | 'followup' | 'tiebreak',
    prompt: string,
    timeoutMs: number,
    ahead: PassName[],
    parse: (text: string) => Result<A>,
    model?: string | null,
    effort?: Effort,
    noteUnfinished = true,
    /** A failure that would end the review, but ends only this pass. */
    endsItself?: FailureKind,
  ): Promise<
    | { stop: PanelReviewResult }
    | { ran: Extract<Awaited<ReturnType<typeof run>>, { ok: true }>; answer: A }
    | null
  > {
    const ran = await run(name, prompt, timeoutMs, ahead, model, effort)
    if (
      !ran.ok &&
      HARD_OPTIONAL_FAILURES.has(ran.failure.kind) &&
      ran.failure.kind !== endsItself
    ) {
      return { stop: { ok: false, stage: name, failure: ran.failure } }
    }
    const answer = ran.ok ? parse(ran.value.text) : null
    if (ran.ok && answer?.ok) return { ran, answer: answer.value }
    // What the pass cost is still charged, and a forbidden call it made and was refused still counts.
    if (!ran.ok) {
      if (ran.failure.kind === 'budget') overBudget = true
      spentUsd += ran.chargedUsd
      forbiddenRefused += ran.forbiddenRefused
      passRecords.push(ran.record)
    }
    if (noteUnfinished) lensRecords.push({ lens: name, ran: false, why: 'did not finish' })
    return null
  }

  const coverageOf = (toolCalls: readonly ToolCall[]): Coverage =>
    computeCoverage({
      changedPaths: big?.paths ?? request.changedFiles,
      diff: big?.diff ?? diff,
      toolCalls,
      root: spellings,
      regularFiles: new Set(regularFiles.keys()),
      binaryByContent,
      executable,
    })
  const input = { title: request.title, diff: request.diff }
  // The files a Read can open: the lenses are told to open each of them.
  const paths = coverageOf([])
    .required.filter((file) => file.unreadable === undefined)
    .map((file) => file.path)
  // A big pull request has its own finders (bigReview.ts), so none of the three steps below runs for it.
  const lensesToRun: LensName[] =
    big !== null ? [] : risk.length > 0 ? [...LENSES] : [...ALWAYS_ON_LENSES]
  const lensRecords: LensRecord[] = []
  const found: { lens: LensName; findings: Finding[] }[] = []
  /** The trace or a list of the top-up lost a finding, or its answer could not be used: no approval rests on that. */
  let readingLost = false
  const authorText = {
    ...input,
    paths,
    body: request.body,
    commitMessages: request.commitMessages,
    bodyCut: request.bodyCut === true,
    commitsCut: request.commitsCut === true,
  }

  const memoryText = request.repoMemory?.files ?? []
  const noteFacts = (options.notes?.list ?? []).map((n) => ({ id: n.id, fact: n.fact }))
  const knownBefore = new Set([
    ...(options.dismissed?.keys() ?? []),
    ...(options.earlier ?? []).map((one) => one.key),
    ...(options.noteAsideEarlier ?? []).map(({ finding: f }) =>
      fingerprintOf(f.path, f.category, f.title),
    ),
  ])
  const withoutNotes = createNoteGuard(
    noteFacts.map((n) => n.fact),
    [request.diff, request.title, request.body, ...request.commitMessages],
    (finding) => knownBefore.has(fingerprintOf(finding.path, finding.category, finding.title)),
  )
  /** A finder's findings, with any note they repeated taken out (the notes are private to the owner). */
  const keepNotesPrivate = (findings: readonly Finding[]): Finding[] => {
    // With no notes there is nothing to cite: whatever a finder wrote in `note` is dropped.
    if (noteFacts.length === 0) return findings.map((finding) => withoutNote(finding) as Finding)
    const cleaned = withoutNotes(findings)
    if (cleaned.changed > 0) options.onNoteQuoted?.(cleaned.changed)
    return cleaned.findings
  }

  const traceModel =
    options.traceModel === undefined
      ? DEFAULT_REVIEW_SETTINGS.traceModel
      : (options.traceModel ?? options.model ?? null)
  const traceEffort = options.traceEffort ?? DEFAULT_REVIEW_SETTINGS.traceEffort
  const approvalEffort = options.approvalTraceEffort ?? DEFAULT_REVIEW_SETTINGS.approvalTraceEffort
  const traceIsDeep = !isLighterEffort(traceEffort, approvalEffort)
  /** The effort of a reading an approval rests on: never below that of the first trace. */
  const deepEffort = traceIsDeep ? traceEffort : approvalEffort
  const wholeTrace = (): string =>
    tracePrompt({ ...authorText, notes: noteFacts, repoMemory: memoryText })
  const traceRun = (
    pass: 'trace' | 'deep-trace',
    prompt: string,
    ahead: PassName[],
    effort: Effort,
  ) =>
    run(pass, prompt, options.traceTimeoutMs ?? DEFAULT_TIMEOUTS.traceMs, ahead, traceModel, effort)

  // The trace goes first and alone: no lens is shown what it found, so the lenses stay independent. What it
  // reads counts like a lens's Reads, and its candidates join the lenses' findings afterwards. When it fails in
  // an ordinary way the review goes on without it and the lens record says so.
  if (options.trace !== false && big === null) {
    const ran = await traceRun(
      'trace',
      wholeTrace(),
      ['trace', ...lensesToRun, ...fu, 'cross', 'verifier', ...tb],
      traceEffort,
    )
    if (!ran.ok && HARD_OPTIONAL_FAILURES.has(ran.failure.kind)) {
      return { ok: false, stage: 'trace', failure: ran.failure }
    }
    const answer = ran.ok
      ? parseFindingsKeeping(ran.value.text, diff, { pass: 'reviewer', lens: 'trace' }, inCommit)
      : null
    if (ran.ok && answer?.ok) {
      signals = addSignals(signals, answer.value.signals)
      // a pass that lost a finding proves no file read: what it opened is opened again, as after one that did not finish
      if (answer.leftOut === undefined) coverageCalls.push(...ran.value.toolCalls)
      else readingLost = true
      const traced = keepNotesPrivate(answer.value.findings)
      found.push({ lens: 'trace', findings: traced })
      lensRecords.push({
        lens: 'trace',
        ran: true,
        findings: traced.length,
        costUsd: ran.chargedUsd,
        readCalls: readCount(ran.value.toolCalls),
        ...(answer.leftOut === undefined ? {} : { leftOut: answer.leftOut }),
      })
    } else {
      if (!ran.ok) {
        spentUsd += ran.chargedUsd
        forbiddenRefused += ran.forbiddenRefused
        passRecords.push(ran.record)
      }
      readingLost ||= answer?.ok === false
      lensRecords.push({
        lens: 'trace',
        ran: false,
        why: 'did not finish',
        ...(answer === null || answer.ok ? {} : { unusable: answer.unusable }),
      })
    }
  }

  for (const [index, lens] of lensesToRun.entries()) {
    const prompt =
      lens === 'correctness'
        ? reviewerPrompt({
            ...input,
            paths,
            reviewMd: request.reviewMd ?? null,
            notes: noteFacts,
            repoMemory: memoryText,
          })
        : lens === 'intent'
          ? intentPrompt({ ...authorText, notes: noteFacts, repoMemory: memoryText })
          : lens === 'security'
            ? securityPrompt({ ...input, paths, notes: noteFacts })
            : scrutinyPrompt(input, risk, noteFacts)
    const ahead: PassName[] = [...lensesToRun.slice(index), ...fu, 'cross', 'verifier', ...tb]
    const read = await readPass(lens, prompt, options.lensTimeoutMs, ahead, (text) =>
      parseFindings(text, diff, { pass: 'reviewer', lens }, inCommit),
    )
    if (!read.ok) return { ok: false, stage: lens, failure: read.ran.failure }
    const { ran, answer } = read
    if (!answer.ok) {
      return { ok: false, stage: lens, failure: withAnswerTail(answer.failure, ran.value.text) }
    }
    signals = addSignals(signals, answer.value.signals)
    coverageCalls.push(...ran.value.toolCalls)
    const lensFindings = keepNotesPrivate(answer.value.findings)
    found.push({ lens, findings: lensFindings })
    lensRecords.push({
      lens,
      ran: true,
      findings: lensFindings.length,
      costUsd: read.chargedUsd,
      readCalls: read.readCalls,
    })
  }
  if (risk.length === 0) lensRecords.push({ lens: 'scrutiny', ran: false, why: 'no risk files' })

  const topUpFindings = (): Finding[] =>
    found.flatMap((one) => (one.lens === 'top-up' ? one.findings : []))

  // Reading only decides whether an approval is allowed, so by default the top-up runs only while the review could
  // approve: no finding that will surely hold, nothing that can never be opened, no refused forbidden tool, the
  // settings allow an approval and the pull request is not merged. The decision comes before the verifier, so it
  // counts only what the verifier cannot take off the table: a lens's major or blocker (a minor may be lowered to a
  // nit, which holds nothing unless the repository sets `lowered_holds_approval = true`; with it on, a minor counts
  // only under `strict`, since the other modes can approve a confirmed minor with comments), and a trace candidate
  // only under `refuted_holds_approval = "all"` (otherwise the verifier can refute it, and a refuted one holds
  // nothing). A finding that does hold blocks later, at the cost of that extra reading.
  const mode = options.topup ?? 'for_approval'
  const traceHolds = options.refutedHoldsApproval === 'all'
  // A lens minor surely holds only where nothing can approve it: under `strict` (or a mode this version does not
  // know) a minor that stays a minor blocks, and one lowered to a nit holds too. Under `balanced` and `lenient` a
  // confirmed minor is approved with comments, so the top-up still runs for it.
  const approvalMode: unknown = options.approvalMode
  const minorHolds =
    options.loweredHoldsApproval === true &&
    approvalMode !== undefined &&
    approvalMode !== 'balanced' &&
    approvalMode !== 'lenient'
  const surelyHolds = (lens: LensName, severity: Severity): boolean => {
    if (lens === 'trace') return traceHolds && isAboveNit(severity)
    return minorHolds ? isAboveNit(severity) : severity === 'major' || severity === 'blocker'
  }
  const couldApprove = (): boolean =>
    options.approvalPossible !== false &&
    !found.some(({ lens, findings }) =>
      findings.some((finding) => surelyHolds(lens, finding.severity)),
    ) &&
    !coverageOf(coverageCalls).required.some(
      (file) => file.unreadable !== undefined || noReadCanCover(file),
    )
  /** Asked before every pass of the top-up: what it opened could change nothing. */
  const readingGainsNothing = async (): Promise<boolean> =>
    mode === 'never' ||
    forbiddenRefused > 0 ||
    (mode === 'for_approval' && (!couldApprove() || (await mergedNow())))

  /** Whether a file is too long in bytes to be returned whole by one Read; asked once per path. */
  const longFiles = new Map<string, boolean>()
  async function isLong(path: string): Promise<boolean> {
    const known = longFiles.get(path)
    if (known !== undefined) return known
    const read = deps.workspace.readText
    const long = read !== undefined && (await read(root, path, READ_WHOLE_MAX_BYTES)) === null
    longFiles.set(path, long)
    return long
  }
  /** The Read calls for each unread file that one call cannot return whole; none for a file with too many ranges. */
  async function windowsFor(
    files: readonly { path: string; hunks: readonly { start: number; end: number }[] }[],
  ): Promise<Map<string, ReadWindow[]>> {
    const windows = new Map<string, ReadWindow[]>()
    for (const file of files) {
      if (!endsPastOneRead(file.hunks) && !(await isLong(file.path))) continue
      const reads = readWindows(file.hunks)
      if (reads !== null) windows.set(file.path, reads)
    }
    return windows
  }
  /**
   * The files the reading pass could still be given after the top-up: judged as it judges them, but for how many there
   * are. The most that are looked at bounds the reading of their texts.
   */
  async function readingCouldTake(): Promise<Set<string>> {
    const takes = new Set<string>()
    if (big !== null || options.readDocsAndTests === false) return takes
    const changed = changedFilesOf(request.diff)
    const unread = coverageOf(coverageCalls).required.filter(
      (file) => !file.covered && (isDocumentPath(file.path) || isTestPath(file.path)),
    )
    for (const file of unread.slice(0, READ_PASS_MAX_FILES * 4)) {
      const text = isDocumentPath(file.path)
        ? ((await deps.workspace.readText?.(root, file.path, READ_PASS_MAX_DOC_BYTES)) ?? null)
        : null
      if (readPassTakes(file, changed, text, await isLong(file.path))) takes.add(file.path)
    }
    return takes
  }

  /** Only the reading pass opens files after the top-up, and it takes documents and tests of an ordinary review. */
  // Filled before the top-up, once the passes before it have read what they read.
  let readingTakes: ReadonlySet<string> = new Set()
  const forApproval: ForApproval | undefined =
    mode === 'for_approval' ? { readElsewhere: (path) => readingTakes.has(path) } : undefined

  let bigDone: BigDone | null = null
  if (big !== null) {
    const done = await runBigFinders({
      big,
      run,
      charge: (failed) => {
        spentUsd += failed.chargedUsd
        forbiddenRefused += failed.forbiddenRefused
        passRecords.push(failed.record)
      },
      spentUsd: () => spentUsd,
      hard: HARD_OPTIONAL_FAILURES,
      author: authorText,
      reviewMd: request.reviewMd ?? null,
      notes: noteFacts,
      memory: memoryText,
      diff,
      inCommit,
      models: {
        lens: options.model ?? null,
        trace: traceModel,
      },
      efforts: {
        lens: options.effort ?? DEFAULT_REVIEW_SETTINGS.effort,
        trace: traceEffort,
        across: deepEffort,
      },
      traceIsDeep,
      timeouts: {
        traceMs: options.traceTimeoutMs ?? DEFAULT_TIMEOUTS.traceMs,
        lensMs: options.lensTimeoutMs,
        topupMs: options.topupTimeoutMs,
      },
      trace: options.trace !== false,
      topUp: options.topup !== 'never' && options.approvalPossible !== false,
      readingGainsNothing,
      forApproval,
      keep: keepNotesPrivate,
      addSignals: (added) => {
        signals = addSignals(signals, added)
      },
      reads: (calls) => coverageCalls.push(...calls),
      coverage: () => coverageOf(coverageCalls),
      after: [...fu, 'cross', 'verifier', ...tb],
      find: async (pass, prompt, model, effort, noTools = false, again) =>
        keeper === null || request.signal?.aborted === true
          ? null
          : keeper.take(askOf(pass, prompt, model, effort, noTools, again).ask),
      standAside: async () => options.standAside?.(),
      found,
      records: lensRecords,
    })
    if ('stop' in done) return { ok: false, ...done.stop }
    bigDone = done
  }
  /** The text a pass that judges is given: for a big review only the diff of the files it is asked about. */
  const judging = (named: readonly string[]): typeof authorText =>
    big === null ? authorText : { ...authorText, diff: judgeDiff(big, named) }
  /** A big review is not thrown away for a check that failed: its findings stay as they are and it is not approved. */
  let unchecked = false
  const kept = (failed: Awaited<ReturnType<typeof run>>): boolean => {
    if (rereading) return false
    if (big === null || (!failed.ok && HARD_OPTIONAL_FAILURES.has(failed.failure.kind)))
      return false
    if (!failed.ok) {
      spentUsd += failed.chargedUsd
      forbiddenRefused += failed.forbiddenRefused
      passRecords.push(failed.record)
    }
    unchecked = true
    return true
  }

  // The top-up opens what the passes before it left unread, in short lists (topUp.ts). What it reads counts like a
  // lens's Reads; what it finds goes through the cross-examination and the verifier with the lenses' findings.
  if (big === null) {
    let asked = 0
    let answered = 0
    let unfinished = 0
    const total = { findings: 0, costUsd: 0, readCalls: 0 }
    let lost: LeftOut | undefined
    let unusable: Unusable | undefined
    let ended: PanelReviewResult | null = null
    /** The passes a list shares the money with. */
    const ahead = (left: number): PassName[] =>
      listAhead(
        left,
        [...fu, 'cross', 'verifier', ...tb],
        options.totalBudgetUsd === null ? null : { totalUsd: options.totalBudgetUsd, spentUsd },
      )
    /** Whether a list after the first is not to be paid for: the checks after it come first. */
    const noMoneyFor = (left: number): boolean => {
      const totalUsd = options.totalBudgetUsd
      if (asked === 0 || totalUsd === null) return false
      const listUsd = passBudgetUsd({ totalUsd, spentUsd, ahead: ahead(left) })
      return starvesTheChecks(listUsd, totalUsd - spentUsd)
    }
    if (forApproval !== undefined) readingTakes = await readingCouldTake()
    await inBatches({
      approval: forApproval,
      unread: () => topUpTargets(coverageOf(coverageCalls)),
      gainless: async (left) => noMoneyFor(left) || (await readingGainsNothing()),
      ask: async (batch, left) => {
        asked++
        // A list's failure costs coverage, not the review: its findings and Reads are dropped, its files stay
        // reported as unread, and the findings before it stand.
        const spentBefore = spentUsd
        const windows = await windowsFor(batch)
        const windowed = batch.map((target) => {
          const reads = windows.get(target.path)
          return reads === undefined ? target : { ...target, reads }
        })
        const topUp = await optionalPass(
          'top-up',
          topUpPrompt(input, windowed),
          options.topupTimeoutMs,
          ahead(left),
          (text) => {
            const kept = parseFindingsKeeping(
              text,
              diff,
              { pass: 'reviewer', lens: 'top-up' },
              inCommit,
            )
            readingLost ||= !kept.ok || kept.leftOut !== undefined
            if (kept.ok) return { ok: true as const, value: kept }
            unusable = kept.unusable
            return fail('bad-findings', kept.unusable)
          },
          undefined,
          undefined,
          false,
        )
        if (topUp !== null && 'stop' in topUp) {
          ended = topUp.stop
          return 'stop'
        }
        // nothing before this set it: a list with no money of its own gets no more the next time
        if (topUp === null) {
          unfinished++
          total.costUsd += spentUsd - spentBefore
          return overBudget ? 'stop' : 'failed'
        }
        signals = addSignals(signals, topUp.answer.value.signals)
        // as for the trace: a list that lost a finding leaves its files unread
        const { leftOut } = topUp.answer
        if (leftOut === undefined) coverageCalls.push(...topUp.ran.value.toolCalls)
        lost = alsoLost(lost, leftOut)
        // The top-up is not given the notes, so whatever it cites is not a note this pass was shown.
        const uncited = topUp.answer.value.findings.map(
          (finding) => withoutNote(finding) as Finding,
        )
        const fresh = unrepeated(uncited, topUpFindings())
        found.push({ lens: 'top-up', findings: fresh })
        answered++
        total.findings += fresh.length
        total.costUsd += topUp.ran.chargedUsd
        total.readCalls += readCount(topUp.ran.value.toolCalls)
        return leftOut === undefined ? 'read' : 'failed'
      },
    })
    if (ended !== null) return ended
    if (answered > 0) {
      lensRecords.push({
        lens: 'top-up',
        ran: true,
        ...total,
        ...(unfinished === 0 ? {} : { unfinished }),
        ...(unusable === undefined ? {} : { unusable }),
        ...(lost === undefined ? {} : { leftOut: lost }),
      })
    } else if (asked > 0) {
      lensRecords.push({
        lens: 'top-up',
        ran: false,
        why: 'did not finish',
        ...(unusable === undefined ? {} : { unusable }),
      })
    }
  }

  // What an approval needs read deeply and was not: the whole diff where no trace as deep as that finished, or each such
  // part of a big review. A trace or a list of the top-up that lost a finding makes the whole diff due, whatever the
  // efforts and settings; a big review is held by its own hold for that (`big_pass_failed`).
  const traced = lensRecords.some((one) => one.lens === 'trace' && one.ran)
  const deepReads =
    options.wouldApprove === undefined
      ? []
      : (bigDone?.deepReads ?? (traced && traceIsDeep && !readingLost ? [] : [wholeTrace()]))

  // The findings are numbered before the follow-up check, which may name one as the same problem as an earlier one.
  const work = shuffled(itemsOf(found), deps.rng)
  for (const item of work) locate(item.finding, diff, inCommit)
  work.forEach((item, index) => {
    item.finding.id = `F${index + 1}`
  })
  for (const item of work) settle(item)

  // The follow-up check: the most severe earlier findings of the pull request, answered at this commit. It runs after
  // the lenses and before the cross-examination, so its answers are never shown to a lens and never steer the verifier.
  // Whatever goes wrong with it (the pass fails in an ordinary way, or its answer is unusable), every earlier finding
  // stays open; so does every one beyond the cap, which is not asked about.
  let answers: ReadonlyMap<string, FollowupAnswer> | null = null
  let checked: FixedCounts | undefined
  /** An earlier finding as this commit and diff place it, whatever the record said of its file. */
  const placedNow = (finding: EarlierFinding): EarlierFinding => {
    const now = { ...finding }
    locate(now, diff, inCommit)
    if (finding.parts !== undefined) now.parts = finding.parts.map(placedNow)
    return now
  }
  const diffPaths = [...request.changedFiles, ...diff.files.map((file) => file.path)]
  const newPath = (path: string): string => {
    const fate = fateOf(diff, path)
    return fate.kind === 'renamed' ? fate.to : path
  }
  // A `fixed` stands only for a file the follow-up pass opened (the new path of a rename), or one the diff deletes.
  const stands = (part: EarlierFinding, cited: string, opened: ReadonlySet<string>): boolean =>
    fixStands({
      path: part.path,
      cited,
      opened,
      fate: fateOf(diff, part.path),
      deletedBefore: part.deletedBefore,
      wasOutside: part.wasOutside === true,
      missing: !inCommit.has(comparablePath(newPath(part.path))),
      changed: diffPaths,
    })
  /** What changed since each commit a finding was raised or answered at, read once each; null when unreadable. */
  const changes = new Map<string, ReadonlySet<string> | null>()
  async function readChanges(subjects: readonly EarlierFinding[]): Promise<void> {
    for (const part of subjects.flatMap(partsOf)) {
      const marked = isSerious(part) || part.mustFix?.must === true ? part.raised?.head : undefined
      for (const from of [marked, part.mustFix?.at?.head]) {
        if (from === undefined || changes.has(from)) continue
        let paths: readonly string[] | null = []
        if (from !== request.commit) {
          try {
            paths = (await request.changedSince?.(from)) ?? null
          } catch {
            paths = null
          }
        }
        changes.set(from, paths === null ? null : new Set(paths.map(comparablePath)))
      }
    }
  }
  const since = (
    part: EarlierFinding,
    cited: string,
    opened: ReadonlySet<string>,
    whatever = false,
  ): SinceRaised =>
    sinceRaised({
      whatever,
      part,
      cited,
      opened,
      fate: fateOf(diff, part.path),
      diffPaths,
      textHash: request.textHash,
      changed: changes.get(part.raised?.head ?? '') ?? null,
    })
  /**
   * What changed for a `fixed`: since the finding was raised, and for a minor that must be fixed first also since that
   * "yes" was given, so that asking again about the same code never clears it.
   */
  const sinceCleared = (
    part: EarlierFinding,
    cited: string,
    opened: ReadonlySet<string>,
  ): SinceRaised => {
    const raised = since(part, cited, opened)
    if (raised !== 'changed' || part.severity !== 'minor' || part.mustFix?.must !== true) {
      return raised
    }
    const { at, ...answer } = part.mustFix
    if (at === undefined) return 'unread'
    return since({ ...part, raised: at, mustFix: answer }, cited, opened, true)
  }
  const sinceItsAnswer = (part: EarlierFinding): SinceRaised =>
    sinceAnswered({
      part,
      fate: fateOf(diff, part.path),
      textHash: request.textHash,
      changed: changes.get(part.mustFix?.at?.head ?? '') ?? null,
    })
  /** Whether a copied sentence stands in the title or description as the passes were shown them. */
  const accepts = (quote: string | undefined): boolean =>
    namesAcceptedRisk(
      quote,
      shownText(request.title),
      request.body === undefined ? undefined : shownText(request.body),
    )
  /** What a fresh answer is given for. */
  const answeredNow = {
    head: request.commit,
    ...(request.textHash === undefined ? {} : { text: request.textHash }),
  }
  /** The worst of an entry's parts: each needs its own reason. */
  const entrySince = (
    entry: EarlierFinding,
    cited: string,
    opened: ReadonlySet<string>,
  ): SinceRaised => {
    const found = partsOf(entry).map((part) => sinceCleared(part, cited, opened))
    if (found.includes('unread')) return 'unread'
    return found.includes('unchanged') ? 'unchanged' : 'changed'
  }
  /** The files an earlier finding names that a `fixed` needs opened: all but those the diff deletes. */
  const ownFiles = (earlierOne: EarlierFinding): string[] =>
    partsOf(earlierOne).flatMap((part) => {
      const fate = fateOf(diff, part.path)
      // One that was outside the diff is not excused by its file being deleted.
      if (fate.kind === 'deleted' && !part.deletedBefore && part.wasOutside !== true) return []
      return [fate.kind === 'renamed' ? fate.to : part.path]
    })
  const notAllOpened = (earlierOne: EarlierFinding, opened: ReadonlySet<string>): boolean =>
    ownFiles(earlierOne).some((own) => !opened.has(comparablePath(own)))
  // A file the checkout does not hold cannot be opened, however often it is asked.
  const canBeOpened = (earlierOne: EarlierFinding): boolean =>
    ownFiles(earlierOne).every(
      (own) => followupOpened.has(comparablePath(own)) || regularFiles.has(comparablePath(own)),
    )
  const fixAccepted = (
    earlierOne: EarlierFinding,
    cited: string,
    opened: ReadonlySet<string>,
  ): boolean => partsOf(earlierOne).every((part) => stands(part, cited, opened))
  /** The files the findings of one follow-up try are about, by the names this diff gives them. */
  const filesAsked = (subjects: readonly EarlierFinding[]): string[] =>
    subjects.flatMap(partsOf).map((part) => newPath(part.path))
  // Before the follow-up check, so that a check that fails leaves stored answers judged by what really changed.
  await readChanges(earlier)
  if (asked.length > 0) {
    const reported = work
      .map((item) => item.finding)
      .filter((finding) => isAboveNit(finding.severity))
      .sort(
        (a, b) =>
          SEVERITIES.indexOf(b.severity) - SEVERITIES.indexOf(a.severity) ||
          idNumber(a.id) - idNumber(b.id),
      )
      .slice(0, MAX_NEW_SHOWN)
    // `mustOpen` is given on the second try only.
    const followUpPass = (subjects: readonly EarlierFinding[], mustOpen?: readonly string[]) =>
      optionalPass(
        'followup',
        followupPrompt(judging(filesAsked(subjects)), forFollowup(subjects.map(placedNow)), {
          found: reported,
          ...(mustOpen === undefined ? {} : { mustOpen }),
        }),
        options.verifyTimeoutMs,
        ['followup', 'cross', 'verifier', ...tb],
        (text) =>
          parseFollowup(
            text,
            subjects.map((finding) => finding.id),
            reported.map((finding) => finding.id),
          ),
        undefined,
        undefined,
        // A second try that does not finish is not the check failing: its first answers stand, a prompt too large for
        // it included.
        mustOpen === undefined,
        mustOpen === undefined ? undefined : 'prompt-too-large',
      )
    const followup = await followUpPass(asked)
    if (followup !== null && 'stop' in followup) return followup.stop
    if (followup !== null) {
      signals = addSignals(signals, followup.answer.signals)
      followupOpened = filesRead(followup.ran.value.toolCalls, spellings)
      const first = followup.answer.byId
      const byId = new Map(first)
      answers = byId
      const record = {
        lens: 'followup' as const,
        ran: true as const,
        findings: asked.length,
        costUsd: followup.ran.chargedUsd,
        readCalls: readCount(followup.ran.value.toolCalls),
      }
      lensRecords.push(record)

      // A `fixed` that cannot stand (a file not opened, or a citation that names none) gets one more try, and so does an
      // "it can follow" from a check that did not see the file, where that answer would change something: neither counts
      // as it is.
      const openedFor = new Map<string, ReadonlySet<string>>()
      /** The diff each pass was shown. */
      const firstShown = judging(filesAsked(asked)).diff
      const shownFor = new Map<string, string>()
      const again = asked.filter((one) => {
        const given = first.get(one.id)
        if (given === undefined || !canBeOpened(one)) return false
        if (given.answer !== 'fixed') {
          return (
            given.mustFix?.must === false &&
            !sawAll(one, followupOpened, firstShown) &&
            partsOf(one).some(followingCounts) &&
            !partsOf(one).some(deletedUnseen)
          )
        }
        return (
          given.cited === '' ||
          !fixAccepted(one, given.citedAsWritten ?? given.cited, followupOpened)
        )
      })
      let retried = 0
      if (
        again.length > 0 &&
        (options.totalBudgetUsd === null || spentUsd < options.totalBudgetUsd)
      ) {
        retried = again.length
        // A new pass has read nothing, so it is told every file, not only the ones missed.
        const second = await followUpPass(again, [...new Set(again.flatMap(ownFiles))])
        if (second !== null && 'stop' in second) return second.stop
        if (second !== null) {
          signals = addSignals(signals, second.answer.signals)
          record.costUsd += second.ran.chargedUsd
          record.readCalls += readCount(second.ran.value.toolCalls)
          const opened = filesRead(second.ran.value.toolCalls, spellings)
          const shown = judging(filesAsked(again)).diff
          for (const [id, answer] of second.answer.byId) {
            byId.set(id, answer)
            openedFor.set(id, opened)
            shownFor.set(id, shown)
          }
        }
      }
      // As with the refuter: "it can follow" counts only from a check that opened every file the finding names, or was
      // shown the whole of one the change deletes.
      for (const one of asked) {
        const given = byId.get(one.id)
        if (given?.mustFix?.must !== false) continue
        const opened = openedFor.get(one.id) ?? followupOpened
        if (sawAll(one, opened, shownFor.get(one.id) ?? firstShown)) continue
        const unanswered = { ...given }
        delete unanswered.mustFix
        byId.set(one.id, unanswered)
      }
      checked = countFixed({
        asked,
        first,
        final: byId,
        askedAgain: retried,
        accepted: (one, cited) => fixAccepted(one, cited, openedFor.get(one.id) ?? followupOpened),
        notOpened: (one) => notAllOpened(one, openedFor.get(one.id) ?? followupOpened),
        notOpenedAtFirst: (one) => notAllOpened(one, followupOpened),
        since: (one, cited) => entrySince(one, cited, openedFor.get(one.id) ?? followupOpened),
      })
      openedByFinding = openedFor
    }
  }

  /** Whether "it can follow" would change what stands of an earlier finding: only of a minor nothing else holds. */
  function followingCounts(part: EarlierFinding): boolean {
    if (part.severity !== 'minor' || weighsAsSecurity(part.category, part.lens, part.severity)) {
      return false
    }
    const after = (fresh: MustFix | undefined): boolean | undefined =>
      answerAfter(part.mustFix, fresh, () => sinceItsAnswer(part))?.must
    return after({ must: false, why: '' }) !== after(undefined)
  }

  /** A binary file the change deletes: no try can open it, and its diff shows nothing. */
  function deletedUnseen(part: EarlierFinding): boolean {
    return (
      fateOf(diff, part.path).kind === 'deleted' && findDiffFile(diff, part.path)?.binary !== false
    )
  }

  /** Whether a follow-up try opened every file the finding names, or was shown the whole of one the change deletes. */
  function sawAll(one: EarlierFinding, opened: ReadonlySet<string>, shown: string): boolean {
    return partsOf(one).every(
      (part) => deletedInFull(part.path, shown) || opened.has(comparablePath(newPath(part.path))),
    )
  }

  /**
   * Whether a pass shown `shown` saw everything of a file the change deletes: nothing is left to open. A binary file's
   * diff holds none of it, and a large review's may be cut.
   */
  function deletedInFull(path: string, shown: string): boolean {
    if (fateOf(diff, path).kind !== 'deleted' || findDiffFile(diff, path)?.binary !== false) {
      return false
    }
    if (big === null) return true
    const wanted = comparablePath(path)
    return big.files.some(
      (file) => comparablePath(file.path) === wanted && shown.includes(file.section),
    )
  }
  let toVerifyCount = 0
  /** Why a judging pass ended early; `ran` is there when the pass itself failed, and not when its answer was unusable. */
  type JudgeStop = { stage: PassName; failure: EngineFailure; ran?: FailedRun }
  /**
   * The cross-examination and the refuter over findings no pass has judged yet (the whole panel at first, then what a
   * second reading added). The examiner is shown every finding, so it can link a repeat to one already judged.
   * Returns the failure that ended them, or null.
   */
  async function judge(items: readonly Work[], cap: number | null): Promise<JudgeStop | null> {
    if (items.some((item) => isAboveNit(item.finding.lensSeverity))) {
      // an earlier round's correction is not shown: every finding is examined at the severity its finder gave
      const prompted = work.map((item) => ({
        ...item.finding,
        severity: item.finding.lensSeverity,
      }))
      const about = judging(work.map((item) => item.finding.path))
      const read = await readPass(
        'cross',
        crossPrompt(about, prompted),
        options.crossTimeoutMs,
        ['cross', 'verifier', ...tb],
        (text) =>
          parseCrossExam(
            text,
            work.map((item) => item.finding.id),
          ),
      )
      if (read.ok && read.answer.ok) {
        const { value } = read.answer
        signals = addSignals(signals, value.signals)
        for (const item of items) {
          const assessment = value.byId.get(item.finding.id)
          if (assessment === undefined) continue
          const examiner: Examiner = { ...assessment }
          item.finding.examiner = examiner
          settle(item)
        }
      } else if (!kept(read.ran)) {
        if (!read.ok) return failed('cross', read.ran)
        if (!read.answer.ok) {
          const failure = withAnswerTail(read.answer.failure, read.ran.value.text)
          return { stage: 'cross', failure }
        }
      }
    }

    const aboveNitItems = items.filter((item) => isAboveNit(item.finding.severity))
    // With a cap, the refuter is asked about the most severe findings (ties by id); the rest stay blocking, unverified.
    const toVerify =
      cap === null
        ? aboveNitItems
        : [...aboveNitItems]
            .sort(
              (a, b) =>
                SEVERITIES.indexOf(b.finding.severity) - SEVERITIES.indexOf(a.finding.severity) ||
                idNumber(a.finding.id) - idNumber(b.finding.id),
            )
            .slice(0, cap)
    toVerifyCount += toVerify.length
    if (toVerify.length > 0) {
      const findings = toVerify.map((item) => item.finding)
      // The refuter is shown each lens's own severity, never the examiner's opinion.
      const shown = findings.map((finding) => ({ ...finding, severity: finding.lensSeverity }))
      const about = judging(findings.map((finding) => finding.path))
      const read = await readPass(
        'verifier',
        disprovePrompt(about, shown),
        options.verifyTimeoutMs,
        ['verifier', ...(splitCanForm(work.map((item) => item.finding)) ? tb : [])],
        (text) => parseVerdicts(text, findings),
      )
      if (read.ok && read.answer.ok) {
        const { value } = read.answer
        signals = addSignals(signals, value.signals)
        const opened = filesRead(read.ran.value.toolCalls, spellings)
        const again: PanelFinding[] = []
        for (const [index, finding] of findings.entries()) {
          const verdict = value.verdicts[index]
          if (verdict === undefined)
            return {
              stage: 'verifier',
              failure: fail('bad-verdicts', 'a finding has no verdict slot').failure,
            }
          if (lostUnopened(finding, verdict, opened)) again.push(finding)
          applyVerdict(finding, verdict, opened, about.diff)
        }
        const broke = await verifyAgain(again)
        if (broke !== null) return broke
      } else if (!kept(read.ran)) {
        if (!read.ok) return failed('verifier', read.ran)
        if (!read.answer.ok) {
          const failure = withAnswerTail(read.answer.failure, read.ran.value.text)
          return { stage: 'verifier', failure }
        }
      }
    }
    return null
  }
  /**
   * Whether an answer that drops or softens a finding was thrown away only because the refuter did not open its file,
   * and the file can be opened.
   */
  function lostUnopened(
    finding: PanelFinding,
    verdict: FindingVerdict,
    opened: ReadonlySet<string>,
  ): boolean {
    const softens =
      verdict.verdict !== 'confirmed' ||
      verdict.mustFix?.must === false ||
      (verdict.severity !== undefined &&
        SEVERITIES.indexOf(verdict.severity) < SEVERITIES.indexOf(finding.severity))
    const path = comparablePath(finding.path)
    return (
      verdict.outside !== true &&
      softens &&
      verdict.reason.trim() !== '' &&
      !unopenable(finding) &&
      !opened.has(path) &&
      regularFiles.has(path)
    )
  }
  function applyVerdict(
    finding: PanelFinding,
    verdict: FindingVerdict,
    opened: ReadonlySet<string>,
    shown: string,
  ): void {
    // "It can follow" counts only from a pass that opened the file, or was shown the whole of a deleted one; "fix it first" holds, so it needs no proof. A
    // later answer replaces an earlier one, and one that says nothing leaves nothing.
    delete finding.mustFix
    delete finding.acceptedInText
    if (accepts(verdict.acceptedQuote)) finding.acceptedInText = { text: request.textHash ?? '' }
    const read =
      deletedInFull(finding.path, shown) ||
      (!unopenable(finding) && opened.has(comparablePath(finding.path)))
    if (verdict.mustFix !== undefined && (verdict.mustFix.must || read)) {
      finding.mustFix = { ...verdict.mustFix, at: answeredNow }
    }
    // A refutation (or "unsure", which also leaves `blocking`) only drops a finding, and a corrected severity
    // only applies, when the verifier read the file it names and said why. Without both it stays blocking
    // at its own severity: the verifier's word alone is not evidence, and a hostile diff can tell it to
    // refute everything or to lower everything. A finding outside the
    // diff whose file the commit does not have, on a deleted file, or on a renamed file's old path, names a file
    // the checkout does not hold, so the verifier cannot read it and the finding stays blocking.
    if (verdict.outside === true) {
      unjudged.delete(finding)
      // Confirmed, but only if something the checkout does not show is so: a question, whatever it read.
      finding.verdict = 'unsure'
      finding.verifierReason = verdict.reason
      // A higher corrected severity is kept (when the verifier opened the file); a lower one is not applied.
      if (
        verdict.severity !== undefined &&
        !unopenable(finding) &&
        opened.has(comparablePath(finding.path)) &&
        SEVERITIES.indexOf(verdict.severity) > SEVERITIES.indexOf(finding.severity)
      ) {
        finding.severity = verdict.severity
      }
      return
    }
    const unfounded =
      verdict.verdict === 'confirmed' && verdict.severity === undefined
        ? null
        : unopenable(finding) || !opened.has(comparablePath(finding.path))
          ? 'not read by the verifier'
          : verdict.reason.trim() === ''
            ? 'no reason given'
            : null
    if (unfounded === null || verdict.verdict === 'confirmed') unjudged.delete(finding)
    else unjudged.add(finding)
    // A verdict thrown away takes its answer with it.
    if (unfounded !== null && verdict.verdict !== 'confirmed') delete finding.mustFix
    if (unfounded === null) {
      finding.verdict = verdict.verdict
      finding.verifierReason = verdict.reason
      // "Confirmed with corrections" carries the refuter's own severity, which replaces the settled one.
      // A correction from above a nit to a nit lists the finding with the nits, marked lowered. It holds
      // nothing, unless the repository sets `lowered_holds_approval = true`: then it holds an approval like a refutation.
      if (verdict.severity !== undefined) {
        if (isAboveNit(finding.severity) && verdict.severity === 'nit') finding.lowered = true
        finding.severity = verdict.severity
      }
    } else if (verdict.verdict === 'confirmed') {
      // A confirmation stands whatever it read; only its correction is left out.
      finding.verdict = 'confirmed'
      finding.verifierReason = verdict.reason
    } else {
      finding.verdict = 'unverified'
      finding.verifierReason = unfounded
    }
  }
  /**
   * The refuter's one second try, over the findings whose answer it lost by not opening their files. An answer that
   * counts replaces the first: a confirmation that rests on the code, or one with a reason from a pass that opened the
   * file. Any other, and a try that fails in an ordinary way, leaves the first result as it was.
   */
  async function verifyAgain(findings: readonly PanelFinding[]): Promise<JudgeStop | null> {
    const total = options.totalBudgetUsd
    if (findings.length === 0 || (total !== null && spentUsd >= total)) return null
    const shown = findings.map((finding) => ({ ...finding, severity: finding.lensSeverity }))
    const about = judging(findings.map((finding) => finding.path))
    const ran = await run(
      'verifier',
      disprovePrompt(about, shown, {
        mustOpen: [...new Set(findings.map((finding) => finding.path))],
      }),
      options.verifyTimeoutMs,
      [
        'verifier',
        ...(splitCanForm(work.map((item) => item.finding)) ? tb : []),
        // The reading an approval needs keeps its share: it matters more than this try.
        ...(deepReads.length > 0 && !rereading ? (['deep-trace'] as const) : []),
      ],
    )
    if (!ran.ok) {
      // A prompt too large for this try is no reason to lose the review: the first answers stand.
      if (HARD_OPTIONAL_FAILURES.has(ran.failure.kind) && ran.failure.kind !== 'prompt-too-large') {
        return failed('verifier', ran)
      }
      spentUsd += ran.chargedUsd
      forbiddenRefused += ran.forbiddenRefused
      passRecords.push(ran.record)
      return null
    }
    const answer = parseVerdicts(ran.value.text, findings)
    if (!answer.ok) return null
    signals = addSignals(signals, answer.value.signals)
    const opened = filesRead(ran.value.toolCalls, spellings)
    for (const [index, finding] of findings.entries()) {
      const verdict = answer.value.verdicts[index]
      if (verdict === undefined) continue
      const confirms = verdict.verdict === 'confirmed' && verdict.outside !== true
      const founded = opened.has(comparablePath(finding.path)) && verdict.reason.trim() !== ''
      if (confirms || founded) applyVerdict(finding, verdict, opened, about.diff)
    }
    return null
  }
  /** A judging pass that did not run, with what it cost and refused, for a review that goes on without it. */
  function failed(stage: PassName, ran: FailedRun): JudgeStop {
    return { stage, failure: ran.failure, ran }
  }
  const stopped = await judge(work, options.maxVerifiedFindings)
  if (stopped !== null) return { ok: false, stage: stopped.stage, failure: stopped.failure }

  const all: PanelFinding[] = work.map((item) => item.finding)
  // A confirmed verdict keeps a finding; "unsure" and a missing verdict leave `blocking`, but only
  // when the verifier's word was founded (see above). A finding the verifier was never asked about (more
  // than `max_verified_findings`, when that is set: the least severe ones) stays, since it was not refuted.
  const classify = (): { blocking: PanelFinding[]; dropped: PanelFinding[] } => {
    const aboveNit = all.filter((finding) => isAboveNit(finding.severity))
    const kept = aboveNit.filter(
      (finding) => finding.verdict === 'confirmed' || finding.verdict === 'unverified',
    )
    return { blocking: kept, dropped: aboveNit.filter((finding) => !kept.includes(finding)) }
  }
  const settledUnits = new Set<string>()
  const grouped = () => {
    const lists = classify()
    const groups = groupFindings(all, new Set(lists.blocking), new Set(lists.dropped), settledUnits)
    return { ...lists, groups }
  }

  // The tie-break: one pass over every split unit at once. A unit it settles is no longer split; one it leaves
  // open (not answered, its file not opened, no reason) stays split and counts at its higher severity. It adds no Reads to the
  // coverage, like the refuter.
  async function tiebreak(
    judged: ReadonlySet<PanelFinding>,
  ): Promise<PanelReviewResult | 'unfinished' | null> {
    const { blocking, groups } = grouped()
    const units =
      lensesDisagree === 'hold'
        ? []
        : splitUnits(all, groups, new Set(blocking)).filter((unit) =>
            unit.members.some((member) => judged.has(member)),
          )
    if (units.length === 0) return null
    const shown: TiebreakUnit[] = units.map((unit) => ({
      id: unit.id,
      path: unit.path,
      members: unit.members.map((member) => ({
        id: member.id,
        lensSeverity: member.lensSeverity,
        examinerSeverity: member.examiner?.severity ?? null,
        verdict: member.verdict,
        verdictReason: member.verifierReason,
        path: member.path,
        line: member.line,
        endLine: member.endLine,
        title: member.title,
        body: member.body,
        ...(member.fix === undefined ? {} : { fix: member.fix }),
      })),
    }))
    // A tie-break that does not finish leaves every split as it was, counted at its higher severity, as with
    // `lenses_disagree = "hold"`.
    const tie = await optionalPass(
      'tiebreak',
      tiebreakPrompt(judging(units.map((unit) => unit.path)), shown),
      options.tiebreakTimeoutMs ?? DEFAULT_TIMEOUTS.tiebreakMs,
      ['tiebreak'],
      (text) =>
        parseTiebreak(
          text,
          units.map((unit) => unit.id),
        ),
      options.tiebreakModel === undefined
        ? DEFAULT_REVIEW_SETTINGS.tiebreakModel
        : (options.tiebreakModel ?? options.model ?? null),
      options.tiebreakEffort ?? DEFAULT_REVIEW_SETTINGS.tiebreakEffort,
    )
    if (tie !== null && 'stop' in tie) return tie.stop
    if (tie === null) return 'unfinished'
    signals = addSignals(signals, tie.answer.signals)
    const opened = filesRead(tie.ran.value.toolCalls, spellings)
    for (const unit of units) {
      const decision = tie.answer.byId.get(unit.id)
      if (
        decision === undefined ||
        !opened.has(comparablePath(unit.path)) ||
        unit.members.some(unopenable) ||
        decision.reason.trim() === ''
      )
        continue
      if (!applySettlement(unit, decision.severity, decision.reason)) continue
      for (const member of unit.members) settledUnits.add(member.id)
    }
    lensRecords.push({
      lens: 'tiebreak',
      ran: true,
      findings: units.length,
      costUsd: tie.ran.chargedUsd,
      readCalls: readCount(tie.ran.value.toolCalls),
    })
    return null
  }
  const tied = await tiebreak(new Set(all))
  if (tied !== null && tied !== 'unfinished') return tied
  /** What stands of everything judged so far: the earlier findings settled, the dismissals and the notes applied. */
  function standing() {
    // A `fixed` stands only for a file the follow-up pass opened (the new path of a rename), or one the diff deletes.
    const settled = settleEarlier({
      earlier,
      answers,
      founded: (part, cited) => {
        const entry =
          earlier.find((one) => partsOf(one).some((other) => other.id === part.id)) ?? part
        const opened = openedByFinding.get(entry.id) ?? followupOpened
        return stands(part, cited, opened) && sinceCleared(part, cited, opened) === 'changed'
      },
      answered: sinceItsAnswer,
      mark: answeredNow,
      accepts,
    })
    const lists = grouped()
    let { groups } = lists
    const carried = carryEarlier(settled, {
      blocking: lists.blocking,
      dropped: lists.dropped,
      nits: all.filter((finding) => !isAboveNit(finding.severity)),
    })
    const aside = setAsideDismissed(carried, options.dismissed)
    const unmet = unmetDismissedEarlier(options.dismissedEarlier ?? [], aside.lists, aside.aside)
    const setAside = [...aside.aside, ...unmet]
    // After the owner's dismissals, the owner's notes: a finding that holds and cites a note that may set it aside.
    // A review with no notes takes no such step.
    const byNotes =
      options.notes === undefined || options.notes.list.length === 0
        ? { lists: aside.lists, aside: [], refused: [], carried: [] }
        : noteStep(options.notes, aside.lists, all, groups, options, setAside)
    const noteAside = [...byNotes.aside, ...byNotes.carried]
    // Last, so that a new finding takes an earlier one in only when it still stands.
    linkEarlier(byNotes.lists, settled, diff)
    const { blocking, dropped } = byNotes.lists
    // A carried or set-aside finding stands where this diff puts it: its file may have joined or left the change.
    for (const finding of [
      ...blocking,
      ...dropped,
      ...byNotes.lists.nits,
      ...[...setAside, ...noteAside, ...aside.raised].map((one) => one.finding),
    ]) {
      locate(finding, diff, inCommit)
    }
    // A group that held only because of a set-aside finding no longer holds.
    if (setAside.length > 0 || noteAside.length > 0) {
      groups = restatusGroups(groups, { blocking, dropped })
    }
    return { settled, aside, setAside, byNotes, noteAside, blocking, dropped, groups }
  }
  let now = standing()
  /** The text of each unread document in the checkout, read once and bounded; null when it could not be read. */
  async function documentTexts(unreadFrom: Coverage): Promise<Map<string, string | null>> {
    const texts = new Map<string, string | null>()
    for (const file of unreadFrom.required) {
      if (file.covered || !isDocumentPath(file.path)) continue
      if (texts.size >= READ_PASS_MAX_FILES) break
      texts.set(
        file.path,
        (await deps.workspace.readText?.(root, file.path, READ_PASS_MAX_DOC_BYTES)) ?? null,
      )
    }
    return texts
  }
  /** The unread files too long in bytes for one Read, for the few the reading pass could be given. */
  async function longAmong(unreadFrom: Coverage): Promise<Set<string>> {
    const long = new Set<string>()
    for (const file of unreadFrom.required.filter((one) => !one.covered)) {
      if (long.size > READ_PASS_MAX_FILES) break
      if (await isLong(file.path)) long.add(file.path)
    }
    return long
  }
  // The read pass: the full-read guard is the only thing the review lacks, and every file it lacks is an ordinary
  // document or test file. One small pass opens just those files; its answer is never read, and a file counts only when
  // the coverage proof sees a successful Read of every changed hunk. A pass that fails in an ordinary way counts nothing.
  const budgetLeft = options.totalBudgetUsd === null || spentUsd < options.totalBudgetUsd
  const reading =
    big !== null ||
    options.readDocsAndTests === false ||
    options.approvalPossible === false ||
    forbiddenRefused > 0 ||
    !budgetLeft ||
    (options.loweredHoldsApproval === true &&
      now.byNotes.lists.nits.some((finding) => finding.lowered === true)) ||
    !findingsAllowApproval(now.blocking, options.approvalMode ?? 'balanced')
      ? null
      : readTargets(
          coverageOf(coverageCalls),
          changedFilesOf(request.diff),
          await documentTexts(coverageOf(coverageCalls)),
          await longAmong(coverageOf(coverageCalls)),
        )
  // What the first try leaves unread is asked for once more.
  let toRead: string[] = reading ?? []
  for (let ask = 0; ask < TOPUP_MAX_ASKS && toRead.length > 0; ask++) {
    if (await mergedNow()) break
    const ran = await run(
      'reading',
      readPrompt(
        toRead,
        await windowsFor(
          coverageOf(coverageCalls).required.filter((file) => toRead.includes(file.path)),
        ),
      ),
      options.readTimeoutMs ?? READ_PASS_TIMEOUT_MS,
      ['reading'],
    )
    if (ran.ok) coverageCalls.push(...ran.value.toolCalls)
    else if (HARD_OPTIONAL_FAILURES.has(ran.failure.kind)) {
      return { ok: false, stage: 'reading', failure: ran.failure }
    } else {
      spentUsd += ran.chargedUsd
      forbiddenRefused += ran.forbiddenRefused
      passRecords.push(ran.record)
      if (ran.failure.kind === 'budget') break
    }
    const spent = options.totalBudgetUsd !== null && spentUsd >= options.totalBudgetUsd
    if (spent || forbiddenRefused > 0) break
    const opened = new Set(coverageOf(coverageCalls).filesCovered)
    toRead = toRead.filter((path) => !opened.has(path))
  }
  const coverage = coverageOf(coverageCalls)
  const covered = new Set(coverage.filesCovered)
  const openedNotReviewed = (reading ?? []).filter((path) => covered.has(path))
  const assembled = (): PanelResult => {
    const { settled, aside, setAside, byNotes, noteAside, blocking, dropped, groups } = now
    return makePanelResult({
      ...(openedNotReviewed.length === 0 ? {} : { openedNotReviewed }),
      ...(bigDone === null
        ? {}
        : {
            big: {
              ...bigRead(bigDone, coverage, unchecked),
              ...(takenPasses === 0 ? {} : { reused: takenPasses }),
            },
          }),
      ...gateFacts,
      head: request.commit,
      ...(request.textHash === undefined ? {} : { textHash: request.textHash }),
      blocking,
      nits: byNotes.lists.nits,
      dropped,
      groups,
      coverage,
      riskFiles: risk,
      lenses: [...lensRecords],
      unsureOnSerious: dropped.filter(
        (finding) =>
          finding.verdict === 'unsure' &&
          (finding.lensSeverity === 'major' || finding.lensSeverity === 'blocker'),
      ).length,
      verifierUnread: unjudged.size,
      forbiddenRefused,
      passRecords: [...passRecords],
      passes: passRecords.length,
      costUsd: spentUsd,
      signals,
      ...(settled.entries.length === 0
        ? {}
        : {
            earlier: {
              entries: settled.entries,
              ...(checked === undefined ? {} : { checked }),
            },
          }),
      ...(setAside.length === 0 ? {} : { dismissed: setAside }),
      ...(aside.raised.length === 0 ? {} : { dismissedRaised: aside.raised }),
      ...(noteAside.length === 0 ? {} : { noteAside }),
      ...(byNotes.refused.length === 0 ? {} : { noteRefused: byNotes.refused }),
      ...(request.repoMemory == null ? {} : { repoMemory: request.repoMemory.record }),
    })
  }
  // A head that moved is not approved or asked to change, whatever a further pass says, so it is not paid for. A head
  // that cannot be read is a head that did not move.
  const headGone = async (): Promise<boolean> => {
    // the end is asked first, so the two share one read
    await endedNow()
    try {
      return ((await options.headMoved?.()) ?? null) !== null
    } catch {
      return false
    }
  }
  const finished = (panel: PanelResult): PanelReviewResult => ({
    ok: true,
    diff: request.diff,
    panel,
  })

  /**
   * The second check: before the review may ask for changes, the refuter's prompt runs once more, in a fresh run, over
   * the findings that would ask. It is told nothing of the first answer. Its answer adds `confirmedTwice` to a finding
   * it agrees on and changes nothing else.
   */
  async function done(panel: PanelResult): Promise<PanelReviewResult> {
    const mayAsk = panel.blocking.some(
      (one) => one.verdict === 'confirmed' && one.mustFix?.must === true,
    )
    if (options.wouldRequest === undefined || !mayAsk) return finished(panel)
    let wanted: readonly AskingFinding[]
    try {
      wanted = await options.wouldRequest({ panel, diff: request.diff })
    } catch {
      return finished(panel)
    }
    const levels = new Map(wanted.map((one) => [one.id, one.level]))
    const asking = panel.blocking.filter((one) => levels.has(one.id))
    // a pull request that was merged or closed is asked for nothing
    lastEnd = null
    if (asking.length === 0 || (await endedNow()) !== null) return finished(panel)
    const unchecked = (): PanelReviewResult => finished({ ...panel, secondCheck: 'failed' })
    const total = options.totalBudgetUsd
    if (total !== null && total - spentUsd < MIN_PASS_BUDGET_USD) return unchecked()
    if (await headGone()) return unchecked()

    const order = shuffled(asking, deps.rng)
    const shown = order.map((one, index) => ({ ...one, id: `F${index + 1}` }))
    const about = judging(shown.map((one) => one.path))
    const ran = await run('second-check', disprovePrompt(about, shown), options.verifyTimeoutMs, [
      'second-check',
    ])
    const answer = ran.ok ? parseVerdicts(ran.value.text, shown) : null
    const agreed = new Set<string>()
    const notAgreed = new Map<string, NonNullable<PanelFinding['secondAnswer']>>()
    if (ran.ok) {
      const opened = filesRead(ran.value.toolCalls, spellings)
      for (const [index, finding] of order.entries()) {
        const given = answer?.ok === true ? answer.value.verdicts[index] : undefined
        const level = levels.get(finding.id)
        // an answer with no reason, from outside the checkout or without its file opened is no check at all
        const looked =
          given !== undefined &&
          given.outside !== true &&
          given.reason.trim() !== '' &&
          (deletedInFull(finding.path, about.diff) ||
            (!unopenable(finding) && opened.has(comparablePath(finding.path))))
        if (!looked || level === undefined) continue
        const holds =
          given.verdict === 'confirmed' &&
          SEVERITIES.indexOf(given.severity ?? finding.severity) >= SEVERITIES.indexOf(level)
        // a confirmation that does not say whether it must be fixed neither agrees nor refuses
        if (holds && given.mustFix === undefined) continue
        if (!holds || given.mustFix?.must !== true) notAgreed.set(finding.id, 'refused')
        else if (accepts(given.acceptedQuote)) notAgreed.set(finding.id, 'accepted')
        else agreed.add(finding.id)
      }
    } else {
      if (HARD_SECOND_READING_FAILURES.has(ran.failure.kind)) {
        return { ok: false, stage: 'second-check', failure: ran.failure }
      }
      spentUsd += ran.chargedUsd
      forbiddenRefused += ran.forbiddenRefused
      // a head that moved on just before it started stopped the pass: nothing ran
      if (ran.failure.kind !== 'head-moved') passRecords.push(ran.record)
    }
    for (const finding of now.blocking) {
      if (agreed.has(finding.id)) finding.confirmedTwice = true
      const answered = notAgreed.get(finding.id)
      if (answered !== undefined) finding.secondAnswer = answered
    }
    lensRecords.push(
      ran.ok && answer?.ok === true
        ? {
            lens: 'second-check',
            ran: true,
            findings: order.length,
            costUsd: ran.chargedUsd,
            readCalls: readCount(ran.value.toolCalls),
          }
        : { lens: 'second-check', ran: false, why: 'did not finish' },
    )
    return finished({
      ...assembled(),
      ...(panel.deepTrace === undefined ? {} : { deepTrace: panel.deepTrace }),
      ...(panel.deepTraceBudget === undefined ? {} : { deepTraceBudget: panel.deepTraceBudget }),
      secondCheck: ran.ok && answer?.ok === true ? 'done' : 'failed',
    })
  }
  if (options.wouldApprove === undefined || deepReads.length === 0) return done(assembled())

  let approvable = true
  try {
    approvable = await options.wouldApprove({ panel: assembled(), diff: request.diff })
  } catch {
    // not knowing is not a no: the second reading runs
  }
  // nothing approves a merged pull request either
  if (!approvable || (await mergedNow())) return done({ ...assembled(), deepTrace: 'not_run' })

  // What is left of the review's budget is the second reading's: the whole of it for the trace, then what that left
  // for the checks of what it found.
  const total = options.totalBudgetUsd
  const leftUsd = total === null ? null : Math.max(0, total - spentUsd)
  const nothingLeft = (): boolean => total !== null && total - spentUsd < MIN_PASS_BUDGET_USD
  overBudget = false
  rereading = true
  let secondUnusable: Unusable | undefined
  let secondLost: LeftOut | undefined
  /** The second reading did not finish: the review stands as it is, with whatever it had found, and is not approved. */
  const unread = (): Promise<PanelReviewResult> => {
    lensRecords.push({
      lens: 'deep-trace',
      ran: false,
      why: 'did not finish',
      ...(secondUnusable === undefined ? {} : { unusable: secondUnusable }),
      ...(secondLost === undefined ? {} : { leftOut: secondLost }),
    })
    now = standing()
    return done({
      ...assembled(),
      deepTrace: 'failed',
      ...(overBudget && total !== null && leftUsd !== null
        ? {
            deepTraceBudget: {
              leftUsd,
              totalUsd: total,
              setting: big === null ? 'review_budget_usd' : 'big_review_budget_usd',
            },
          }
        : {}),
    })
  }
  /** A pass that failed here ends the review only when it must (what is returned); otherwise it is charged and recorded. */
  const charged = (stage: PanelStage, ran: FailedRun): PanelReviewResult | null => {
    if (HARD_SECOND_READING_FAILURES.has(ran.failure.kind)) {
      return { ok: false, stage, failure: ran.failure }
    }
    spentUsd += ran.chargedUsd
    forbiddenRefused += ran.forbiddenRefused
    passRecords.push(ran.record)
    if (ran.failure.kind === 'budget') overBudget = true
    return null
  }

  // The head is asked about before the first reading and again after each gap.
  if (await headGone()) return unread()

  const added: typeof work = []
  let costUsd = 0
  let readCalls = 0
  /** Every reading finished. When one of a big review's did not, what the earlier ones found is still checked below. */
  let whole = true
  for (const [at, prompt] of deepReads.entries()) {
    if (nothingLeft()) {
      overBudget = true
      whole = false
      break
    }
    if (big !== null && options.standAside !== undefined) {
      await options.standAside()
      lastEnd = null
      if ((await mergedNow()) || (await headGone())) {
        whole = false
        break
      }
    }
    // A big review keeps a share for the checks, so a last part that fails leaves them something.
    const checks: PassName[] = big === null ? [] : ['cross', 'verifier', ...tb]
    const ahead = [...deepReads.slice(at).map((): PassName => 'deep-trace'), ...checks]
    const second = await traceRun('deep-trace', prompt, ahead, deepEffort)
    if (!second.ok) {
      const ended = charged('deep-trace', second)
      if (ended !== null) return ended
      whole = false
      break
    }
    const again = parseFindingsKeeping(
      second.value.text,
      diff,
      { pass: 'reviewer', lens: 'trace' },
      inCommit,
    )
    if (!again.ok) {
      secondUnusable = again.unusable
      whole = false
      break
    }
    signals = addSignals(signals, again.value.signals)
    costUsd += second.chargedUsd
    readCalls += readCount(second.value.toolCalls)
    const fresh = shuffled(
      itemsOf([
        {
          lens: 'trace',
          findings: keepNotesPrivate(again.value.findings).filter((one) => !repeats(one, all)),
        },
      ]),
      deps.rng,
    )
    // They count from here on: one that cannot be checked stays, and blocks.
    for (const item of fresh) {
      locate(item.finding, diff, inCommit)
      item.finding.id = `F${work.length + 1}`
      settle(item)
      work.push(item)
      all.push(item.finding)
      added.push(item)
    }
    // a second reading that lost a finding approves nothing, and no further one is paid for
    if (again.leftOut !== undefined) {
      secondLost = again.leftOut
      whole = false
      break
    }
  }
  const left =
    options.maxVerifiedFindings === null
      ? null
      : Math.max(0, options.maxVerifiedFindings - toVerifyCount)
  if (nothingLeft() && added.some((item) => isAboveNit(item.finding.lensSeverity))) {
    // its findings cannot be checked, so they stay unverified and block
    overBudget = true
    return unread()
  }
  const broke = await judge(added, left)
  if (broke !== null) {
    // what it found is kept, unchecked, so it blocks as a finding past the verifier's cap does
    const ended = broke.ran === undefined ? null : charged(broke.stage, broke.ran)
    return ended ?? unread()
  }
  const settledAgain = await tiebreak(new Set(added.map((item) => item.finding)))
  if (settledAgain === 'unfinished') return unread()
  if (settledAgain !== null) {
    const hard = !settledAgain.ok && HARD_SECOND_READING_FAILURES.has(settledAgain.failure.kind)
    return hard ? settledAgain : unread()
  }
  if (!whole) return unread()
  lensRecords.push({
    lens: 'deep-trace',
    ran: true,
    findings: added.length,
    costUsd,
    readCalls,
  })
  now = standing()
  return done({ ...assembled(), deepTrace: 'done' })
}
