// The approvals the head-move pass settles over time: a Comment whose approval the pull request's state alone, or
// another reviewer's standing request for changes, held back (`held`), and an approval whose write was not
// confirmed (`unconfirmed`). The pass reads each pull request once and hands it here with its due holds; this module decides, writes the record and the approval, and keeps the
// bookkeeping. It is the only place besides the publisher that names the approval call.
//
//   held hold with an approval record (an earlier attempt stopped after writing it) ─► no gate is decided again:
//        the approval is looked for at once ─► found: recorded (the head-move pass takes it back in the same pass when
//        the head moved or the pull request closed)   not found ─► `unconfirmed`   the review list unreadable ─► left
//        as it is for the next pass
//
//   held hold, due ─► local gates (switches, pause, config approve/publish, pin)  no GitHub read yet
//        │              a gate does not hold ─► back off, nothing read
//        ▼              the pull request (the pass's own read) ─► gone / closed / moved / owner not asked ─► settled
//   the hold's review set aside a finding the owner had dismissed that no live dismissal reaches now ─► settled
//   the review record the hold rests on is gone or is another review's ─► settled (nothing says whether a note is behind it)
//   the hold's review set a finding aside by a note of the owner's, and the note is gone (or the repository now holds
//        an approval for it) ─► settled   the notes unreadable ─► left as it is for the next pass
//   state read once ─► approvalBlock over the pull request, settings, state ─► a gate does not hold ─► back off
//        │                                        base moved ─► settled
//        ▼
//   pre-trust scan of the live title and description ─► a hit: settled, needs-you
//   the owner's own review, after the hold or with no newer request since (not PRowlet's) ─► settled, no approval
//   logApproval ─► createApprovalReview ─► recordApproval (the job's outcome becomes `approved`)
//        a lost answer ─► wait once, look again ─► found: record   not found: `unconfirmed`
//
//   unconfirmed hold ─► an APPROVED review for the head with an approval record ─► recorded as the approval (the
//        head-move pass withdraws it in the same pass if the head moved or the pull request closed); not found by a
//        look that could read the review list, once the pull request closed or moved, or after a day ─► settled;
//        the review list unreadable ─► left as it is for the next pass
//
// Backoff: a hold is looked at every pass for its first hour and every 30 minutes after that, and never dropped while
// the pull request is open at the same head and the owner is asked. With `holds_per_pass` set, at most that many holds are
// looked at per pass, in due order, so every hold gets its turn; with none set, every due hold is looked at.

import { approvalBlock, approvalFactsNow, localApprovalBlock } from './approvalGates.js'
import type { NotApprovedWhy } from './approvalGates.js'
import { approvalsOn, codeSwitch } from './approvalSwitch.js'
import { holdAgainReason, holdingFindingsOf } from './findingDismissals.js'
import { GithubError } from './github-errors.js'
import type { PullWithText } from './github-api.js'
import { asciiLower, markerFor } from './marker.js'
import { NOTE_ID_PATTERN } from './memory.js'
import { needsYouNotification, publisherNotification } from './notifications.js'
import type { Clock } from './ports.js'
import { scanPreTrust } from './pretrust.js'
import type { PrState } from './prState.js'
import { noteAsideCount } from './publisher.js'
import { joinReview, reviewBlocks } from './reviewText.js'
import type { ReviewTextInput } from './reviewText.js'
import {
  NEEDS_YOU_SUMMARIES,
  TRUSTED_ASSOCIATIONS,
  approvesWithMinors,
  noteAsideHolds,
} from './publication-policy.js'
import {
  RETRY_AFTER_MS,
  findViewerReviews,
  ownReviewStands,
  viewerHistory,
} from './publishFacts.js'
import type { ViewerHistory } from './publishFacts.js'
import { AMBIGUOUS, type PassWriter, type WriteFailureKind } from './review-writer-types.js'
import { USER_LOGIN } from './github-parse.js'
import type {
  GithubHttp,
  StoredApprovalHold,
  StoredOutcome,
  StoredReviewRecord,
  WatchStore,
} from './watch-ports.js'
import type { PostSettings } from './watch-scope.js'
import type { HistoryEvent } from './watch-types.js'

/** A hold is looked at at every pass for this long after it was made, and less often after. */
export const HOLD_EVERY_PASS_FOR_MS = 60 * 60_000
export const HOLD_LATER_EVERY_MS = 30 * 60_000
/** An unconfirmed approval nobody finds is given up on after this long. */
export const UNCONFIRMED_GIVE_UP_MS = 24 * 60 * 60_000

/**
 * A hold that waits for running checks to approve with comments ends as the Comment it already is after this long,
 * whatever it is still waiting for; an approval that every gate lets through is still given.
 */
