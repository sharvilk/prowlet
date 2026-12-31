// The part of a turn that `run --once` and `start` share: put interrupted reviews back at boot, and
// claim one job and review it, recording how it ended.
//
//   claimReviewJob ─► recordStart ─► the panel(job) ─► summarizeReview
//        │                                     ├─ ok ───────► job `done` with its findings count
//        │                                     ├─ usage limit ► the queue pauses, job back, count taken back
//        │                                     │                  (the limit coming back five times in a row, the sixth limit, pauses PRowlet itself)
//        │                                     ├─ throttle ──► job back, no attempt, reviews held 2, 4, 8 minutes
//        │                                     ├─ aborted ───► job back, no attempt, count taken back
//        │                                     ├─ moved ─────► job back, no attempt, count taken back
//        │                                     ├─ too big ───► job `failed` at once, `needs_you` raised, breaker untouched
//        │                                     ├─ trips the breaker ► job back, reviews held; an attempt from its third give-back if it cost the seat
//        │                                     └─ other ────► attempt counted; `failed` after three
//        ▼
//   one fixed summary line and an exit code (0 for a clean review, 1 for a failure)
//
// After an ok review, `publishStep` (publishStep.ts) decides what it is worth on GitHub and, in a live
// run, writes at most one review: a private draft, or a Comment posted in one request (only where the repository
// says `publish = "post"`); the job is then closed by `finishReviewed` below, the only
// caller of `store.finish`. With `dry` the review is made, the decision is made and recorded
// (the job is `done`, the history and `status` say it was a dry run, the notification row is marked
// dry) and nothing is written: no writer is built. A job that finished `done` in a dry run is never
// published as it is: a live start or run puts it back in the queue (`requeueDryReviews`) and reviews it again.

import { isOwnPull } from './publication-policy.js'
import { unreadNotes } from './lensLine.js'
import type { NotedLens } from './lensLine.js'
import { shapeSentence } from './bigPlan.js'
import { REVIEW_STARTED } from './rowFigures.js'
import { sameLogin } from './account.js'
import { rememberAccount } from './seatLook.js'
import { clearRequest, settleIfGone } from './changeRequests.js'
import { requestChangesOn } from './requestSwitch.js'
import type { CommandContext } from './commands.js'
import { resolveConfigFile } from './doctor-config.js'
import { errorCodeOf } from './engineTypes.js'
import { GithubError, TokenUnavailableError } from './github-errors.js'
import {
  APPROVAL_UNRECORDED_REASON,
  APPROVAL_UNTOLD_REASON,
  bigBudgetReason,
  budgetReason,
  engineReason,
  failureSentence,
  INTERRUPTED_REASON,
  shortSha,
  watchFailureDetail,
} from './history.js'
import { headWatch } from './headWatch.js'
import { APPROVAL_UNRECORDED_SENTENCE, approvalWatchedAtHead } from './approvalHolds.js'
import {
  accountMismatchNotification,
  accountUnavailableNotification,
  budgetNotification,
  conditionNotification,
  failedNotification,
  interruptedNotification,
  needsYouNotification,
  outsideReadNotification,
  promptTooLargeNotification,
  reviewMdHitNotification,
  scanOverflowNotification,
  tooBigNotification,
  unreadableTreeNotification,
  type NewNotification,
} from './notifications.js'
import type { NotifiedJob } from './notifications.js'
import { approvalsOn } from './approvalSwitch.js'
import { headAgeOf, readPrState } from './prStateReader.js'
import {
  APPROVAL_RESTART_SUMMARY,
  REQUEST_RESTART_SUMMARY,
  publishStep,
  stepEvents,
  wouldApprove,
  wouldRequest,
} from './publishStep.js'
import type { PublishStepInput, PublishStepResult } from './publishStep.js'
import { timedThreadRead } from './threadReads.js'
import { earlierFindingsOf, joinLinkedEarlier, splitDismissedEarlier } from './earlierFindings.js'
import type { DismissedFacts } from './earlierFindings.js'
import type { FixedCounts, PanelResult } from './panelResult.js'
import { liveDismissals, stillSetAside } from './findingDismissals.js'
import { buildReviewRecord, scanHeldAt } from './keptReview.js'
import { summarizeReview } from './reviewRecord.js'
import { refusedToolClauses, refusedTools } from './refusedTools.js'
import { attemptSentence, formatCount, sumUsage, secondTraceBudgetClause } from './usage.js'
import { reclaimSentence } from './passRecovery.js'
import type { SchedulingCondition } from './scheduling.js'
import type { Scheduling } from './scheduling.js'
import type { Away } from './reviewPool.js'
import type { StandAside } from './loop.js'
import { claimReviewJob, failedItsJob, noteResting } from './watcher.js'
import type { Beside, AtOnce, WatchDeps } from './watcher.js'
import type { StopSignal, UnrecordedApproval } from './ports.js'
import type { GithubHttp, NewReviewRecord } from './watch-ports.js'
import { resolveRepo, ownPullRequestsFor } from './watch-scope.js'
import type { PostSettings } from './watch-scope.js'
import type { FailureKind, HistoryEvent, QueuedJob, WatchFailure } from './watch-types.js'
import { MAY_BE_SOONER } from './usageLimit.js'
import { formatLocal, localDay } from './zonedTime.js'
import { EXIT_FAILED, EXIT_OK, lockFailureSentence, stopCode, withState } from './command-common.js'
import type { State } from './command-common.js'
import { notesForReview } from './memoryStore.js'
import { noteAsideSentence, shownNote, splitNoteAsideEarlier } from './noteAside.js'
import { noteAsideHolds } from './publication-policy.js'
import { repoMemorySentence } from './repoMemory.js'
import { attemptGate } from './stopGate.js'

const attemptCount = (n: number): string => `${n} ${n === 1 ? 'try' : 'tries'}`

/**
 * What a finished review's history line says after what became of it and why, the most useful first: readings that did
 * not finish, what the follow-up check found, the owner's notes, the repository's own files, and how a large pull
 * request was read.
 */
export function reviewDetails(panel: PanelResult, noteQuoted: boolean, noteHolds: boolean): string {
  const said = [
    noteAsideSentence(panel, noteHolds),
    noteQuoted ? NOTE_QUOTED : '',
    repoMemorySentence(panel.repoMemory),
  ].filter((part) => part !== '')
  const { big, deepTraceBudget } = panel
  return (
    refusedToolClauses(refusedTools(panel.passRecords))
      .map((clause) => `; ${clause}`)
      .join('') +
    unfinishedNote(panel.lenses) +
    (deepTraceBudget === undefined ? '' : `; ${secondTraceBudgetClause(deepTraceBudget)}`) +
    followUpNote(panel.earlier?.checked) +
    said.map((part) => `; ${part}`).join('') +
    (big === undefined
      ? ''
      : `; large pull request, ${shapeSentence(big.shape, big.byFolder)}${reusedNote(big.reused)}`)
  )
}

/**
 * The history line of a finished review: what became of it and how many findings it had, then why, then what else
 * there is to say, the most useful first. The review's id on GitHub stands right after the count, where a reader that
 * cuts a long line still has it. `outcome` is the publish step's
 * note: what it did, and after a `; ` why. An empty note means nothing was to be posted.
 */
export function reviewSentence(
  outcome: string,
  findings: number,
  dry: boolean,
  details: string,
  reviewId: number | null,
): string {
  const [did = '', ...why] = (outcome || (dry ? 'would post nothing' : 'nothing posted')).split(
    '; ',
  )
  const words =
    findings === 0
      ? 'no findings'
      : `${formatCount(findings)} ${findings === 1 ? 'finding' : 'findings'}`
  const head = dry ? `reviewed in a dry run, ${did}` : `reviewed, ${did}`
  const said = [
    `${head}: ${words}`,
    ...(reviewId === null ? [] : [`review ${reviewId}`]),
    ...why,
    ...(dry ? [NOTHING_REACHED_GITHUB] : []),
  ]
  return `${said.join('; ')}${details}`
}

/** `start` exits with this when another PRowlet holds the lock: a service manager reads it as a failure and tries again. */
export const EXIT_BUSY = 75

/** Returned by a turn when a stop request ended it; the command turns it into 130, 143 or 129. */
export const STOPPED = -1

/** How far back the check for an already-written history line looks. */
const RECENT_EVENTS = 1000

const FINDER_LENSES: readonly string[] = [
  'trace',
  'deep-trace',
  'correctness',
  'intent',
  'security',
  'scrutiny',
  'lighter',
  'skimmed',
  'across',
]

/** Whether at least one pass that is told the notes actually ran. */
function ranFinders(lenses: readonly { lens: string; ran: boolean }[]): boolean {
  return lenses.some((l) => l.ran && FINDER_LENSES.includes(l.lens))
}

/** What the history says when the owner's notes for a repository could not be read, so the review ran without them. */
export const NOTES_UNREAD =
  'your notes about this repository could not be read, so this review ran without them'
