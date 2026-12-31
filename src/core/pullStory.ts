// What the pull request page says in words: where the review stands (the header), what the newest review decided
// (the review card's first line) and, when nothing waits on the owner, what happened last and what comes next. Built
// only from what PRowlet stored; the window draws the sentences and adds nothing of its own.
//
//   PullView (jobs, outcomes, notifications) + PullDetail (the newest review record)
//        └─► PullStory { head, state, review, happened, next }

import type { PullDetail } from './pullDetail.js'
import { NOT_ASKED_SENTENCES } from './changeRequest.js'
import { shortSha, BIG_BUDGET_START } from './history.js'
import { isRequestSummary } from './notifyEvent.js'
import { sinceOf } from './sinceNow.js'
import type { Since } from './sinceNow.js'
import { NEEDS_YOU_SUMMARIES, SCAN_UNREAD_SUMMARY } from './publication-policy.js'
import { isWithdrawnLine, engineReason, failureSentence } from './history.js'
import type { NeedsYouReason } from './publication-types.js'
import { approvalSentence, authorSentence, stopLines, todoOf } from './stopCard.js'
import type { StopCard } from './stopCard.js'
import { stateWords } from './stateWords.js'
import type { StateWords } from './stateWords.js'
import { OWN_CANNOT_PREFIX, saysFixFirst } from './ownWords.js'
import type { PullView } from './views.js'
import type { PullSince, StoredOutcome } from './watch-ports.js'

export type PullStory = {
  /** The newest commit PRowlet knows of, in full; null when it knows none. */
  head: string | null
  state: StateWords | null
  review: {
    /** The outcome in one line: "Not approved: 1 blocker", "Approved", "Posted nothing: ...". */
    line: string
    /** The commit the review read, in full. */
    commit: string
    /** The pull request has a newer commit than the one reviewed. */
    moved: boolean
  } | null
  /** Why there is no review to show yet (queued, reviewing, failed, a dry run, never reviewed); null when a review was kept. */
  pending: string | null
  /** Why the newest review failed or was dropped, while an earlier review is kept and shown; null otherwise. */
  trouble: string | null
  /** The approval shown no longer stands and the pull request was not merged with it: why, in a sentence; null otherwise. */
  takenBack: string | null
  /** The newest commit's review ended for a cause a new review of it meets again; the words for asking anyway, or null. */
  sameStop: string | null
  /** Why the approval was held back, from the notice of the review's own commit (a posted Comment); null when none. */
  held: string | null
  /** What the "why it needs you" card adds about the review that stopped on this commit; null when no review was kept of it. */
  stop: StopCard | null
  /** No review ran for the newest commit: PRowlet stopped before reading it (a fork, a sensitive or too big change). */
  notRun: boolean
  /** What happened last, in words; shown when nothing waits on the owner. */
  happened: string
  /** What comes next, in words. */
  next: string
  /** The head-move pass last read the pull request as merged or closed; null while it is open or unread. */
  ended: 'merged' | 'closed' | null
  /** When that read was made (ISO 8601), when it is known. */
  endedAt: string | null
  /** The window offers Review here: not while one is queued or running, and not on a merged or closed pull request. */
  canReview: boolean
}

/** What the head-move pass last saw of the pull request, as far as the page needs it. */
export type PullSeen = {
  /** The word "what happened since" gives for the newest outcome; null when nothing stored says one. */
  since: Since | null
  /** The head the pass last saw, when it saw it after the newest job and outcome; null otherwise. */
  head: string | null
  /** `[rereview] on_new_commits`: a push brings the pull request back for a follow-up review. */
  onNewCommits: boolean
  /**
   * The approval of the kept review is over: taken back, or found dismissed. A merge ends none. Asked of the job itself,
   * since the outcome row is forgotten once the pull request is closed.
   */
  approvalOver: boolean
}