export const CHECKS_HOLD_MAX_MS = 6 * 60 * 60_000

/** The history line when a held approval is approved after what held it back cleared. */
export const APPROVED_LINE =
  'PRowlet approved the reviewed commit: what held the approval back has cleared'
/** The history line when a hold that waited for running checks approves with the comments the review listed. */
export const APPROVED_WITH_COMMENTS_LINE =
  'PRowlet approved the reviewed commit with the comments its review listed: the checks finished and every condition holds'
/** The history line when an approval written before a stop is found and recorded. */
export const FOUND_LINE = 'PRowlet found the approval it wrote before it stopped and recorded it'
const SETTLED_LINES = {
  gone: 'the held approval ended: the pull request closed, changed or no longer asks for you',
  base: 'the held approval ended: the pull request now targets another base branch',
  untrusted:
    'the held approval ended: the author or the head repository no longer qualifies for an approval',
  newer: 'the held approval ended: you reviewed the pull request yourself',
  hit: 'the held approval ended: the pull request text now has hidden characters or phrases aimed at an AI reviewer',
  unconfirmed: 'an approval that was not confirmed was not found: nothing to take back',
  dismissal:
    'the held approval ended: a finding you had dismissed no longer is dismissed, so it holds the approval again',
  lowered:
    'the held approval ended: a finding lowered to a nit holds the approval (lowered_holds_approval is on)',
  noteGone:
    'the held approval ended: a note that set a finding aside is gone, so the finding holds the approval again',
  noteHolds:
    'the held approval ended: a finding was set aside by a note, and this repository holds an approval for that, so the pull request is left to you',
  checksFailed:
    'the held approval ended: the checks failed, so the review stays as its posted comments and the pull request is left to you',
  checksBound:
    'the held approval expired: it was more than 6 hours old, so the review stays as its posted comments and the pull request is left to you',
  minorsRule:
    'the held approval ended: the repository no longer approves a review with these comments, so the review stays as its posted comments',
  noRecord: 'the held approval ended: the review it rested on can no longer be found',
  unreadableRecord:
    'the held approval ended: the findings of the review it rested on can no longer be read',
} as const
const APPROVAL_FAILED_LINE = 'the approval of a held review could not be posted'
const APPROVAL_FAILED_SENTENCE =
  'PRowlet could not post its approval of this pull request, so it needs your own review.'
const APPROVAL_UNCONFIRMED_SENTENCE =
  'PRowlet may already have approved this pull request but could not confirm it, so check the pull request.'
export const APPROVAL_UNRECORDED_SENTENCE =
  'PRowlet approved this pull request but could not record it, so a later push will not take the approval back: check the pull request.'
const PRETRUST_SENTENCE =
  'The pull request text has hidden characters or phrases aimed at an AI reviewer, so it needs your own review.'
const NEWER_REVIEW_SENTENCE =
  'You reviewed the pull request yourself after PRowlet held its approval back, so PRowlet did not approve it.'

/** What the pass needs to withdraw an approval and to approve a held review; without it the pass changes nothing on GitHub. */
export type ApprovalPassDeps = {
  /** Built only when a write is about to happen: a dry pass, or one with nothing to write, never builds it. */
  writer: () => PassWriter
  /** The pull request's state at its current head (`readPrState`); it may throw, which holds the approval back (a rate limit stops the pass). */
  readState: (repo: string, number: number) => Promise<PrState>
  /** config.toml read afresh for the repository; null when it cannot be read. */
  readSettings: (repo: string) => Promise<PostSettings | null>
  /** The ids of the owner's notes for the repository as they are now; null when they cannot be read. */
  readNoteIds: (repo: string) => Promise<ReadonlySet<string> | null>
  /** Waits before the one look-again after a lost answer; absent means no wait. */
  sleep?: (ms: number) => Promise<void>
  /** PRowlet's own page, for the approval's footer. */
  prowletAddress?: string
}

/** What the hold logic needs of the pass. */
export type HoldEnv = {
  http: GithubHttp
  store: Pick<
    WatchStore,
    | 'getState'
    | 'getPin'
    | 'getLatestReviewRecord'
    | 'listDismissals'
    | 'logApproval'
    | 'approvalLogged'
    | 'liveChangeRequest'
    | 'changeRequestIds'
    | 'recordApproval'
    | 'touchJobNotifications'
    | 'settleApprovalHold'
    | 'deferApprovalHold'
    | 'leaveApprovalUnconfirmed'
    | 'raiseNotification'
  >
  clock: Clock
  approval: ApprovalPassDeps
  /** Replaces the switch in code; only tests pass it (see `codeSwitch`). */
  switchOverride: boolean | undefined
  dry: boolean
  login: string
  report: { approved: number; wouldApprove: number; notified: number }
  log: (event: Omit<HistoryEvent, 'kind'>) => void
}