/** What the history says when a repository holds more notes than a review is given. */
export const NOTES_CAPPED =
  'your notes about this repository are more than 50, so this review was given only the newest 50'
/** What a review's history line says when a finding repeated one of the owner's notes. */
export const NOTE_QUOTED =
  'a finding repeated a part of one of your notes; the repeated text was removed before anything was posted'
export const DRY_NOTE = 'dry run: nothing posted'
/** The clause a dry run's history line carries. */
const NOTHING_REACHED_GITHUB = 'nothing was posted'
/** Added to the history line of a review that started while a big one stood aside. */
export const BESIDE_A_BIG_ONE = 'while a large review waits its turn'

/** What the history says of the passes a big review did not pay for again. */
function reusedNote(reused: number | undefined): string {
  if (reused === undefined) return ''
  return `; ${reused} ${reused === 1 ? 'reading was' : 'readings were'} reused from an earlier review of it`
}

/** What became of the follow-up check's "fixed" answers, in words; nothing when the check gave none. */
export function followUpNote(checked: FixedCounts | undefined): string {
  if (checked === undefined) return ''
  const thrown =
    checked.noFileOpened +
    checked.nothingCited +
    checked.contradicted +
    checked.unchanged +
    checked.headUnread
  const why = [
    ...(checked.noFileOpened > 0 ? [`${checked.noFileOpened} with no file opened`] : []),
    ...(checked.nothingCited > 0 ? [`${checked.nothingCited} with nothing cited`] : []),
    ...(checked.contradicted > 0 ? [`${checked.contradicted} also called still there`] : []),
    ...(checked.unchanged > 0
      ? [`${checked.unchanged} with no change in a file it names or cites`]
      : []),
    ...(checked.headUnread > 0
      ? [`${checked.headUnread} whose raising commit could not be read`]
      : []),
  ].join(', ')
  if (checked.answeredFixed === 0 && thrown === 0)
    return '; follow-up: no earlier finding was called fixed'
  const refused = thrown === 0 ? '' : `, ${thrown} not accepted${why === '' ? '' : ` (${why})`}`
  return `; follow-up: ${checked.accepted} of ${checked.answeredFixed} earlier findings called fixed were accepted${refused}`
}

/** The closing words about a pass that did not finish and that the review went on without. */
export function unfinishedNote(lenses: readonly NotedLens[]): string {
  // an answer that was not read is said in its own words below
  const failed = (name: string): boolean =>
    lenses.some(
      (lens) =>
        lens.lens === name &&
        !lens.ran &&
        lens.unusable === undefined &&
        lens.leftOut === undefined,
    )
  return (
    unreadNotes(lenses) +
    (failed('trace')
      ? '; the trace reading did not finish, so this review went on without it'
      : '') +
    (failed('deep-trace')
      ? '; the deeper second reading did not finish, so this review does not approve'
      : '') +
    (failed('tiebreak')
      ? '; the tie-break reading did not finish, so the findings the readings rated differently stayed split'
      : '') +
    (failed('second-check')
      ? '; the second check did not finish, so no request for changes rests on what it was asked about'
      : '') +
    (failed('followup')
      ? '; the follow-up reading did not finish, so every earlier finding stayed open'
      : '')
  )
}

export function logEvent(
  { store, context }: Pick<State, 'store' | 'context'>,
  event: HistoryEvent,
): void {
  store.addEvent(event, context.ports.clock.now())
}

/**
 * Clears the saved request-reserve hold. A saved hold means "a running service is holding", so whoever finds one left
 * (a service that was killed) clears it under the lock, and `start` clears it when its loop ends. The end row is
 * written only for a hold that has a start row: a dry run's hold is saved without one.
 */
export function endReserveHold(state: State, detail: string): void {
  const saved = state.store.getState().requestReserve
  if (saved === null) return
  state.store.patchState({ requestReserve: null })
  if (saved.dry === true) return
  logEvent(state, { kind: 'request_reserve', repo: null, number: null, headSha: null, detail })
}

/**
 * What the owner is told when an interrupted approval cannot be watched: the commit, and what to do. It stays under
 * 140 characters, which is all a desktop notice shows; the notice's own subtitle names the pull request.
 */
export function unrecordedSummary(headSha: string): string {
  return `PRowlet may have approved commit ${shortSha(headSha)} and cannot watch it. If the code changed since, dismiss PRowlet's approval on GitHub.`
}

const UNRECORDED_EVENT = {
  told: 'an interrupted review may have approved this pull request and PRowlet cannot watch that approval: the review was closed and you were told',
  closed:
    'an interrupted review may have approved this pull request and PRowlet cannot watch that approval: the review was closed, but the notice to you could not be written',
  stuck:
    'an interrupted review may have approved this pull request and PRowlet cannot watch that approval: the review could not be closed, so it is tried again at the next start',
}

/**
 * The repository id a pull request's outcomes agree on, for a job whose repository has no pin; null when it has no
 * outcome, or when its outcomes carry different ids (one of them is stale, and a wrong id would keep the head-move pass
 * from ever withdrawing the approval).
 */
function repositoryIdOfOutcomes(
  store: State['store'],
  repo: string,
  number: number,
): string | null {
  const ids = new Set(store.listOutcomes(repo, number).map((o) => o.repositoryId))
  return ids.size === 1 ? ([...ids][0] ?? null) : null
}

/**
 * An approval that may be on GitHub and cannot be recorded as a watched one. The job is closed as `failed` rather than
 * put back (a queued job is dropped at the claim and nothing would look for the approval), with one needs-you notice
 * that names the pull request and the commit and says what to do, and one event that says what actually happened. If
 * the notice cannot be written the job is closed without it; if it cannot be closed either, it stays `reviewing` and
 * the caller keeps it out of the release. A job left `reviewing` shows as a review running, so no other review starts
 * until the next start finds it again; nothing here can stop the service from starting.
 */
function leaveApprovalUnrecorded(
  state: Pick<State, 'store' | 'context'>,
  job: NotifiedJob,
  now: number,
): UnrecordedApproval {
  const { store } = state
  let how: keyof typeof UNRECORDED_EVENT
  try {
    store.finish(
      job.jobId,
      'failed',
      now,
      undefined,
      false,
      needsYouNotification(job, unrecordedSummary(job.headSha), now, false),
      undefined,
      APPROVAL_UNRECORDED_REASON,
    )
    how = 'told'
  } catch {
    try {
      store.finish(
        job.jobId,
        'failed',
        now,
        undefined,
        false,
        undefined,
        undefined,
        APPROVAL_UNTOLD_REASON,
      )
      how = 'closed'
    } catch {
      how = 'stuck'
    }
  }
  try {
    logEvent(state, {
      kind: 'review_failed',
      repo: job.repo,
      number: job.number,
      headSha: job.headSha,
      detail: UNRECORDED_EVENT[how],
    })
  } catch {
    // the log is the last thing to fail
  }
  return {
    jobId: job.jobId,
    pull: `${job.repo}#${job.number}`,
    head: shortSha(job.headSha),
    closed: how !== 'stuck',
    notified: how === 'told',
  }
}

type StartupApprovals = { finished: number; unrecorded: UnrecordedApproval[] }

/**
 * Finishes each `reviewing` job whose own request-for-changes row is still `writing` as a needs-you notice, and does not
 * put it back in the queue: the row is written before the request is sent, so the request may be on GitHub, and a queued
 * job would be dropped at the claim (GitHub takes the owner off the requested reviewers once their review is submitted)
 * with nobody looking. The head-move pass reconciles the row by finding the review by its marker. A job whose row cannot
 * be read, or that cannot be finished, stays claimed and out of the release (`keep`) and is tried again at the next start.
 */
function finishLoggedRequests(
  state: Pick<State, 'store' | 'context'>,
  now: number,
): { finished: number; keep: number[] } {
  const { store } = state
  const result = { finished: 0, keep: [] as number[] }
  for (const job of store.listJobs(['reviewing'])) {
    const notified: NotifiedJob = {
      jobId: job.id,
      repo: job.repo,
      number: job.number,
      headSha: job.headSha,
      title: job.title,
    }
    try {
      const row = store.liveChangeRequest(job.repo, job.number)
      if (row === null || row.jobId !== job.id || row.state !== 'writing') continue
      const finish = (): void =>
        store.finish(
          job.id,
          'done',
          now,
          undefined,
          false,
          needsYouNotification(notified, REQUEST_RESTART_SUMMARY, now, false),
          {
            kind: 'needs_you',
            reviewId: null,
            postedHead: job.headSha,
            repositoryId: row.repositoryId,
          },
        )
      try {
        finish()
      } catch {
        finish()
      }
      result.finished++
    } catch {
      result.keep.push(job.id)
    }
  }
  return result
}

/**
 * A job closed earlier for an approval that could not be watched, when its notice could not be written (its failure
 * reason says so), gets the notice now, and the reason changes to the told one in the same transaction, so it is
 * written once however long ago the notice is pruned. Returns the jobs it wrote one for.
 */