/** What the pass last saw, from the store's `pullSince` and the newest outcome (the row the lists' "Now" word is for). */
export function seenOf(
  view: PullView,
  facts: PullSince,
  outcome: StoredOutcome | undefined,
  onNewCommits: boolean,
  approvalOver = false,
): PullSeen {
  // With no outcome row (one that was forgotten once the pull request ended) the newest job stands in for it, so a
  // merged or closed pull request is still seen as one.
  const newest = view.jobs[0]
  const row =
    outcome !== undefined
      ? {
          kind: outcome.kind === 'approved' ? ('approved' as const) : ('posted' as const),
          jobId: outcome.jobId,
          headSha: outcome.postedHead,
          at: outcome.outcomeAt,
        }
      : newest === undefined
        ? null
        : { kind: 'posted' as const, jobId: newest.id, headSha: newest.headSha, at: newest.at }
  const since = row === null ? null : sinceOf(row, facts)
  // a read made before the newest job or outcome says nothing about a head that came after it
  const after = Math.max(view.jobs[0]?.at ?? 0, outcome?.outcomeAt ?? 0)
  const seen = facts.seen
  const head = seen !== null && seen.head !== '' && seen.lastReadAt >= after ? seen.head : null
  return { since, head, onNewCommits, approvalOver }
}