/** What `postHeldApproval` needs: the commit that was reviewed and the pull request it is on. */
export type HeldApproval = {
  repo: string
  number: number
  /** How many findings of the held review one of the owner's notes set aside; the body says so with that count. */
  noteAside?: number
  /** The review listed minors and is approved with its comments: the body says the comments are in that review. */
  withComments?: boolean
  /** The commit the review read: 40 lower-case hex digits. */
  head: string
  ownerLogin: string
  /** PRowlet's own page as the package states it; absent writes the name alone. */
  prowletAddress?: string
  writer: Pick<PassWriter, 'createApprovalReview'>
}

export type HeldApprovalResult =
  { ok: true; reviewId: number } | { ok: false; kind: WriteFailureKind | 'bad_input' }

/** What the later approval's text is written from: it says only that what held it back has cleared. */
function laterApproval(input: HeldApproval, prowletAddress: string | null): ReviewTextInput {
  return {
    result: 'approved_later',
    audience: 'posted',
    ownerLogin: input.ownerLogin,
    repo: input.repo,
    head: input.head,
    commentsAbove: input.withComments === true,
    merged: null,
    askedAgain: false,
    tookBack: false,
    fixFirst: [],
    alsoFixFirst: [],
    toAnswer: [],
    questions: [],
    canWait: [],
    nits: [],
    ruledOut: [],
    since: null,
    setAside: { byOwner: 0, byNote: input.noteAside ?? 0, cameBack: [] },
    notApproved: null,
    scan: null,
    hidden: null,
    read: { total: 0, inFull: 0, diffOnly: [] },
    passes: [],
    riskKinds: [],
    run: null,
    team: null,
    footerStyle: 'full',
    footerFiles: null,
    notes: [],
    titlesOnly: 0,
    redacted: false,
    prowletAddress,
  }
}

/**
 * The approval of a review whose approval the head-move pass is giving after what held it back lifted: one
 * `createApprovalReview` pinned to the reviewed head with no inline comments, a fixed body and the head's marker, so a
 * later push can prove it is PRowlet's own.
 */
export async function postHeldApproval(input: HeldApproval): Promise<HeldApprovalResult> {
  const marker = markerFor(input.head)
  if (marker === null || !USER_LOGIN.test(input.ownerLogin)) return { ok: false, kind: 'bad_input' }
  const text = joinReview(reviewBlocks(laterApproval(input, input.prowletAddress ?? null)))
  const body = `${text}\n\n${marker}`
  try {
    const res = await input.writer.createApprovalReview({
      repo: input.repo,
      number: input.number,
      commitId: input.head,
      body,
      comments: [],
    })
    return res.ok ? { ok: true, reviewId: res.reviewId } : { ok: false, kind: res.kind }
  } catch {
    return { ok: false, kind: 'internal' }
  }
}

/** When a hold is looked at next, after a look that changed nothing. */
export function nextHoldCheck(hold: Pick<StoredApprovalHold, 'heldAt'>, now: number): number {
  return now - hold.heldAt < HOLD_EVERY_PASS_FOR_MS ? now : now + HOLD_LATER_EVERY_MS
}

type Local = { block: NotApprovedWhy | null; settings: PostSettings | null }

/** The gates that need nothing from GitHub: the switches, the pause, the repository's approve and publish, its pin. */
async function localGates(env: HoldEnv, hold: StoredApprovalHold): Promise<Local> {
  let ownerSwitch: boolean
  let paused: boolean
  let pin: string | null
  try {
    const watcher = env.store.getState()
    ownerSwitch = approvalsOn(watcher)
    paused = watcher.paused
    pin = env.store.getPin(hold.repo)
  } catch {
    return { block: 'unreadable', settings: null }
  }
  const settings = await env.approval.readSettings(hold.repo)
  if (settings === null) return { block: 'unreadable', settings }
  const block = localApprovalBlock({
    codeSwitch: codeSwitch(env.switchOverride),
    ownerSwitch,
    optedIn: settings.approve && pin !== null && pin === hold.repositoryId,
    posting: settings.publish === 'post',
    paused,
  })
  return { block, settings }
}

/** What `holdNeedsRead` found, kept so the re-decision of the same hold in the same pass does not read the settings again. */
const looked = new WeakMap<StoredApprovalHold, Local>()

/** Whether an earlier attempt for this held hold wrote the approval record: the approval may already be on GitHub. */
export function holdHasRecord(
  store: Pick<WatchStore, 'approvalLogged'>,
  hold: StoredApprovalHold,
): boolean {
  return hold.kind === 'held' && store.approvalLogged(hold.repo, hold.number, hold.headSha)
}