function noticeForClosedJobs(
  state: Pick<State, 'store' | 'context'>,
  now: number,
): UnrecordedApproval[] {
  const { store } = state
  const told: UnrecordedApproval[] = []
  try {
    for (const job of store.listJobs(['failed'])) {
      if (job.failure !== APPROVAL_UNTOLD_REASON) continue
      try {
        const notified: NotifiedJob = {
          jobId: job.id,
          repo: job.repo,
          number: job.number,
          headSha: job.headSha,
          title: job.title,
        }
        const raised = store.raiseUntoldApprovalNotice(
          job.id,
          needsYouNotification(notified, unrecordedSummary(job.headSha), now, false),
        )
        if (!raised) continue
        told.push({
          jobId: job.id,
          pull: `${job.repo}#${job.number}`,
          head: shortSha(job.headSha),
          closed: true,
          notified: true,
        })
      } catch {
        // tried again at the next start
      }
    }
  } catch {
    // the list could not be read; the next start tries again
  }
  return told
}

/**
 * Finishes each `reviewing` job whose head has an approval record as an unconfirmed approval the head-move pass watches
 * (`finished` counts them). Skipped, and put back in the queue as any interrupted review is: a job with no record, and one whose head already has a watched approval
 * (`approvalWatchedAtHead`; another kind of outcome at that head does not count). A read of the record that fails for any
 * reason but the store's own validation error is treated as a record that may exist. Once the record is known, a job that
 * cannot be finished is retried once, then closed with a notice instead (`leaveApprovalUnrecorded`), and so is one
 * whose repository id is nowhere to be found.
 */
function finishLoggedApprovals(
  state: Pick<State, 'store' | 'context'>,
  now: number,
): StartupApprovals {
  const { store } = state
  const result: StartupApprovals = { finished: 0, unrecorded: [] }
  for (const job of store.listJobs(['reviewing'])) {
    // the repository as the job row spells it (the records of this job are keyed the same way)
    const notified: NotifiedJob = {
      jobId: job.id,
      repo: job.repo,
      number: job.number,
      headSha: job.headSha,
      title: job.title,
    }
    try {
      if (!store.approvalLogged(job.repo, job.number, job.headSha)) continue
    } catch (error) {
      // The store's own validation error proves there is no record. Any other failure proves nothing: the approval may
      // be on GitHub, so the job takes the could-not-record path.
      if (!(error instanceof Error && error.name === 'StoreError')) {
        result.unrecorded.push(leaveApprovalUnrecorded(state, notified, now))
      }
      continue
    }
    // From here the record is known: the approval may be on GitHub.
    try {
      if (approvalWatchedAtHead(store, job.repo, job.number, job.headSha)) continue
      // An approval cannot be written without a pin, so a missing one means it was dropped since; the outcomes of the
      // pull request still carry the id, when they agree on it.
      const repositoryId =
        store.getPin(job.repo.toLowerCase()) ?? repositoryIdOfOutcomes(store, job.repo, job.number)
      if (repositoryId === null) {
        result.unrecorded.push(leaveApprovalUnrecorded(state, notified, now))
        continue
      }
      const finish = (): void =>
        store.finish(
          job.id,
          'done',
          now,
          undefined,
          false,
          needsYouNotification(notified, APPROVAL_RESTART_SUMMARY, now, false),
          {
            kind: 'needs_you',
            reviewId: null,
            postedHead: job.headSha,
            repositoryId,
            unconfirmedApproval: true,
          },
        )
      try {
        finish()
      } catch {
        finish()
      }
      result.finished++
    } catch {
      result.unrecorded.push(leaveApprovalUnrecorded(state, notified, now))
    }
  }
  return result
}

/**
 * Ends the `claude` runs a killed service left running and removes the folders it left, before anything is asked (so a
 * review put back in the queue never starts beside the run the dead service left on it). Call it once, under the lock,
 * before `releaseInterruptedReviews`, which it hands the jobs whose run may still be going (they are not put back).
 * What it did, and what it could not do, is one history row.
 */
export async function reclaimKilledPasses(state: State): Promise<readonly number[]> {
  const report = await state.context.ports.app.reclaimKilledPasses(state.config)
  const detail = reclaimSentence(report)
  if (detail !== null) {
    logEvent(state, { kind: 'review_requeued', repo: null, number: null, headSha: null, detail })
  }
  return report.heldJobs
}

/**
 * Reviews a crash left half-done go back to queued, and their count off the day's cap. Call it once, under the lock, before anything is asked.
 *
 * One kind is not put back: a review whose head has an approval record and no watched approval for that head. The record
 * is written before the approval, so the approval may be on GitHub, and a queued job would be dropped at the claim
 * (GitHub takes the owner off the requested reviewers once their review is submitted) without anyone looking for it. Such
 * a job finishes as `done` with the unconfirmed-approval notice and hold, which the head-move pass settles: it finds the
 * approval by its marker and records it (and withdraws it when the head moved or the pull request closed), or gives up
 * after a day. The review ran, so its count stays on the day. When that cannot be done the job is closed with a notice
 * to the owner, or, when even that cannot be written, left claimed; either way it is not put back. The ones that could
 * not be watched are returned. Another kind is not put back either: a review in `held`, whose `claude` run a killed service
 * left and may still be going; it stays claimed and the next start tries again.
 */
export function releaseInterruptedReviews(
  state: Pick<State, 'store' | 'context'> & {
    /** Only the time zone is read: it names the local day a count comes off. */
    config: { schedule: Pick<State['config']['schedule'], 'timeZone'> }
  },
  /** Jobs whose `claude` run a killed service left may still be going: they stay as they are, so a second review never runs beside it. */
  held: readonly number[] = [],
  dry = false,
): UnrecordedApproval[] {
  const { config, store, context } = state
  const now = context.ports.clock.now()
  const late = noticeForClosedJobs(state, now)
  const { finished: unconfirmed, unrecorded: fresh } = finishLoggedApprovals(state, now)
  const { finished: requesting, keep } = finishLoggedRequests(state, now)
  const unrecorded = [...late, ...fresh]
  const stuck = [...unrecorded.filter((u) => !u.closed).map((u) => u.jobId), ...keep, ...held]
  const givenUp: QueuedJob[] = []
  const interrupted = store.releaseInterrupted(
    now,
    (at) => localDay(at, config.schedule.timeZone),
    stuck,
    (job) => {
      givenUp.push(job)
      return interruptedNotification({ ...job, jobId: job.id }, now, false)
    },
    // a dry start tells the owner nothing, so it counts nothing and gives nothing up
    !dry,
  )
  for (const job of givenUp) {
    logEvent(state, {
      kind: 'review_failed',
      repo: job.repo.toLowerCase(),
      number: job.number,
      headSha: job.headSha,
      detail: `review failed, left to you: ${failureSentence(INTERRUPTED_REASON)}`,
    })
  }
  if (unconfirmed > 0) {
    logEvent(state, {
      kind: 'review_requeued',
      repo: null,
      number: null,
      headSha: null,
      detail: `${unconfirmed} interrupted ${unconfirmed === 1 ? 'review' : 'reviews'} that may have approved a pull request ${unconfirmed === 1 ? 'is' : 'are'} being checked on GitHub`,
    })
  }
  if (requesting > 0) {
    logEvent(state, {
      kind: 'review_requeued',
      repo: null,
      number: null,
      headSha: null,
      detail: `${requesting} interrupted ${requesting === 1 ? 'review' : 'reviews'} that may have requested changes on a pull request ${requesting === 1 ? 'is' : 'are'} being checked on GitHub`,
    })
  }
  if (interrupted > 0) {
    logEvent(state, {
      kind: 'review_requeued',
      repo: null,
      number: null,
      headSha: null,
      detail: `${interrupted} interrupted ${interrupted === 1 ? 'review' : 'reviews'} put back in the queue`,
    })
  }
  return unrecorded
}

/**
 * Forgets when the signed-in login was last read, so the first pass of a start or a run reads
 * `/user` again, and drops a stored login and teams that belong to another account than the pinned
 * one (the pin moved while PRowlet was stopped). Call it with the other start-up steps, under the lock.
 */
export function forgetIdentity(state: State): void {
  const { login } = state.store.getState()
  if (login !== null && !sameLogin(login, state.config.github.account)) {
    state.store.patchState({ login: null, teamIds: null, identityCheckedAt: null })
    return
  }
  state.store.patchState({ identityCheckedAt: null })
}

/**
 * A pull request whose review ran past the review budget stays failed until something changes. When
 * `review_budget_usd` was raised above the number it failed under, or removed, its newest job goes back to
 * queued so the new budget gets a try; a lowered or equal budget would fail the same way and leaves it failed. Call it once, under the lock, before the first watcher pass.
 */
export function requeueBudgetFailures(state: State, dry: boolean): void {
  if (dry) return
  const { store, context, config } = state
  store.requeueBudgetFailures(config.schedule.reviewBudgetUsd, context.ports.clock.now())
}