const count = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`

/** The outcome of a review in one line. `whyNothing` is PRowlet's own sentence for why it wrote nothing, when it has one. */
export function reviewLine(
  detail: PullDetail,
  moved: boolean,
  whyNothing: string | null,
  reasonShownAbove = false,
  own = false,
): string {
  // the counts are those of the write-up (folded findings once, unsure ones as questions): the owner's notice and
  // the posted Comment say the same numbers
  const keptAll = Object.values(detail.counts).reduce((a, b) => a + b, 0)
  // only a blocker that stands holds the approval; a refuted one a draft lists does not. A question rated blocker is
  // said as a question
  const asked = detail.blockingQuestions.blocker
  const blockers = detail.blocking.blocker - asked
  const stopped = [
    blockers > 0 ? count(blockers, 'blocker', 'blockers') : null,
    asked > 0 ? count(asked, 'serious question', 'serious questions') : null,
  ]
    .filter((x) => x !== null)
    .join(' and ')
  const notApproved = stopped !== '' && !own ? `Not approved: ${stopped}` : null
  const findings = count(keptAll, 'finding', 'findings')
  switch (detail.postedKind) {
    case 'approval':
      return 'Approved'
    case 'comment':
      return [
        notApproved,
        detail.gate === 'PASS' && keptAll === 0
          ? 'Posted a Comment: no blocking findings'
          : `Posted a Comment with ${findings}`,
      ]
        .filter((x) => x !== null)
        .join('. ')
    case 'changes_requested':
      return `Requested changes with ${findings}`
    case 'draft':
      return [notApproved, `Kept as a private draft with ${findings}`]
        .filter((x) => x !== null)
        .join('. ')
    default: {
      if (detail.requestUnconfirmed === true) {
        return 'May have requested changes: PRowlet has not confirmed it'
      }
      // "the author pushed a new commit" is said only when the stored reason says the head moved; a pull request
      // that gained a newer commit later keeps its own reason, and the page says there is a newer commit apart.
      // their own: nothing was stopped and nobody is left to review it
      if (own) return 'Posted nothing'
      const why =
        whyNothing === NEEDS_YOU_SUMMARIES.head_moved
          ? 'the author pushed a new commit while PRowlet was reviewing'
          : whyNothing === null
            ? 'it needs your own review'
            : whyNothing.replace(/^([A-Z])(?=[a-z])/, (c) => c.toLowerCase())
      return [
        // the reason is given once, under "Why it needs you"; only the head-move explanation is worth repeating
        reasonShownAbove && whyNothing !== NEEDS_YOU_SUMMARIES.head_moved
          ? 'Posted nothing'
          : `Posted nothing: ${why.replace(/\.$/, '')}`,
        notApproved,
      ]
        .filter((x) => x !== null)
        .join('. ')
    }
  }
}

/** The reasons a review ran and still left the pull request to the owner; every other reason means no review ran. */
const RAN_REASONS: readonly NeedsYouReason[] = [
  'malformed_verdict',
  'unknown_gate',
  'gate_reasons',
  'inconsistent_verdict',
  'gate_stop',
  'steered_tool_call',
  'head_moved',
]
const RAN_SENTENCES: ReadonlySet<string> = new Set(RAN_REASONS.map((r) => NEEDS_YOU_SUMMARIES[r]))

const SAME_STOP = 'A new review would read the same commit, so expect the same stop'
const UNLESS_PROWLET = `${SAME_STOP}, unless PRowlet was updated since.`
const UNLESS_REVIEW_MD = `${SAME_STOP}, unless REVIEW.md was fixed or PRowlet was updated since.`
const UNLESS_INSIDE = `${SAME_STOP}, unless the review no longer tries to open that path.`
const UNLESS_BUDGET = `${SAME_STOP}, unless review_budget_usd was raised since.`

const UNLESS_BIG_BUDGET = `${SAME_STOP}, unless big_review_budget_usd or review_budget_usd was raised since.`

/** How a budget stop's sentence starts, with or without the dollars it names. */
const BUDGET_STOP = failureSentence(engineReason('budget')).split(' (')[0] ?? ''

/** The sentences of the failures no retry can change, to what would have to differ for the next review to get further. */
const FIXED_FAILURES: ReadonlyMap<string, string> = new Map([
  [failureSentence(engineReason('too-big')), UNLESS_PROWLET],
  [failureSentence(engineReason('scan-overflow')), UNLESS_PROWLET],
  [failureSentence(engineReason('prompt-too-large')), UNLESS_PROWLET],
  [failureSentence(engineReason('unreadable-tree')), UNLESS_PROWLET],
  [failureSentence(engineReason('files-too-large')), UNLESS_PROWLET],
  [failureSentence(engineReason('review-md-hit')), UNLESS_REVIEW_MD],
  [failureSentence(engineReason('sanitize-failed')), UNLESS_PROWLET],
  [failureSentence(engineReason('outside-read')), UNLESS_INSIDE],
])

/** The same failures in the words for the owner's own pull request. */
const OWN_FIXED_FAILURES: ReadonlyMap<string, string> = new Map(
  (
    [
      ['too-big', UNLESS_PROWLET],
      ['scan-overflow', UNLESS_PROWLET],
      ['prompt-too-large', UNLESS_PROWLET],
      ['unreadable-tree', UNLESS_PROWLET],
      ['files-too-large', UNLESS_PROWLET],
      ['review-md-hit', UNLESS_REVIEW_MD],
      ['sanitize-failed', UNLESS_PROWLET],
      ['outside-read', UNLESS_INSIDE],
    ] as const
  ).map(([kind, unless]): [string, string] => [failureSentence(engineReason(kind), true), unless]),
)

/** What would have to differ for a review that failed with this sentence; null when another try may get further. */
function fixedFailure(sentence: string): string | null {
  if (sentence.replace(OWN_CANNOT_PREFIX, '').startsWith(BUDGET_STOP)) return UNLESS_BUDGET
  if (sentence.includes(BIG_BUDGET_START)) return UNLESS_BIG_BUDGET
  return FIXED_FAILURES.get(sentence) ?? OWN_FIXED_FAILURES.get(sentence) ?? null
}

/** The same for a review that ended with the pull request left to the owner before or after reading it. */
const FIXED_STOPS: ReadonlySet<string> = new Set([
  NEEDS_YOU_SUMMARIES.too_big,
  NEEDS_YOU_SUMMARIES.pretrust_hit,
  SCAN_UNREAD_SUMMARY,
])

/**
 * What a new review of the newest commit should expect: the same stop, when the review of that very commit failed or
 * stopped for a cause it would meet again. Null when the head has moved on, or a review is waiting or running.
 */
function sameStopWords(view: PullView, head: string | null): string | null {
  const job = view.jobs[0]
  if (job === undefined || head === null || head.toLowerCase() !== job.headSha.toLowerCase())
    return null
  if (job.state === 'failed') return fixedFailure(job.failure ?? '')
  if (job.state !== 'done') return null
  const stopped = view.notifications.some(
    (n) =>
      !n.dry &&
      n.kind === 'needs_you' &&
      n.commit === job.headSha &&
      n.why !== null &&
      FIXED_STOPS.has(n.why),
  )
  return stopped ? UNLESS_PROWLET : null
}

/** What a review of the owner's own pull request did when nothing went to GitHub. */
const POSTED_NOTHING = 'posted nothing'

/** What a review did, by what the record says it became. */
const DID_OF_KIND: Record<string, string> = {
  approval: 'approved it',
  comment: 'posted a Comment',
  changes_requested: 'requested changes',
  draft: 'left a private draft',
  nothing: 'left it for you to review',
}

/** The same, by the kind of notice the review wrote. */
const DID_OF_NOTICE: Record<string, string> = {
  approved: 'approved it',
  posted: 'posted a Comment',
  draft_ready: 'left a private draft',
  needs_you: 'left it for you to review',
}

const OUTCOME_HAPPENED: Record<string, string> = {
  approved: 'PRowlet approved',
  posted: 'PRowlet posted a Comment on',
  draft: 'PRowlet left a private draft for',
  needs_you: 'PRowlet left it for you on',
}

function nextOf(
  state: StateWords | null,
  ended: 'merged' | 'closed' | null,
  newHead: boolean,
  onNewCommits: boolean,
  own: boolean,
): string {
  if (state !== null && (ended === null || !state.review)) return state.next
  if (ended !== null) return `The pull request is ${ended}, so nothing more happens.`
  if (newHead) {
    return onNewCommits
      ? 'A new commit arrived after the last review. PRowlet reviews it as a follow-up once the quiet period passes.'
      : 'A new commit arrived after the last review. PRowlet does not review it on its own: ask for a review when you want one.'
  }
  const who = own ? 'you push' : 'the author pushes'
  return `Nothing more happens unless ${who} a new commit or you ask for a review.`
}

/**
 * What a finished review with no record kept says: what the job row recorded (its finding count) and, when the notice
 * is still there, what the review did. An approval is said to stand only when the head-move pass read the pull request
 * open at the same commit.
 */
function keptNoMore(
  job: PullView['jobs'][number],
  notice: { kind: string; why?: string | null } | undefined,
  seen: PullSeen | null,
  own: boolean,
): string {
  const n = job.findings
  const word = n === null || n === 0 ? 'no findings' : count(n, 'finding', 'findings')
  if (notice === undefined) {
    return n === null || n === 0
      ? 'The review finished and kept no findings.'
      : `The review finished with ${word}; the review itself is no longer kept.`
  }
  if (own && notice.kind === 'needs_you') {
    return `The review finished with ${word} and posted nothing; the review itself is no longer kept.`
  }
  const did =
    notice.kind === 'approved'
      ? 'Approved'
      : notice.kind === 'posted'
        ? isRequestSummary(notice.why)
          ? 'Requested changes'
          : 'Posted a Comment'
        : notice.kind === 'draft_ready'
          ? 'Left a private draft'
          : 'Left it for you to review'
  const stands =
    notice.kind === 'approved' &&
    (seen?.since?.word === 'no change' || seen?.since?.word === 'approved after the fix')
      ? ' The approval still stands: the pull request was last read open at the same commit.'
      : ''
  return `${did} with ${word}; the review itself is no longer kept.${stands}`
}

/** The review is of the same commit as a job that is waiting or running now, which reads the same text. */
const REVIEW_ON_ITS_WAY: ReadonlySet<string> = new Set(['queued', 'backlog', 'reviewing'])

/** What the card says of a review that stopped on a commit: where the scan hit, what became of the findings, what to do. */
function stopCardOf(view: PullView, detail: PullDetail, stopSentence: string | null): StopCard {
  // only what PRowlet posted before this review, by time: a later outcome is not an "earlier" one
  const recordAt = Date.parse(detail.reviewedAt)
  const before = view.outcomes.filter(
    (o) => (o.kind === 'posted' || o.kind === 'approved') && o.at < recordAt,
  )
  const other = before.find((o) => o.headSha.toLowerCase() !== detail.headSha.toLowerCase())
  const newest = view.jobs[0]
  const sameCommit =
    newest !== undefined &&
    newest.id !== detail.jobId &&
    REVIEW_ON_ITS_WAY.has(newest.state) &&
    newest.headSha.toLowerCase() === detail.headSha.toLowerCase()
  // A record keeps the scan's places for a review that went out too: they say what stopped this one only when the
  // scan did.
  const scanStop =
    stopSentence === null ||
    stopSentence === NEEDS_YOU_SUMMARIES.pretrust_hit ||
    stopSentence === SCAN_UNREAD_SUMMARY
  const scan = scanStop ? detail.scan : null
  const onScan = scanStop && (scan !== null || stopSentence !== null)
  const own = view.own !== undefined
  return {
    stopped: scan === null ? [] : stopLines(scan),
    author:
      own || detail.requestUnconfirmed === true
        ? null
        : authorSentence(
            detail.postedKind,
            detail.counts,
            detail.dismissed,
            other === undefined
              ? null
              : {
                  commit: other.headSha,
                  kind: other.kind === 'approved' ? 'approved' : 'posted',
                  withdrawn: other.withdrawn,
                },
          ),
    approval: own
      ? null
      : approvalSentence(detail.blocking, detail.blockingQuestions, detail.counts['question'] ?? 0),
    todo: own ? ownTodo(stopSentence) : scan === null ? null : todoOf(scan),
    again:
      sameCommit && onScan
        ? 'The new review reads the same commit, so expect the same stop, unless PRowlet was updated since.'
        : null,
    copy: detail.forAuthor !== null,
  }
}

/** What the owner does about a waiting notice of their own pull request. */
const ownTodo = (notice: string | null): string[] => [
  notice !== null && saysFixFirst(notice)
    ? 'Fix the findings below, or dismiss the ones that are not problems.'
    : 'Check it before you merge.',
]

export function pullStory(
  view: PullView,
  detail: PullDetail | null,
  seen: PullSeen | null = null,
): PullStory {
  const own = view.own !== undefined
  const newest = view.jobs[0]
  // the head the pass saw last wins over the newest job's: a push that brought no job still moved the head
  const head = seen?.head ?? newest?.headSha ?? null
  const ended =
    seen?.since?.word === 'merged' || seen?.since?.word === 'closed' ? seen.since.word : null
  const hasEarlier = view.outcomes.length > 0
  const state =
    newest === undefined
      ? null
      : stateWords({
          ...(view.review?.state === 'queued' && view.review.own === true ? { own: true } : {}),
          state: view.review?.state === 'reviewing' ? 'reviewing' : newest.state,
          ...(view.review?.state === 'queued'
            ? {
                place: view.review.place,
                held: view.review.held ?? null,
                ...(view.review.waitMinutes === undefined
                  ? {}
                  : { waitMinutes: view.review.waitMinutes }),
              }
            : {}),
          failure: newest.failure,
          commit: shortSha(newest.headSha),
          hasEarlier,
          source: newest.source,
        })
  const moved =
    detail !== null && head !== null && head.toLowerCase() !== detail.headSha.toLowerCase()
  const lastHead = view.outcomes[0]?.headSha ?? newest?.headSha ?? null
  const newHead =
    head !== null && lastHead !== null && head.toLowerCase() !== lastHead.toLowerCase()
  const stopNotice =
    detail === null
      ? undefined
      : view.notifications.find(
          (n) => n.commit === detail.headSha && n.kind === 'needs_you' && !n.dry,
        )
  const whyNothing = stopNotice?.why ?? null
  const last = view.outcomes[0]
  // what the newest finished review left on the pull request, from its notice when the outcome row is gone
  const finishedNotice =
    newest === undefined
      ? undefined
      : view.notifications.find(
          (n) =>
            !n.dry &&
            n.commit === newest.headSha &&
            (n.kind === 'approved' ||
              n.kind === 'posted' ||
              n.kind === 'draft_ready' ||
              n.kind === 'needs_you'),
        )
  const thenEnded = ended === null ? '' : ` The pull request was then ${ended}.`
  const happenedWithoutOutcome = (): string => {
    if (detail !== null) {
      const did =
        detail.requestUnconfirmed === true
          ? 'may have requested changes'
          : own && detail.postedKind === 'nothing'
            ? POSTED_NOTHING
            : DID_OF_KIND[detail.postedKind]
      return `PRowlet reviewed commit ${shortSha(detail.headSha)} and ${did}.${thenEnded}`
    }
    if (newest !== undefined && newest.state === 'done' && !newest.dry) {
      const did =
        finishedNotice === undefined
          ? ''
          : finishedNotice.kind === 'posted' && isRequestSummary(finishedNotice.why)
            ? ' and requested changes'
            : ` and ${
                own && finishedNotice.kind === 'needs_you'
                  ? POSTED_NOTHING
                  : (DID_OF_NOTICE[finishedNotice.kind] ?? 'finished')
              }`
      return `PRowlet reviewed commit ${shortSha(newest.headSha)}${did}.${thenEnded}`
    }
    return newest === undefined
      ? 'PRowlet has not looked at it yet.'
      : 'PRowlet has not reviewed it yet.'
  }
  // a job's outcome is `posted` for a Comment and for a request alike: the review's own notice says which
  const happenedOf = (outcome: { kind: string; headSha: string }): string =>
    outcome.kind === 'posted' &&
    view.notifications.some(
      (n) =>
        n.kind === 'posted' && !n.dry && n.commit === outcome.headSha && isRequestSummary(n.why),
    )
      ? 'PRowlet requested changes on'
      : (OUTCOME_HAPPENED[outcome.kind] ?? 'PRowlet did something on')
  const happened =
    last === undefined
      ? happenedWithoutOutcome()
      : own && last.kind === 'needs_you'
        ? `PRowlet reviewed commit ${shortSha(last.headSha)} and ${POSTED_NOTHING}.`
        : `${happenedOf(last)} commit ${shortSha(last.headSha)}.`
  // a request that one thing alone kept from being made: its notice says which, and so does the page
  const reviewed = last?.headSha ?? detail?.headSha
  const notAsked = NOT_ASKED_SENTENCES.find((sentence) =>
    view.notifications.some(
      (n) =>
        n.kind === 'posted' &&
        !n.dry &&
        n.commit === reviewed &&
        n.why?.includes(sentence) === true,
    ),
  )
  const cap = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1)
  // The reason is given once, here; the header and the timeline only refer to it. A command in backticks is plain text.
  const reasonOf = (text: string): string => cap(text.replace(/`/g, '').replace(/\.$/, ''))
  // A failed review has one reason: the sentence of its own failed notice (what the Failed list shows), else the one
  // stored on the job.
  const failedNotice =
    newest === undefined
      ? undefined
      : view.notifications.find(
          (n) => n.kind === 'failed' && n.commit === newest.headSha && !n.dry && n.why !== null,
        )
  const stopped =
    newest === undefined
      ? undefined
      : view.notifications.find(
          (n) => n.kind === 'needs_you' && n.commit === newest.headSha && !n.dry,
        )
  const stoppedNeedsYou = stopped !== undefined
  // what the review card says of a commit PRowlet left to the owner with no review kept
  const notRun =
    detail === null &&
    stopped?.why !== undefined &&
    stopped.why !== null &&
    !RAN_SENTENCES.has(stopped.why)
  const lowerFirst = (text: string): string =>
    text.replace(/^(?!Claude|GitHub|PRowlet)./, (c) => c.toLowerCase())
  // why the newest job ended without a review, whatever an earlier one left
  const whyEnded =
    newest?.state === 'failed'
      ? `Why it failed: ${lowerFirst(
          reasonOf(
            (failedNotice?.why ?? newest.failure ?? 'it did not finish').replace(
              OWN_CANNOT_PREFIX,
              '',
            ),
          ),
        )}.${newest.attempts > 0 ? ` It was tried ${count(newest.attempts, 'time', 'times')}.` : ''}`
      : // dropped because the pull request ended, with an earlier review kept: the end is said already
        newest?.state === 'dropped' && !(ended !== null && detail !== null)
        ? `Why it was dropped: ${lowerFirst(reasonOf(newest.failure ?? 'PRowlet gave up on it'))}.`
        : null
  // a merge ends no approval, so one that is over was taken back before it, and the page says so after it too
  const goneApproval =
    detail?.postedKind === 'approval' &&
    (seen?.approvalOver === true ||
      view.outcomes.some(
        (o) => o.withdrawn && o.headSha.toLowerCase() === detail.headSha.toLowerCase(),
      ))
  const goneLine = goneApproval
    ? view.activity.find(
        // a row from before this review is about an earlier approval
        (a) => isWithdrawnLine(a.detail) && a.at >= Date.parse(detail?.reviewedAt ?? ''),
      )?.detail
    : undefined
  const takenBack = !goneApproval
    ? null
    : goneLine === undefined
      ? 'It no longer stands on GitHub.'
      : `${goneLine[0]?.toUpperCase()}${goneLine.slice(1)}.`
  const pending =
    detail !== null
      ? null
      : newest === undefined
        ? 'PRowlet has not reviewed this pull request yet.'
        : newest.dry && newest.state === 'done'
          ? 'The last review was a dry run: nothing was kept or posted. Review again runs it for real.'
          : (whyEnded ??
            (newest.state === 'done'
              ? stoppedNeedsYou
                ? notRun
                  ? 'No review ran for this commit: PRowlet stopped before reading it. The reason is above.'
                  : stopped.why !== null && RAN_SENTENCES.has(stopped.why)
                    ? 'The review ran, but PRowlet kept nothing from it. The reason is above.'
                    : 'PRowlet kept no review of this commit. The reason is above.'
                : keptNoMore(newest, finishedNotice, seen, own)
              : 'No review has been kept for this commit yet.'))
  // an own pull request is never approved, and its posted notice repeats the review's own line
  const held =
    detail === null || own
      ? null
      : (view.notifications.find(
          (n) =>
            n.kind === 'posted' &&
            n.commit === detail.headSha &&
            !n.dry &&
            n.why !== null &&
            !isRequestSummary(n.why),
        )?.why ?? null)
  return {
    head,
    state,
    pending,
    trouble: detail === null ? null : whyEnded,
    takenBack,
    sameStop: sameStopWords(view, head),
    held,
    notRun,
    stop: detail === null || stopNotice === undefined ? null : stopCardOf(view, detail, whyNothing),
    review:
      detail === null
        ? null
        : {
            line: reviewLine(detail, moved, whyNothing, stopNotice?.waiting === true, own),
            commit: detail.headSha,
            moved,
          },
    happened: notAsked === undefined ? happened : `${happened} ${notAsked}`,
    ended,
    endedAt: ended === null ? null : (seen?.since?.asOf ?? null),
    canReview: ended === null && (state === null || state.review),
    next: nextOf(state, ended, newHead, seen?.onNewCommits === true, own),
  }
}