/**
 * Whether a hold's approval may be live on GitHub: an unconfirmed one, or a held one whose head has its record. The
 * reset's SQL (`STANDING_SQL` in `ports/history.ts`) is a second copy of this rule and of `outcomeStands`; a test keeps them equal.
 */
export function holdMayBeLive(
  store: Pick<WatchStore, 'approvalLogged'>,
  hold: StoredApprovalHold,
): boolean {
  return hold.kind === 'unconfirmed' || holdHasRecord(store, hold)
}

/** Whether an outcome is an approval PRowlet wrote and has not yet withdrawn or found gone. */
export function outcomeStands(outcome: Pick<StoredOutcome, 'kind' | 'approvalSettled'>): boolean {
  return outcome.kind === 'approved' && !outcome.approvalSettled
}

/**
 * Whether an approval for exactly this head is already watched by the head-move pass, which withdraws it when the head
 * moves: an approved outcome not settled and not forgotten, or an open hold whose approval may be live.
 */
export function approvalWatchedAtHead(
  store: Pick<WatchStore, 'approvalLogged' | 'listOutcomes' | 'listOpenApprovalHolds'>,
  repo: string,
  number: number,
  headSha: string,
): boolean {
  const head = asciiLower(headSha)
  return (
    store
      .listOutcomes(repo, number)
      .some((o) => outcomeStands(o) && asciiLower(o.postedHead) === head) ||
    store
      .listOpenApprovalHolds(repo, number)
      .some((h) => asciiLower(h.headSha) === head && holdMayBeLive(store, h))
  )
}

/**
 * Whether the pass has to read the pull request for this hold: an unconfirmed approval always, and a held one whose
 * record an earlier attempt wrote (looking for that approval is never held back by a gate); any other held one only
 * when the local gates hold.
 */
export async function holdNeedsRead(env: HoldEnv, hold: StoredApprovalHold): Promise<boolean> {
  if (hold.kind === 'unconfirmed' || holdHasRecord(env.store, hold)) return true
  const local = await localGates(env, hold)
  looked.set(hold, local)
  return local.block === null
}

function notice(env: HoldEnv, hold: StoredApprovalHold, title: string, sentence: string): void {
  const base = needsYouNotification(
    {
      jobId: hold.jobId,
      repo: hold.repo,
      number: hold.number,
      headSha: hold.headSha,
      title,
    },
    sentence,
    env.clock.now(),
    false,
  )
  if (
    env.store.raiseNotification({ ...base, episode: `approval:${hold.jobId}:${hold.heldAt}` }) !==
    null
  ) {
    env.report.notified++
  }
}

function logLine(env: HoldEnv, hold: StoredApprovalHold, detail: string): void {
  env.log({ repo: hold.repo, number: hold.number, headSha: hold.headSha, detail })
}

/** What a look on GitHub found: the approval's review id or none, and whether the review list could be read at all. */
type Look = { approvalId: number | null; unreadable: boolean }

/** The review GitHub holds as PRowlet's approval of the head: APPROVED, with the head's marker, and only with an approval record. */
async function lookOnGithub(env: HoldEnv, hold: StoredApprovalHold): Promise<Look> {
  if (!env.store.approvalLogged(hold.repo, hold.number, hold.headSha)) {
    return { approvalId: null, unreadable: false }
  }
  // the private draft kept after an ambiguous write carries this head's marker too: the owner may have sent it as an Approve
  const found = await findViewerReviews(
    env.http,
    hold.repo,
    hold.number,
    env.login,
    hold.headSha,
    hold.reviewId,
  )
  return { approvalId: found.approvedForHead, unreadable: found.pending.kind === 'unreadable' }
}

async function approvalOnGithub(env: HoldEnv, hold: StoredApprovalHold): Promise<number | null> {
  return (await lookOnGithub(env, hold)).approvalId
}

/** An approval of the held head exists on GitHub: record it as the job's outcome and tell the owner. */
function recordApproval(
  env: HoldEnv,
  hold: StoredApprovalHold,
  title: string,
  reviewId: number,
  line: string = APPROVED_LINE,
): boolean {
  const now = env.clock.now()
  const id = String(reviewId)
  const notification = /^[0-9]{1,15}$/.test(id)
    ? publisherNotification(
        {
          kind: 'approved',
          job: {
            jobId: hold.jobId,
            repo: hold.repo,
            number: hold.number,
            headSha: hold.headSha,
            title,
          },
          reviewId: id,
          dry: false,
        },
        now,
      )
    : undefined
  if (!env.store.recordApproval(hold.jobId, reviewId, now, notification)) {
    // The approval is on GitHub and PRowlet cannot track it: it is not counted as approved, and the owner is told.
    notice(env, hold, title, APPROVAL_UNRECORDED_SENTENCE)
    logLine(env, hold, 'an approval was posted but could not be recorded')
    return false
  }
  env.report.approved++
  logLine(env, hold, line)
  return true
}