/**
 * A live run reviews again the pull requests a dry run only pretended to review: their newest job
 * that finished `done` in a dry run goes back to queued. A dry run changes nothing. Call it once,
 * under the lock, before the first watcher pass.
 */
export function requeueDryReviews(state: State, dry: boolean): void {
  if (dry) return
  const { store, context } = state
  const put = store.requeueDryReviews(context.ports.clock.now())
  const silent = store.countUnannouncedFailures()
  if (silent > 0) {
    const detail = `${silent} ${silent === 1 ? 'review that failed in a dry run is' : 'reviews that failed in a dry run are'} still failed, and you were never told (a dry run sends no notices); \`prowlet queue\` lists ${silent === 1 ? 'it' : 'them'} and \`prowlet review\` queues ${silent === 1 ? 'it' : 'one'} again`
    // the same count as an earlier version wrote it
    const earlier = `${silent} ${silent === 1 ? 'job that failed in a dry run stays' : 'jobs that failed in a dry run stay'} failed and you were never told (dry notices are not sent); \`prowlet queue\` lists them and \`prowlet review\` queues ${silent === 1 ? 'it' : 'one'} again`
    // Written once per count: a later start with the same jobs still failed says nothing new.
    const last = store
      .listEvents(RECENT_EVENTS)
      .filter((e) => e.kind === 'unannounced_failures')
      .at(-1)
    if (last?.detail !== detail && last?.detail !== earlier) {
      logEvent(state, {
        kind: 'unannounced_failures',
        repo: null,
        number: null,
        headSha: null,
        detail,
      })
    }
  }
  if (put > 0) {
    logEvent(state, {
      kind: 'review_requeued',
      repo: null,
      number: null,
      headSha: null,
      detail: `${put} ${put === 1 ? 'pull request' : 'pull requests'} reviewed in a dry run put back in the queue for a live review`,
    })
  }
}

/**
 * What the scheduler reports that the owner should see. Two conditions raise one `needs_you`
 * notification each: the limit coming back five times in a row (PRowlet paused itself), and an
 * administrator's switch-off (once per episode, until a review works). The others become one
 * history line each, with fixed wording; nothing from `claude` is in any of them.
 */
export function raiseCondition(state: State, condition: SchedulingCondition, dry: boolean): void {
  const note = (detail: string): void =>
    logEvent(state, { kind: 'usage_limit', repo: null, number: null, headSha: null, detail })
  const zone = state.config.schedule.timeZone
  switch (condition.kind) {
    case 'usage-limit-gave-up':
      note(
        `the Claude usage limit keeps coming back (${condition.relimits} times in a row): reviews are paused; \`prowlet resume\` starts them again`,
      )
      raiseOnce(state, 'usage_limit', dry)
      return
    case 'admin-pause':
      note(
        'Claude is switched off for this account by an administrator; PRowlet does not wait this out',
      )
      raiseOnce(state, 'usage_limit', dry, true)
      return
    case 'throttle':
      note(
        `Claude reported a rate limit without a usage-limit message (${condition.streak} in a row): reviews held until ${formatLocal(condition.until, zone)}`,
      )
      return
    case 'usage-limit-answered-early':
      note(
        `Claude answers again before the ${condition.stated ? 'stated reset' : 'wait ended'}: reviews start again`,
      )
      return
    case 'usage-limit-account-changed':
      note('another Claude account is signed in: asking it whether the usage limit is over')
      return
    case 'usage-limit-reset-moved':
      note(
        `a check found another reset for the usage limit: paused until ${formatLocal(condition.until, zone)}; ${MAY_BE_SOONER}`,
      )
      return
    case 'usage-limit-asked':
      note(
        `you asked: ${condition.result === 'limited' ? 'Claude is still at its usage limit' : 'the check got no answer from Claude'}; still waiting until ${formatLocal(condition.until, zone)}; ${MAY_BE_SOONER}`,
      )
      return
    case 'usage-limit-check': {
      const until = condition.until === null ? '' : formatLocal(condition.until, zone)
      note(
        {
          answered: 'the check after the usage-limit wait was answered: reviews start again',
          limited: `the check after the usage-limit wait hit the limit again: paused until ${until}${condition.givesUp === true ? '' : `; ${MAY_BE_SOONER}`}`,
          failed: `the check after the usage-limit wait failed: trying again at ${until}`,
          'resumed-anyway':
            'the check after the usage-limit wait failed three times and the stated reset has passed: reviews start again',
        }[condition.outcome],
      )
      return
    }
    case 'usage-limit-state-malformed':
      return
  }
}

/**
 * A pass that found GitHub answering as another account than the pinned one, or that could not get a
 * token for it, raises one `needs_you` notice when the failure begins (`before` is the kind the previous
 * pass ended with), not on each retry.
 */
export function raiseAccountFailure(
  state: State,
  failure: WatchFailure | undefined,
  before: FailureKind | undefined,
  dry: boolean,
): void {
  if (failure === undefined || failure.kind === before) return
  if (failure.kind !== 'account_mismatch' && failure.kind !== 'account_unavailable') return
  try {
    const now = state.context.ports.clock.now()
    state.store.raiseNotification(
      failure.kind === 'account_mismatch'
        ? accountMismatchNotification(state.config.github.account, now, dry)
        : accountUnavailableNotification(watchFailureDetail(failure), now, dry),
    )
  } catch {
    // the failure shows in `prowlet status` and `prowlet doctor` either way
  }
}

/** The failing-reviews condition: once per episode, when the breaker first trips. */
export function raiseBreakerAlert(state: State, dry: boolean): void {
  raiseOnce(state, 'breaker', dry)
}

/**
 * A notification is a courtesy: a database error while writing its row must not become a failed
 * review or a failed pass, so it ends here. The state change that caused it is already saved.
 */
function raiseOnce(
  state: State,
  condition: 'breaker' | 'usage_limit',
  dry: boolean,
  admin = false,
): void {
  try {
    const now = state.context.ports.clock.now()
    state.store.raiseNotification(conditionNotification(condition, String(now), now, dry, admin))
  } catch {
    // the condition shows in `prowlet status` either way
  }
}

export type TurnResult = {
  /** The exit code `run --once` ends with; `STOPPED` when a stop request ended it. */
  code: number
  /** A review was claimed and ran to an end. False for a claim that found nothing and for a pull request that moved: the loop sleeps after those. */
  ran: boolean
  /** Claiming failed on GitHub's side: the loop backs off by this kind of failure. */
  claimFailure?: FailureKind
  /** The claim was refused by the request reserve, not by GitHub: the scheduler holds claims until the reset, so the loop adds no back-off. */
  claimReserved?: true
  /** The review ended because the pull request moved: the job went behind the queue and the loop sleeps until the next poll. */
  moved?: boolean
}

/** What the publish step reads of the watcher's state; a database that cannot be read gives "unknown", which the policy sends to the owner. */
function watcherState(store: State['store'], account: string): PublishStepInput['state'] {
  try {
    const { login, teamIds, paused, ownAsks } = store.getState()
    // A login that is not the pinned account's is unknown, which the policy sends to the owner.
    if (login !== null && !sameLogin(login, account))
      return { login: null, teamIds: null, paused, ownAsks: {} }
    return { login, teamIds, paused, ownAsks }
  } catch {
    return { login: null, teamIds: null, paused: false, ownAsks: {} }
  }
}

/** Whether the owner's own pause switch is on now; it throws when the database cannot be read, which the check before a post takes for "could not be made". */
function pausedNow(store: State['store']): boolean {
  return store.getState().paused
}

/** What `config.toml` says now about posting on the repository; null when the file is missing or cannot be read, or is no longer valid. */
export async function postSettingsNow(
  { context }: State,
  repo: string,
): Promise<PostSettings | null> {
  try {
    const { app } = context.ports
    const resolved = resolveConfigFile(app, await app.readConfig())
    if (resolved === null || !resolved.ok) return null
    const { watch } = resolved.config
    const { settings } = resolveRepo(watch, repo)
    return {
      publish: settings.publish,
      approve: settings.approve,
      ownPullRequests: ownPullRequestsFor(watch, repo),
      acceptStaleApproval: settings.acceptStaleApproval,
      holdForOthers: settings.holdForOthers,
      approveRequiresFullRead: settings.approveRequiresFullRead,
      loweredHoldsApproval: settings.loweredHoldsApproval,
      noteAsideHoldsApproval: settings.noteAsideHoldsApproval,
      refutedHoldsApproval: settings.refutedHoldsApproval,
      approvalMode: settings.approvalMode,
      requestChanges: settings.requestChanges,
      requestLevels: settings.requestLevels,
      skipLabels: watch.skipLabels,
      skipAuthors: watch.skipAuthors,
    }
  } catch {
    return null
  }
}

/** The owner's request-changes switch as the publish step starts; a database that cannot be read counts as off. */
function requestChangesOnAtStart(store: State['store']): boolean {
  try {
    return requestChangesOn(store.getState())
  } catch {
    return false
  }
}