const settle = (env: HoldEnv, hold: StoredApprovalHold, line: string): void => {
  env.store.settleApprovalHold(hold.jobId, env.clock.now())
  logLine(env, hold, line)
}

/** `stop` says the pass should end: GitHub is rate limiting. */
export type HoldResult = 'done' | 'stop'

/**
 * One unconfirmed approval: look for it, record it when found, and give up when a look that could read the review list
 * found nothing and the pull request moved on or a day passed. A list that cannot be read proves nothing, so the hold
 * waits for the next pass however old it is.
 */
async function reconcile(
  env: HoldEnv,
  hold: StoredApprovalHold,
  live: PullWithText,
): Promise<HoldResult> {
  const { pull } = live
  const sleep = env.approval.sleep
  let look = await lookOnGithub(env, hold)
  const moved =
    pull.state !== 'open' || pull.merged || asciiLower(pull.headSha) !== asciiLower(hold.headSha)
  if (look.approvalId === null && moved && sleep !== undefined) {
    await sleep(RETRY_AFTER_MS)
    look = await lookOnGithub(env, hold)
  }
  if (look.approvalId !== null) {
    if (!env.dry && recordApproval(env, hold, pull.title, look.approvalId, FOUND_LINE)) {
      // the needs-you notice raised when the approval was not confirmed is out of date now: no reminder for it
      env.store.touchJobNotifications(hold.jobId, env.clock.now())
    }
    return 'done'
  }
  if (env.dry) return 'done'
  if (look.unreadable) {
    env.store.deferApprovalHold(hold.jobId, nextHoldCheck(hold, env.clock.now()))
    return 'done'
  }
  if (moved || env.clock.now() - hold.heldAt > UNCONFIRMED_GIVE_UP_MS) {
    settle(env, hold, SETTLED_LINES.unconfirmed)
  } else env.store.deferApprovalHold(hold.jobId, nextHoldCheck(hold, env.clock.now()))
  return 'done'
}

/** The newest review record of the held pull request when it is the review that made this hold; null when there is none or it is another job's. */
function heldRecord(env: HoldEnv, hold: StoredApprovalHold): StoredReviewRecord | null {
  const record = env.store.getLatestReviewRecord(hold.repo, hold.number)
  return record === null || record.jobId !== hold.jobId ? null : record
}

/** Why the review that made this hold has a finding that holds the approval and that no live dismissal reaches now, or null when none does. */
function holdAgain(
  env: HoldEnv,
  hold: StoredApprovalHold,
  record: StoredReviewRecord,
  settings: PostSettings,
): 'dismissal' | 'lowered' | null {
  return holdAgainReason(
    record,
    {
      refutedHoldsApproval: settings.refutedHoldsApproval,
      loweredHoldsApproval: settings.loweredHoldsApproval,
    },
    env.store.listDismissals(hold.repo, hold.number),
  )
}

/** The ids of the notes that set findings aside in the review that made this hold, one for each finding. */
function setAsideBy(record: StoredReviewRecord): string[] {
  return record.findings.flatMap((finding) =>
    finding.noteAside !== undefined && NOTE_ID_PATTERN.test(finding.noteAside)
      ? [finding.noteAside]
      : [],
  )
}

/** What ends a held approval that rests on a note's set-aside, or null: the setting now holds, or a note is gone; `unreadable` when the notes cannot be read. */
async function noteSetAsideEnded(
  env: HoldEnv,
  hold: StoredApprovalHold,
  settings: PostSettings,
  noteIds: readonly string[],
): Promise<'holds' | 'gone' | 'unreadable' | null> {
  if (noteIds.length === 0) return null
  if (noteAsideHolds(settings.noteAsideHoldsApproval)) return 'holds'
  const present = await env.approval.readNoteIds(hold.repo)
  if (present === null) return 'unreadable'
  return noteIds.some((id) => !present.has(id)) ? 'gone' : null
}

/**
 * One due hold, over the pull request the pass already read (`live`, null when it could not be read). The caller has
 * checked `holdNeedsRead`; an unreadable pull request leaves the hold for the next pass.
 *
 * It has no file list to check for sensitive files: the only guard is that a hold is never recorded for a pull
 * request that touches one (the publish step, tested in publishStep-approve.test.ts, "leaves no approval hold,
 * even where the state alone would have held an approval").
 */
export async function reDecideHold(
  env: HoldEnv,
  hold: StoredApprovalHold,
  live: PullWithText,
): Promise<HoldResult> {
  if (hold.kind === 'unconfirmed') return reconcile(env, hold, live)
  const { pull } = live
  // The process ended between an earlier attempt's record and its outcome. One attempt per head: nothing is decided
  // again, whatever the pull request did since (moved, closed, another author), because the approval may be live.
  if (holdHasRecord(env.store, hold)) {
    if (env.dry) return 'done'
    return lookForRecordedApproval(env, hold, pull.title)
  }
  const { store, clock } = env
  const open = pull.state === 'open' && !pull.merged
  if (!open || asciiLower(pull.headSha) !== asciiLower(hold.headSha)) {
    if (!env.dry) settle(env, hold, SETTLED_LINES.gone)
    return 'done'
  }
  // A hold that waits for running checks never approves once it is older than its bound, whatever else now holds (a
  // pass after the machine slept all night must not approve a review from the evening before).
  if (hold.minors !== null && clock.now() - hold.heldAt > CHECKS_HOLD_MAX_MS) {
    if (!env.dry) settle(env, hold, SETTLED_LINES.checksBound)
    return 'done'
  }
  const defer = (): void => {
    if (!env.dry) store.deferApprovalHold(hold.jobId, nextHoldCheck(hold, clock.now()))
  }
  // The author and the head repository are read from the live pull request, as the publish step reads them.
  if (
    !live.approval.ok ||
    !TRUSTED_ASSOCIATIONS.has(live.approval.facts.authorAssociation) ||
    live.approval.facts.fork
  ) {
    if (!env.dry) settle(env, hold, SETTLED_LINES.untrusted)
    return 'done'
  }

  // A team request counts as the owner's only when the owner's teams can be listed.
  const { login, teamIds } = store.getState()
  const asked =
    pull.requestedUsers.some((u) => asciiLower(u) === asciiLower(login ?? '')) ||
    (teamIds !== null && pull.requestedTeamIds.some((id) => teamIds.includes(id)))
  let history: ViewerHistory | null = null
  const readHistory = async (): Promise<ViewerHistory> => {
    history ??= await viewerHistory(
      env.http,
      hold.repo,
      hold.number,
      env.login,
      hold.headSha,
      hold.heldAt,
    )
    return history
  }
  if (!asked) {
    // GitHub takes the owner off the requested reviewers once PRowlet's Comment is posted, so that alone does not end
    // the hold: it ends when the owner's latest review is not PRowlet's Comment, or one of their own came after it.
    const seen = await readHistory()
    if (seen.kind === 'unreadable') {
      defer()
      return 'done'
    }
    if (seen.byHandSince) {
      if (!env.dry) {
        settle(env, hold, SETTLED_LINES.newer)
        notice(env, hold, pull.title, NEWER_REVIEW_SENTENCE)
      }
      return 'done'
    }
    if (!seen.latestIsProwletComment) {
      if (!env.dry) settle(env, hold, SETTLED_LINES.gone)
      return 'done'
    }
  }

  const known = looked.get(hold)
  looked.delete(hold)
  const local = known ?? (await localGates(env, hold))
  if (local.block !== null || local.settings === null) {
    defer()
    return 'done'
  }
  // What the hold rests on is the review that made it; with no such record nothing can say whether a note set a
  // finding aside, so the hold ends and a new review decides.
  const record = heldRecord(env, hold)
  if (record === null) {
    if (!env.dry) settle(env, hold, SETTLED_LINES.noRecord)
    return 'done'
  }
  // A findings column that cannot be read says nothing about notes, and never lets an approval go.
  if (record.findingsUnreadable === true) {
    if (!env.dry) settle(env, hold, SETTLED_LINES.unreadableRecord)
    return 'done'
  }
  // A hold that waits for running checks approves with the minors its review listed: the minors rule is decided again
  // on the review's verdict and the repository's settings as they are now, and a dismissal undone since puts a finding
  // back in the way. Any other hold is a clean review, which a dismissal or a lowered nit puts in the way.
  const again =
    hold.minors === null
      ? holdAgain(env, hold, record, local.settings)
      : minorsAgain(env, hold, hold.minors, record, local.settings)
  if (again !== null) {
    if (!env.dry) {
      const line =
        again === 'lowered'
          ? SETTLED_LINES.lowered
          : again === 'minors'
            ? SETTLED_LINES.minorsRule
            : SETTLED_LINES.dismissal
      settle(env, hold, line)
    }
    return 'done'
  }
  // The review set findings aside by the owner's notes: the hold rests on them only while the notes stand and the
  // repository lets a set-aside approve.
  const asideNotes = setAsideBy(record)
  const noteEnded = await noteSetAsideEnded(env, hold, local.settings, asideNotes)
  if (noteEnded === 'unreadable') {
    defer()
    return 'done'
  }
  if (noteEnded === 'gone') {
    if (!env.dry) settle(env, hold, SETTLED_LINES.noteGone)
    return 'done'
  }
  let state: PrState | null = null
  try {
    state = await env.approval.readState(hold.repo, hold.number)
  } catch (error) {
    // A rate limit ends the pass, as the pass's own reads do; any other failure is a gate that does not hold.
    if (error instanceof GithubError && error.kind === 'rate_limited') return 'stop'
  }
  // A request for changes of PRowlet's own holds the approval; a ledger that cannot be read holds it too.
  let own: { stands: boolean; ids: number[] } | null = null
  try {
    own = {
      stands: store.liveChangeRequest(hold.repo, hold.number) !== null,
      ids: store.changeRequestIds(hold.repo, hold.number),
    }
  } catch {
    // the ledger could not be read
  }
  if (own === null) {
    defer()
    return 'done'
  }
  const watcher = store.getState()
  const gates = approvalFactsNow({
    codeSwitch: codeSwitch(env.switchOverride),
    ownerSwitch: approvalsOn(watcher),
    settings: local.settings,
    pin: store.getPin(hold.repo),
    paused: watcher.paused,
    pull: {
      headSha: pull.headSha,
      labels: pull.labels,
      authorLogin: pull.author.login,
      authorIsBot: pull.author.isBot,
      repositoryId: pull.repositoryId,
      closed: false,
    },
    viewerLogin: watcher.login,
    ownRequestStands: own.stands,
    ownRequestIds: own.ids,
    // the held review had its intent lens: only such a review is held
    intentRan: true,
    // the setting is read again, so a guard switched on since the review still holds a review with unread files back
    unreadHolds: local.settings.approveRequiresFullRead && hold.unread,
    reviewedHead: hold.headSha,
    reviewedBaseRef: hold.baseRef,
    state,
  })
  const why = approvalBlock(gates)
  if (why === 'base_moved') {
    if (!env.dry) settle(env, hold, SETTLED_LINES.base)
    return 'done'
  }
  if (why !== null) {
    // The checks the hold waited for failed: the review stays the Comment it posted (nothing new is written).
    if (hold.minors !== null && state !== null && state.checks === 'failing') {
      if (!env.dry) settle(env, hold, SETTLED_LINES.checksFailed)
      return 'done'
    }
    defer()
    return 'done'
  }

  // Every other gate now lets the review approve and only the repository's note setting stands in the way: the hold
  // ends and the owner is told the pull request is left to him. Until then it waits on the gates like any hold.
  if (noteEnded === 'holds') {
    if (!env.dry) {
      settle(env, hold, SETTLED_LINES.noteHolds)
      notice(env, hold, pull.title, NEEDS_YOU_SUMMARIES.note_set_aside)
    }
    return 'done'
  }

  // The text can have changed since the review: the scan runs again over the live title and description, and a hit ends the hold.
  const scan = scanPreTrust({
    title: live.rawTitle,
    body: live.rawBody,
    commitMessages: [],
    diff: '',
  })
  // the record says so too when this commit's scan matched, whatever the text reads now
  if (scan.hit || scan.signals.length > 0 || record.coverage.scan !== undefined) {
    if (!env.dry) {
      settle(env, hold, SETTLED_LINES.hit)
      notice(env, hold, pull.title, PRETRUST_SENTENCE)
    }
    return 'done'
  }

  if (env.dry) {
    env.report.wouldApprove++
    return 'done'
  }
  // The owner's own newer review stands: an approval never goes over it.
  const reviewed = await readHistory()
  if (reviewed.kind === 'unreadable') {
    defer()
    return 'done'
  }
  // a later review of this commit matched the safety scan and said so: the commit is never approved
  if (reviewed.scanHeld) {
    settle(env, hold, SETTLED_LINES.hit)
    return 'done'
  }
  // nor over one from before the hold that no newer request came after
  const words = reviewed.byHandSince
    ? true
    : await ownReviewStands(
        env.http,
        hold.repo,
        hold.number,
        { login: env.login, teamIds: watcher.teamIds },
        hold.heldAt,
        { at: watcher.ownAsks[hold.jobId], requestHolds: true, clock: env.clock },
      )
  if (typeof words !== 'boolean') {
    defer()
    return 'done'
  }
  if (words) {
    settle(env, hold, SETTLED_LINES.newer)
    notice(env, hold, pull.title, NEWER_REVIEW_SENTENCE)
    return 'done'
  }
  return approve(env, hold, pull.title, noteAsideCount(asideNotes))
}