/** The owner's approval switch as the publish step starts; a database that cannot be read counts as off. */
function approvalsOnAtStart(store: State['store']): boolean {
  try {
    return approvalsOn(store.getState())
  } catch {
    return false
  }
}

/** What the publish step reads of the repository's approval settings, as of this turn. */
function approvalStepInput(
  store: State['store'],
  config: WatchDeps['config'],
  target: { repo: string; number: number; headSha: string },
  now: () => number,
  switchOverride: boolean | undefined,
): PublishStepInput['approval'] {
  const { repo } = target
  const { settings } = resolveRepo(config, repo)
  let pin: string | null = null
  try {
    pin = store.getPin(repo)
  } catch {
    // an unreadable pin leaves the repository not opted in
  }
  return {
    approve: settings.approve,
    repositoryPin: pin,
    acceptStaleApproval: settings.acceptStaleApproval,
    holdForOthers: settings.holdForOthers,
    requireFullRead: settings.approveRequiresFullRead,
    loweredHoldsApproval: settings.loweredHoldsApproval,
    noteAsideHoldsApproval: settings.noteAsideHoldsApproval,
    refutedHoldsApproval: settings.refutedHoldsApproval,
    approvalMode: settings.approvalMode,
    sensitiveFiles: settings.sensitiveFiles,
    unusualFiles: settings.unusualFiles,
    ownerSwitch: approvalsOnAtStart(store),
    pinNow: () => store.getPin(repo),
    ownerSwitchNow: () => approvalsOn(store.getState()),
    logApproval: () => store.logApproval(repo, target.number, target.headSha, now()),
    approvalLogged: () => store.approvalLogged(repo, target.number, target.headSha),
    ...(switchOverride === undefined ? {} : { switchOverride }),
  }
}

/** Runs a store step whose failure must not end the turn or the loop. */
function settle(step: () => void): void {
  try {
    step()
  } catch {
    // the state database could not be written; the job and the history say what they can
  }
}

/**
 * Closes a reviewed job with what the publish step decided, in one `finish` transaction. A store
 * refusal never ends the turn and never leaves the job `reviewing`: the job is closed with less
 * (the notification alone, then nothing), and the history says where a draft that was written
 * can be found. `finish` returns nothing, so a recorded outcome is looked for afterwards.
 */
function finishReviewed(
  state: State,
  jobId: number,
  target: { repo: string; number: number; headSha: string },
  findings: number,
  dry: boolean,
  step: PublishStepResult,
  now: number,
  notified: NotifiedJob,
  record: () => NewReviewRecord,
): void {
  const { store } = state
  const events = stepEvents(step, target)
  const where = step.reviewId === null ? '' : ` (review ${step.reviewId})`
  const attempts: [PublishStepResult['notification'], PublishStepResult['outcome']][] = [
    [step.notification, step.outcome],
    [step.notification, undefined],
    [undefined, undefined],
  ]
  let closed = false
  let kept: PublishStepResult['notification'] = step.notification
  for (const [notification, outcome] of attempts) {
    try {
      const keepPasses = step.headMoved === true
      store.finish(jobId, 'done', now, findings, dry, notification, outcome, undefined, keepPasses)
      closed = true
      kept = notification
      break
    } catch {
      // try again with less
    }
  }
  if (!closed)
    events.push({
      kind: 'review_done',
      ...target,
      detail: `the review could not be recorded${where}`,
    })
  else if (step.outcome !== undefined) {
    let recorded = false
    try {
      recorded = store.listOutcomes(target.repo, target.number).some((o) => o.jobId === jobId)
    } catch {
      // not confirmed: said below
    }
    if (!recorded) {
      events.push({
        kind: 'review_done',
        ...target,
        detail: `the outcome of this review was not recorded${where}`,
      })
      // An approval PRowlet cannot track is not taken back by a later push: the owner is told, as for a held approval.
      if (step.outcome.kind === 'approved') {
        settle(() =>
          store.raiseNotification({
            ...needsYouNotification(notified, APPROVAL_UNRECORDED_SENTENCE, now, dry),
            episode: `approval:${jobId}:${now}`,
          }),
        )
      }
    }
  }
  // The record of the review is a note for later questions: a failure to keep it is said once and changes nothing else.
  if (closed && !dry) {
    try {
      store.saveReviewRecord(record())
    } catch {
      events.push({
        kind: 'review_done',
        ...target,
        detail: 'the record of this review was not kept',
      })
    }
  }
  if (
    closed &&
    step.outcome === undefined &&
    step.notification !== undefined &&
    kept === undefined
  ) {
    events.push({
      kind: 'review_done',
      ...target,
      detail: 'the notice for this review was not recorded',
    })
  }
  for (const event of events) settle(() => logEvent(state, event))
}