/**
 * Why a hold that waits for running checks no longer approves with its comments, or null: the minors rule does not hold
 * on the review's verdict under the settings as they are now (or the verdict cannot be read, or is another commit's), or
 * a finding stands now that the review did not count (one whose dismissal was undone, say), whatever else was dismissed
 * since: the findings are compared by fingerprint, not by number.
 */
function minorsAgain(
  env: HoldEnv,
  hold: StoredApprovalHold,
  held: NonNullable<StoredApprovalHold['minors']>,
  record: StoredReviewRecord,
  settings: PostSettings,
): 'minors' | 'dismissal' | null {
  if (held === 'unreadable' || held.verdict.reviewedHead !== hold.headSha) return 'minors'
  const { verdict } = held
  const { approvalMode, loweredHoldsApproval, refutedHoldsApproval } = settings
  if (!approvesWithMinors(verdict, { approvalMode, loweredHoldsApproval, refutedHoldsApproval })) {
    return 'minors'
  }
  const counted = new Set(held.keys)
  const standing = holdingFindingsOf(
    record,
    { refutedHoldsApproval, loweredHoldsApproval },
    env.store.listDismissals(hold.repo, hold.number),
  ).filter((finding) => finding.dismissed === null && finding.setAsideByNote === null)
  // A hold's verdict counts only minors, so a lowered or refuted finding that stands (a dismissal undone on a nit that
  // shares a fingerprint with a counted minor) is never one of them, whatever its fingerprint.
  return standing.some(
    (finding) =>
      !counted.has(finding.key) || finding.kind === 'lowered' || finding.kind === 'refuted',
  )
    ? 'dismissal'
    : null
}