/** Claims the next job and reviews it. `prefix` is the line the pass already earned. */
export async function claimAndReview(
  state: State,
  deps: WatchDeps,
  scheduling: Scheduling,
  prefix: string,
  stop: AbortSignal,
  dry: boolean,
  /** What the publish step reads and posts with: the review just paid for is never held back by the request reserve, which guards `deps.http` only. */
  publishHttp: GithubHttp = deps.http,
  aside: {
    /** The hook a big review calls between its passes; absent, it runs to its end without a gap. */
    standAside?: StandAside
    /** Set when this review runs beside a big one that stands aside: it claims only what `Beside` allows. */
    beside?: Beside
    /** With two or more places: leaves the desk for the checkout and the passes (reviewPool.ts). */
    away?: Away
    /** With two or more places: what claims keep between them (one big review, retries after the others). */
    atOnce?: AtOnce
  } = {},
): Promise<TurnResult> {
  const { config, store, context } = state
  const { clock, app } = context.ports
  // with no pass summary to lead with (reviews run side by side), a line is the review's own words
  const say = (line: string): void => context.io.out(`${line.replace(/^; /, '')}\n`)
  const log = (event: HistoryEvent): void => logEvent(state, event)

  let job
  try {
    job = await claimReviewJob(deps, dry, aside.beside, aside.atOnce)
  } catch (error) {
    let kind: FailureKind
    if (error instanceof GithubError) kind = error.kind
    else if (error instanceof TokenUnavailableError)
      kind = error.account ? 'account_unavailable' : 'token_unavailable'
    else throw error
    if (stop.aborted) {
      say(`${prefix}; stopped before a review started`)
      return { code: STOPPED, ran: false }
    }
    const fate = failedItsJob(error) ? 'the job is now failed' : 'the job stays queued'
    if (error instanceof GithubError && error.reserved) {
      say(
        `${prefix}; no review: your reserve_requests holds the background checks until the hourly reset; ${fate}`,
      )
      return {
        code: EXIT_FAILED,
        ran: false,
        claimFailure: kind,
        claimReserved: true,
      }
    }
    say(`${prefix}; no review: ${watchFailureDetail({ kind, message: error.message })}; ${fate}`)
    return { code: EXIT_FAILED, ran: false, claimFailure: kind }
  }
  if (job === undefined) {
    if (stop.aborted) {
      say(`${prefix}; stopped before a review started`)
      return { code: STOPPED, ran: false }
    }
    // beside a big review, finding nothing that may run now is the ordinary end of a gap
    const heldBack = (aside.atOnce?.passed.size ?? 0) + (aside.atOnce?.resting.size ?? 0)
    if (aside.beside === undefined && heldBack === 0)
      say(`${prefix}; no review: the queued pull requests are no longer to be reviewed`)
    return { code: EXIT_OK, ran: false }
  }

  const label = `${job.repo.owner}/${job.repo.name}#${job.number}`
  const target = {
    repo: `${job.repo.owner}/${job.repo.name}`.toLowerCase(),
    number: job.number,
    headSha: job.headSha,
  }
  const notified: NotifiedJob = {
    jobId: job.jobId,
    repo: target.repo,
    number: job.number,
    headSha: job.headSha,
    title: job.title,
  }
  const ticket = scheduling.recordStart()
  // a review that started and goes back to the queue is finished although its request is used up, on this head or next
  const keep = (): void => settle(() => void (dry || store.markBegan(job.jobId)))
  const owned = await notesForReview(context.ports.app.profile, target.repo)
  const notes = owned.ok ? owned.notes.map((note) => shownNote(note, 'repository', owned.repo)) : []
  const started =
    aside.beside === undefined ? REVIEW_STARTED : `${REVIEW_STARTED} ${BESIDE_A_BIG_ONE}`
  log({
    kind: 'review_started',
    ...target,
    detail: !owned.ok
      ? `${started}; ${NOTES_UNREAD}`
      : owned.capped
        ? `${started}; ${NOTES_CAPPED}`
        : started,
  })
  const { standAside } = aside
  // Claude Code can put the signed-in account's address into the model's context: it is read before every review, so
  // the account in force is known to the cleaners.
  const accountRead = await rememberAccount(context.ports, stop)

  const repoSettings = resolveRepo(deps.config, target.repo).settings
  // never approved, so nothing of the approval path is prepared or paid for
  const own = isOwnPull(job.author, watcherState(store, deps.account).login)
  /** What the publish step decides from, read as they are when asked: before a second reading, and again at the end. */
  const decisionFacts = () => ({
    foldDuplicates: config.publishing.foldDuplicates,
    earlierScan: () => scanHeldAt(store.listReviewRecords(target.repo, job.number), job.headSha),
    publish: resolveRepo(deps.config, target.repo).settings.publish,
    ownPulls: ownPullRequestsFor(deps.config, target.repo),
    state: watcherState(store, deps.account),
    http: publishHttp,
    sleep: (ms: number) => context.ports.sleeper.sleep(ms, stop),
    readState: (repo: string, number: number) =>
      readPrState(
        publishHttp,
        repo,
        number,
        (ms) => context.ports.sleeper.sleep(ms, stop),
        headAgeOf(store, () => clock.now(), repo, number),
      ),
    requests: {
      enabled: repoSettings.requestChanges,
      levels: repoSettings.requestLevels,
      ownerSwitch: requestChangesOnAtStart(store),
      live: () => store.liveChangeRequest(target.repo, job.number),
      ids: () => store.changeRequestIds(target.repo, job.number),
    },
  })
  /** What taking a standing request back reads of the moment, for a review that set these findings aside. */
  const takeBackFacts = (aside: PanelResult['dismissed']) => ({
    dry,
    pausedNow: () => pausedNow(store),
    readPostSettings: () => postSettingsNow(state, target.repo),
    ...((aside ?? []).length === 0
      ? {}
      : {
          dismissalsStandNow: () =>
            stillSetAside(aside ?? [], store.listDismissals(target.repo, job.number)),
        }),
    // a note beyond the newest ones a review is given reads as gone here: the safe direction
    noteIdsNow: async () => {
      const present = await notesForReview(context.ports.app.profile, target.repo)
      return present.ok ? new Set(present.notes.map((note) => note.id)) : null
    },
  })
  const dismissed = new Map<string, DismissedFacts>(
    [...liveDismissals(store.listDismissals(target.repo, job.number))].map(([key, entry]) => [
      key,
      { at: entry.dismissedAt, severity: entry.severity, security: entry.security },
    ]),
  )
  const lastRecord = store.getLatestReviewRecord(target.repo, job.number)
  const split = splitDismissedEarlier(
    earlierFindingsOf(
      lastRecord,
      {
        refutedHoldsApproval: repoSettings.refutedHoldsApproval,
        loweredHoldsApproval: repoSettings.loweredHoldsApproval,
      },
      store.listReviewRecords(target.repo, job.number),
    ),
    dismissed,
  )
  // A finding an earlier review's note set aside stays set aside while that note is still given to reviews.
  const noteSplit = splitNoteAsideEarlier(split.open, notes, target.repo)
  // What the record links as one problem is checked once; a part set aside above stays out of it.
  const earlier = joinLinkedEarlier(noteSplit.open, lastRecord)
  let noteQuoted = false
  // Between passes a review asks whether its pull request was closed or merged and, when nobody asked for it, whether
  // it moved on; a dry run posts nothing and an owner-asked review is the owner's to cut short, so for those only a
  // close counts.
  const moved: { to: string | null } = { to: null }
  const closeOnly = dry || job.ownerAsked === true
  const watch = headWatch({
    http: deps.http,
    // A time limit runs on the deadlines clock, never the loop's pacing sleeper.
    sleep: (ms, signal) => context.ports.deadlines.sleep(ms, signal),
    owner: job.repo.owner,
    name: job.repo.name,
    number: job.number,
    head: job.headSha,
    signal: stop,
  })
  const away: Away = aside.away ?? ((work) => work())
  // Away from the desk a review reads GitHub and the store, and writes only what is its own run's.
  const result = await away(() =>
    app.reviewer(config)(
      job,
      {
        ...scheduling.panelOptions(),
        keptPasses: {
          version: context.ports.setup.version,
          base: job.baseRef,
          now: () => clock.now(),
          find: (hash) => store.findKeptPass(target.repo, job.number, hash, clock.now()),
          save: (row) => store.saveKeptPass(target.repo, job.number, row),
        },
        // a dry run is one review asked for as it is: it does not give way
        ...(standAside === undefined || dry ? {} : { standAside: () => standAside(job.jobId) }),
        ...(earlier.length === 0 ? {} : { earlier }),
        ...(dismissed.size === 0 ? {} : { dismissed }),
        ...(notes.length === 0
          ? {}
          : {
              notes: { list: notes, repo: target.repo },
              onNoteQuoted: () => void (noteQuoted = true),
            }),
        ...(noteSplit.aside.length === 0 ? {} : { noteAsideEarlier: noteSplit.aside }),
        ...(split.aside.length === 0 ? {} : { dismissedEarlier: split.aside }),
        pullEnded: closeOnly
          ? async () => ((await watch.ended()) === 'closed' ? 'closed' : null)
          : watch.ended,
        ...(closeOnly
          ? {}
          : {
              headMoved: async () => {
                const sha = await watch()
                if (sha !== null) moved.to = sha
                return sha
              },
            }),
        topup: repoSettings.topup,
        readDocsAndTests: repoSettings.readDocsAndTests,
        approvalMode: repoSettings.approvalMode,
        refutedHoldsApproval: repoSettings.refutedHoldsApproval,
        loweredHoldsApproval: repoSettings.loweredHoldsApproval,
        approvalPossible:
          !own &&
          repoSettings.approve &&
          repoSettings.approveRequiresFullRead &&
          repoSettings.publish === 'post' &&
          approvalsOnAtStart(store),
        // not the owner's switch: it can be turned on while the review runs
        approvingRepository:
          !own &&
          repoSettings.approve &&
          repoSettings.publish === 'post' &&
          job.commentOnly === undefined,
        wouldRequest: (look) =>
          wouldRequest({
            job,
            clock,
            ...look,
            ...decisionFacts(),
            ...takeBackFacts(look.panel.dismissed),
            approval: approvalStepInput(
              store,
              deps.config,
              target,
              () => clock.now(),
              context.ports.approvalSwitchOverride,
            ),
            gates: {
              ownerSwitchNow: () => requestChangesOn(store.getState()),
              live: () => store.liveChangeRequest(target.repo, job.number),
              stuck: () => store.hasStuckChangeRequest(target.repo),
              dismissedByOwner: () => store.hasOwnerDismissedRequest(target.repo, job.number),
            },
          }),
        // Asked of the publish step's own decision, over the same facts it will read, before a second reading is paid for.
        wouldApprove: (look) =>
          wouldApprove({
            job,
            clock,
            ...look,
            ...decisionFacts(),
            approval: approvalStepInput(
              store,
              deps.config,
              target,
              () => clock.now(),
              context.ports.approvalSwitchOverride,
            ),
          }),
      },
      stop,
      // Observed and guarded like the watch pass's reads, so the reserve holds them back and learns from them.
      deps.http,
    ),
  )
  const record = summarizeReview(result)
  const now = clock.now()
  // The passes used the owner's Claude whatever became of the attempt, so they are recorded before anything else.
  settle(() => {
    const passes = result.passUsage ?? []
    const attempt = store.recordUsage(
      {
        jobId: job.jobId,
        repo: target.repo,
        number: job.number,
        outcome: record.ok
          ? stop.aborted
            ? 'stopped'
            : 'done'
          : ['aborted', 'head-moved', 'pull-request-closed'].includes(record.failure.kind)
            ? 'stopped'
            : 'failed',
      },
      passes,
      now,
    )
    if (attempt > 0) {
      const totals = sumUsage(passes.map((p) => p.usage))
      const again = passes.filter((p) => p.askedAgain === true).map((p) => p.pass)
      const lookups = passes.reduce((sum, pass) => sum + (pass.lookups ?? 0), 0)
      const detail = attemptSentence(attempt, totals, again, lookups)
      log({ kind: 'review_usage', ...target, detail })
    }
  })

  // Every pass that reads the notes was built, so the notes count as used once for this review.
  if (record.ok && !stop.aborted && notes.length > 0 && ranFinders(record.panel.lenses)) {
    settle(() =>
      store.markNotesShown(
        notes.map((n) => n.id),
        now,
      ),
    )
  }

  // Each finding a note set aside in this review counts for that note (one carried from an earlier review is not counted again).
  if (record.ok && !stop.aborted) {
    const fresh = (record.panel.noteAside ?? [])
      .filter((one) => !one.carried)
      .map((one) => one.noteId)
    if (fresh.length > 0) settle(() => store.markNotesSetAside(fresh, now))
  }

  if (record.ok) {
    if (stop.aborted) {
      // A stop that arrived while the review ran: nothing is written to GitHub after it.
      keep()
      settle(() => store.abandonClaim(job.jobId, now, ticket.day))
      log({
        kind: 'review_requeued',
        ...target,
        detail: 'the review was stopped: back in the queue',
      })
      say(`${prefix}; review: ${label} was stopped and is back in the queue`)
      return { code: STOPPED, ran: true }
    }
    // One gate for the whole publish attempt: the stop is looked at once, at the approval record or the first write,
    // whichever comes first. A stop before it sends nothing and the job is queued again; after it, the attempt finishes.
    const gate = attemptGate(stop)
    const approval = approvalStepInput(
      store,
      deps.config,
      target,
      () => clock.now(),
      context.ports.approvalSwitchOverride,
    )
    const facts = decisionFacts()
    // asked again when `claude` did not say who is signed in before the review: nothing is written before this
    if (!accountRead) await rememberAccount(context.ports, stop)
    const step = await publishStep({
      job,
      panel: record.panel,
      diff: record.diff,
      ...(record.pullText === undefined ? {} : { pullText: record.pullText }),
      ...facts,
      // an answered point gets no second comment; read through the guarded port, so several reviews share the reserve
      answers: {
        reviews: () => store.listReviewRecords(target.repo, job.number),
        read: async () => {
          const threads = await timedThreadRead(deps.http, target.repo, job.number, {
            sleep: (ms, signal) => context.ports.deadlines.sleep(ms, signal),
            stop,
          })
          if (!threads.known || !threads.complete) {
            const why = threads.known ? 'there are too many of them' : threads.why
            log({
              kind: 'review_done',
              ...target,
              detail: `points already answered may be raised again: the answers in the review threads could not all be read (${why})`,
            })
          }
          return threads
        },
      },
      footerFiles: config.limits.footerFiles,
      ...(context.ports.setup.prowletAddress === undefined
        ? {}
        : { prowletAddress: context.ports.setup.prowletAddress }),
      foldNits: config.publishing.foldNits,
      fixFirst: config.publishing.fixFirst,
      nitDetail: config.publishing.nitDetail,
      diagrams: config.publishing.diagrams,
      footerStyle: config.publishing.footerStyle,
      clock,
      approval: {
        ...approval,
        logApproval: () => {
          // A throw here sends the publisher down its Comment path, whose write the gate then refuses.
          if (!gate.admit()) throw new Error('a stop was requested')
          return approval.logApproval()
        },
      },
      requests: {
        ...facts.requests,
        ownerSwitchNow: () => requestChangesOn(store.getState()),
        stuck: () => store.hasStuckChangeRequest(target.repo),
        dismissedByOwner: () => store.hasOwnerDismissedRequest(target.repo, job.number),
        toldBefore: (sentence) =>
          store
            .listPullNotifications(target.repo, job.number, 200)
            .some((n) => n.summary?.includes(sentence) === true),
        told: (reviewId) =>
          store
            .listPullNotifications(target.repo, job.number, 200)
            .some((n) => n.reviewId === String(reviewId)),
        refresh: async () => {
          const viewer = store.getState().login
          const row = store.liveChangeRequest(target.repo, job.number)
          if (viewer === null || row === null) return
          await settleIfGone({ http: publishHttp, store, viewer, now: clock.now() }, row)
        },
        rowForHead: () =>
          store.newestChangeRequest(target.repo, job.number)?.headSha === job.headSha,
        dismissalsNow: () => store.listDismissals(target.repo, job.number),
        log: ({ repositoryId, findingKeys, headSha }) => {
          // A throw here sends the publisher down its Comment path, whose write the gate then refuses.
          if (!gate.admit()) throw new Error('a stop was requested')
          const logged = store.logChangeRequest({
            jobId: job.jobId,
            repo: target.repo,
            number: job.number,
            headSha: headSha ?? job.headSha,
            repositoryId,
            now: clock.now(),
            findingKeys,
          })
          // A death after the request is sent must leave the findings it rests on, or no later review is asked about them.
          if (logged === 'logged') {
            settle(() => {
              const kept = buildReviewRecord({
                job,
                panel: record.panel,
                passUsage: result.passUsage ?? [],
                step: {},
                foldDuplicates: config.publishing.foldDuplicates,
                now: clock.now(),
              })
              store.saveReviewRecord({
                ...kept,
                coverage: { ...kept.coverage, requestIntent: true },
              })
            })
          }
          return logged
        },
        record: (reviewId) => store.recordChangeRequest(job.jobId, reviewId, clock.now()),
        notMade: () => store.settleChangeRequest(job.jobId, 'not_found', clock.now()),
        tookBack: (detail) => log({ kind: 'review_done', ...target, detail }),
        noteFixed: (row, keys) => store.noteFixedRequestKeys(row.jobId, keys),
        clear: (row, why) => {
          const viewer = store.getState().login
          return viewer === null
            ? Promise.resolve({ kind: 'unreadable' as const })
            : clearRequest(
                {
                  http: publishHttp,
                  writer: () => app.approvalWriter(gate),
                  store,
                  now: clock.now(),
                  viewer,
                  pausedNow: () => pausedNow(store),
                },
                row,
                why,
                job.headSha,
              )
        },
      },
      ...takeBackFacts(record.panel.dismissed),
      notified,
      now: clock.now(),
      writer: () => app.approvalWriter(gate),
      requestWriter: () => app.requestWriter(gate),
    })
    if (step.stopped === true) {
      // A stop that arrived during the publish step's reads, before its first write: nothing was sent, so the job is queued again.
      keep()
      settle(() => store.abandonClaim(job.jobId, clock.now(), ticket.day))
      log({
        kind: 'review_requeued',
        ...target,
        detail: 'the review was stopped: back in the queue',
      })
      say(`${prefix}; review: ${label} was stopped and is back in the queue`)
      return { code: STOPPED, ran: true }
    }
    if (step.moved === true) {
      const asked = job.asked > 0
      keep()
      settle(() => {
        // a review that was asked for again costs no part of the day's cap a second time
        if (!asked) return store.requeue(job.jobId, clock.now())
        store.abandonClaim(job.jobId, clock.now(), ticket.day)
        store.sendBack(job.jobId, clock.now())
      })
      log({
        kind: 'review_requeued',
        ...target,
        detail: `back in the queue: the pull request changed during the review${asked ? ' you asked for again' : ''}`,
      })
      say(`${prefix}; review: ${label} moved during the review and is back in the queue`)
      return { code: EXIT_OK, ran: false, moved: true }
    }
    const doneAt = clock.now()
    finishReviewed(state, job.jobId, target, record.findings, dry, step, doneAt, notified, () =>
      buildReviewRecord({
        job,
        panel: record.panel,
        passUsage: result.passUsage ?? [],
        step,
        foldDuplicates: config.publishing.foldDuplicates,
        now: doneAt,
      }),
    )
    const details = reviewDetails(
      record.panel,
      noteQuoted,
      noteAsideHolds(repoSettings.noteAsideHoldsApproval),
    )
    const sentence = reviewSentence(step.note, record.findings, dry, details, step.reviewId)
    settle(() => {
      scheduling.recordSuccess(ticket)
      store.patchState({ lastReview: { at: doneAt, dry } })
      log({ kind: 'review_done', ...target, detail: sentence })
    })
    say(`${prefix}; review: ${label} ${shortSha(job.headSha)} ${sentence}`)
    return { code: EXIT_OK, ran: true }
  }

  const { failure } = record
  keep()
  // An owner's stop that arrived with the answer wins: the job goes back as for any stop and the run exits as stopped.
  const closed = failure.kind === 'pull-request-closed'
  const movedTo = failure.kind === 'head-moved' ? moved.to : null
  if ((closed || movedTo !== null) && !stop.aborted) {
    // The pull request was closed or has a newer head: nothing was posted (what was spent is recorded above) and nothing
    // failed. The job goes back and the pull request is read again, which retires the job: as dropped for a closed one
    // (a reopened one is found again), as superseded for a new head, which is queued.
    const why =
      movedTo === null
        ? 'the pull request was closed without merging'
        : `new commits arrived (now ${shortSha(movedTo)})`
    settle(() => {
      store.requeue(job.jobId, now)
      store.recordPending(
        [
          {
            repo: target.repo,
            number: job.number,
            source: 'search',
            listed: false,
            requestAt: null,
            eventAt: null,
            seenUpdatedAt: null,
          },
        ],
        now,
      )
    })
    log({
      kind: 'review_done',
      ...target,
      detail: closed ? `review stopped: ${why}` : `review stopped: ${why} during the review`,
    })
    say(`${prefix}; review: ${label} ${shortSha(job.headSha)} stopped, ${why}`)
    return { code: EXIT_OK, ran: false, moved: true }
  }
  if (closed || failure.kind === 'aborted' || failure.kind === 'head-moved') {
    store.abandonClaim(job.jobId, now, ticket.day)
    log({ kind: 'review_requeued', ...target, detail: 'the review was stopped: back in the queue' })
    say(`${prefix}; review: ${label} was stopped and is back in the queue`)
    return { code: stop.aborted ? STOPPED : EXIT_FAILED, ran: true }
  }
  if (failure.kind === 'pull-request-moved') {
    store.abandonClaim(job.jobId, now, ticket.day)
    store.sendBack(job.jobId, now)
    log({
      kind: 'review_requeued',
      ...target,
      detail: 'back in the queue: the pull request changed before the review began',
    })
    say(`${prefix}; review: ${label} moved since it was claimed and is back in the queue`)
    return { code: EXIT_OK, ran: false, moved: true }
  }
  if (
    failure.kind === 'too-big' ||
    failure.kind === 'scan-overflow' ||
    failure.kind === 'prompt-too-large' ||
    failure.kind === 'review-md-hit' ||
    failure.kind === 'unreadable-tree' ||
    failure.kind === 'files-too-large' ||
    failure.kind === 'sanitize-failed' ||
    failure.kind === 'outside-read'
  ) {
    // Nothing about the engine is wrong, and no retry could change the diff's size or make the model take a prompt it was too large for, the file's
    // text or the names in the tree (or make a pass that opened a path outside its checkout safe to
    // run again), so the job ends here and never reaches the breaker; the owner is told in the
    // same transaction. A new push, or `prowlet review` once REVIEW.md is fixed, asks again.
    const sentence = failureSentence(engineReason(failure.kind), own)
    const told = (raised: NewNotification): NewNotification =>
      own ? { ...raised, summary: sentence } : raised
    store.releaseClaim(
      job.jobId,
      now,
      engineReason(failure.kind),
      1,
      told(
        failure.kind === 'too-big'
          ? tooBigNotification(notified, now, dry)
          : failure.kind === 'prompt-too-large'
            ? promptTooLargeNotification(notified, now, dry)
            : failure.kind === 'review-md-hit'
              ? reviewMdHitNotification(notified, now, dry)
              : failure.kind === 'scan-overflow'
                ? scanOverflowNotification(notified, now, dry)
                : failure.kind === 'outside-read'
                  ? outsideReadNotification(notified, now, dry)
                  : unreadableTreeNotification(notified, failure.kind, now, dry),
      ),
    )
    log({
      kind: 'review_failed',
      ...target,
      detail: `review failed, left to you: ${failure.detail}`,
    })
    say(`${prefix}; review: ${label} failed: ${sentence}`)
    return { code: EXIT_FAILED, ran: true }
  }
  if (failure.kind === 'budget') {
    // The same pull request at the same budget fails the same way, so there is no second attempt, and
    // the breaker (for failures that hit every review) never hears of it. A new push, a changed
    // `review_budget_usd` (the next start queues it again) or `prowlet review` tries again.
    const budgetUsd = config.schedule.reviewBudgetUsd
    // A large pull request says which setting held its parts; nothing queues it again but the owner.
    const reason = failure.big ? bigBudgetReason(failure.big) : budgetReason(budgetUsd)
    store.releaseClaim(job.jobId, now, reason, 1, {
      ...budgetNotification(notified, budgetUsd, now, dry),
      summary: failureSentence(reason, own),
    })
    log({
      kind: 'review_failed',
      ...target,
      detail: `review failed, left to you: ${failureSentence(reason, own)}`,
    })
    say(`${prefix}; review: ${label} failed: ${failureSentence(reason, own)}`)
    return { code: EXIT_FAILED, ran: true }
  }
  const zone = config.schedule.timeZone
  if (failure.disagree !== undefined) {
    log({
      kind: 'usage_limit',
      ...target,
      detail:
        failure.disagree === 'signal-without-limit'
          ? 'taken as a short slowdown: Claude signalled a rate limit, but its words are not a usage limit'
          : 'taken as a usage limit: Claude said so in words, but its run showed no rate-limit signal',
    })
  }
  if (failure.tail !== undefined) {
    const kept = {
      at: now,
      job: `${target.repo}#${target.number}`,
      kind: failure.kind,
      detail: failure.detail,
      tail: failure.tail,
    }
    // A recognised usage limit keeps its raw text in its own entry, so it never overwrites an unrecognised failure.
    store.patchState(
      failure.kind === 'usage-limit' ? { lastLimitTail: kept } : { lastUnrecognisedFailure: kept },
    )
  }
  const failed = failedNotification(notified, failure.kind, now, dry)
  const outcome = scheduling.onFailure(job.jobId, ticket, failure, failed)
  if (outcome === 'gave-up') {
    say(
      `${prefix}; review: ${label} hit the Claude usage limit again; it keeps coming back, so reviews are paused until \`prowlet resume\``,
    )
    return { code: EXIT_FAILED, ran: true }
  }
  if (outcome === 'throttled') {
    say(
      `${prefix}; review: ${label} was rate-limited by Claude and is back in the queue; reviews are held for a few minutes`,
    )
    return { code: EXIT_FAILED, ran: true }
  }
  if (outcome === 'paused') {
    const pause = scheduling.activePause()
    const until = pause === null ? '' : ` until ${formatLocal(pause.until, zone)}`
    log({
      kind: 'usage_limit',
      ...target,
      detail: `the Claude usage limit was reached: queue paused${until}; ${MAY_BE_SOONER}`,
    })
    say(
      `${prefix}; review: ${label} hit the Claude usage limit; the queue is paused${until}; ${MAY_BE_SOONER}`,
    )
    return { code: EXIT_FAILED, ran: true }
  }
  const reason = engineReason(failure.kind)
  if (outcome === 'tripped' || outcome === 'given-up') {
    const givenUp = outcome === 'given-up'
    const hold = scheduling.breakerHold()
    const until = hold === null ? '' : ` until ${formatLocal(hold, zone)}`
    log({
      kind: 'review_failed',
      ...target,
      detail: givenUp
        ? `review failed, given up after ${attemptCount(config.retries.claimAttempts)}: ${failure.detail}; reviews are paused${until}`
        : `review failed, stays queued: ${failure.detail}; reviews are paused${until}`,
    })
    if (scheduling.takeBreakerAlert()) {
      log({
        kind: 'circuit_breaker',
        repo: null,
        number: null,
        headSha: null,
        detail: `reviews keep failing across pull requests: paused${until}; a review that works clears it`,
      })
      raiseBreakerAlert(state, dry)
    }
    say(
      `${prefix}; review: ${label} failed: ${failureSentence(reason)}; reviews are paused${until} after failing in a row, and ${givenUp ? 'it is given up' : 'it stays queued'}`,
    )
    return { code: EXIT_FAILED, ran: true }
  }
  const final = store.releaseClaim(job.jobId, now, reason, config.retries.claimAttempts, failed)
  if (final === 'requeued' && aside.atOnce !== undefined) {
    // one the start could not put back never ends here, so nothing waits for it
    const stuck = aside.atOnce.held
    const others = store
      .listJobs(['reviewing'])
      .map((other) => other.id)
      .filter((id) => !stuck.includes(id))
    if (others.length > 0) {
      aside.atOnce.resting.set(job.jobId, new Set(others))
      noteResting(store, aside.atOnce.resting)
    }
  }
  const became =
    final === 'failed'
      ? `given up after ${attemptCount(config.retries.claimAttempts)}`
      : 'back in the queue'
  const detail = `review failed, ${became}: ${failure.detail}`
  log({ kind: 'review_failed', ...target, detail })
  say(
    `${prefix}; review: ${label} failed: ${failureSentence(reason)}${final === 'failed' ? '; given up' : '; it stays queued'}`,
  )
  return { code: EXIT_FAILED, ran: true }
}