/** An approval that may exist and was not found: the hold carries on as an unconfirmed approval, and the owner is told. */
function leaveUnconfirmed(env: HoldEnv, hold: StoredApprovalHold, title: string): void {
  env.store.leaveApprovalUnconfirmed(hold.jobId, env.clock.now())
  notice(env, hold, title, APPROVAL_UNCONFIRMED_SENTENCE)
  logLine(env, hold, APPROVAL_FAILED_LINE)
}

/**
 * An earlier attempt wrote this head's record: only look for its approval, and never post another. A review list that
 * cannot be read proves nothing, so the hold stays as it is for the next pass.
 */
async function lookForRecordedApproval(
  env: HoldEnv,
  hold: StoredApprovalHold,
  title: string,
): Promise<HoldResult> {
  const look = await lookOnGithub(env, hold)
  if (look.approvalId !== null) recordApproval(env, hold, title, look.approvalId)
  else if (look.unreadable) {
    env.store.deferApprovalHold(hold.jobId, nextHoldCheck(hold, env.clock.now()))
  } else leaveUnconfirmed(env, hold, title)
  return 'done'
}

/** The record, then the approval, then the outcome: one attempt per head. */
async function approve(
  env: HoldEnv,
  hold: StoredApprovalHold,
  title: string,
  noteAside: number,
): Promise<HoldResult> {
  const { store, clock } = env
  const withComments = hold.minors !== null
  // The writer is built before the record is written: a failure here leaves no record behind.
  let writer: PassWriter
  try {
    writer = env.approval.writer()
  } catch {
    store.deferApprovalHold(hold.jobId, nextHoldCheck(hold, clock.now()))
    return 'done'
  }
  if (store.logApproval(hold.repo, hold.number, hold.headSha, clock.now()) === 'already') {
    return lookForRecordedApproval(env, hold, title)
  }
  const posted = await postHeldApproval({
    repo: hold.repo,
    number: hold.number,
    head: hold.headSha,
    ownerLogin: env.login,
    noteAside,
    withComments,
    writer,
    ...(env.approval.prowletAddress === undefined
      ? {}
      : { prowletAddress: env.approval.prowletAddress }),
  })
  if (posted.ok) {
    recordApproval(
      env,
      hold,
      title,
      posted.reviewId,
      withComments ? APPROVED_WITH_COMMENTS_LINE : APPROVED_LINE,
    )
    return 'done'
  }
  if (AMBIGUOUS.has(posted.kind as WriteFailureKind)) {
    // GitHub may have made the approval: wait once and look again, as the publish step does.
    let existing = await approvalOnGithub(env, hold)
    if (existing === null && env.approval.sleep !== undefined) {
      await env.approval.sleep(RETRY_AFTER_MS)
      existing = await approvalOnGithub(env, hold)
    }
    if (existing === null) leaveUnconfirmed(env, hold, title)
    else recordApproval(env, hold, title, existing)
    return 'done'
  }
  store.settleApprovalHold(hold.jobId, clock.now())
  notice(env, hold, title, APPROVAL_FAILED_SENTENCE)
  logLine(env, hold, APPROVAL_FAILED_LINE)
  return 'done'
}