/**
 * What `run --once` and `start` both do around their work: take the single-instance lock (busy:
 * say so, exit 0), listen for stop signals, run `work` with the settings and the open state
 * database, then release the lock on every way out. A stop request that arrived turns the
 * result into 130, 143 or 129 whenever `work` reports `STOPPED`.
 */
export async function underLock(
  context: CommandContext,
  work: (state: State, stop: AbortSignal) => Promise<number>,
  busyCode: number = EXIT_OK,
): Promise<number> {
  let lock
  try {
    lock = await context.ports.app.lock.acquire()
  } catch (error) {
    context.io.err(`prowlet: ${lockFailureSentence(error)}\n`)
    return EXIT_FAILED
  }
  if (!lock.ok) {
    context.io.out(`PRowlet is already running (process ${lock.heldBy}); see \`prowlet status\`\n`)
    return busyCode
  }
  const stop = new AbortController()
  let received: StopSignal | null = null
  const unsubscribe = context.ports.signals.subscribe((signal) => {
    received ??= signal
    stop.abort()
  })
  let code = EXIT_FAILED
  let thrown: unknown
  let threw = false
  try {
    code = await withState(context, (state) => work(state, stop.signal))
    if (code === STOPPED && received !== null) code = stopCode(received)
  } catch (error) {
    threw = true
    thrown = error
  }
  unsubscribe()
  let released = true
  try {
    await lock.release()
  } catch (error) {
    released = false
    context.io.err(`prowlet: the lock file could not be removed (${errorCodeOf(error)})\n`)
  }
  if (threw) throw thrown
  return !released && code === EXIT_OK ? EXIT_FAILED : code
}
