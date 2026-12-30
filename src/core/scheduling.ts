// The scheduler's working parts behind one small API, for the command that runs reviews:
//
//   nextAction() ─► [a usage-limit wait in force, a check due: 15 minutes, or another account signed in: one small check]
//                 ─► run? ──► [a usage-limit wait just ended: one small check first] ──► claim a job
//                      │                                                                      │
//                      └─ wait / idle                                        recordStart() ──► the panel (.., panelOptions())
//                                                                                              │
//                                                                      ok ──► recordSuccess(ticket)
//                                                          failed ──► onFailure(job, ticket, failure)
//                                                                       │ a `usage-limit` failure: pause the queue,
//                                                                       │ job back to queued, no attempt counted,
//                                                                       │ not counted against the cap; the limit
//                                                                       │ coming back five times in a row (the
//                                                                       │ sixth limit) pauses PRowlet itself
//                                                                       ├ a `throttle` (rate-limit signal, no limit):
//                                                                       │ job back, no attempt, reviews held 2, 4, 8
//                                                                       │ minutes; a fourth in a row is ordinary
//                                                                       ├ an `admin-pause`: ordinary, plus one notice
//                                                                       ├ an ordinary failure that trips the circuit
//                                                                       │ breaker: 'tripped', job back, no attempt (from
//                                                                       │ its second give-back in a row, if some review
//                                                                       │ succeeded since its last one, and from its third
//                                                                       │ when the failed run used the seat: an attempt, and
//                                                                       │ 'given-up' once its attempts are spent),
//                                                                       │ reviews held for a while (breaker.ts)
//                                                                       └ anything else: 'ordinary', the
//                                                                         caller releases the claim as usual
//
// With two or more places reviews overlap: a success clears only what was recorded before it began, and failures of
// reviews that ran together count once (reviewOrder.ts). The breaker still notes the others, so that an outage that
// ends every review pauses before any job has used up its attempts (breaker.ts). Once it has paused, reviews start one
// at a time, as with one place, until one works.
//
// It reads what it needs from the state database and the clock and asks the session detector
// (the one effect) only when everything else would let a review start.

import { breakerFailure, breakerHold, readBreaker, INITIAL_BREAKER } from './breaker.js'
import type { Clock, Rng } from './ports.js'
import type { EngineFailure } from './engineTypes.js'
import type { InteractiveState } from './interactive.js'
import type { Limits } from './limits.js'
import { DEFAULT_REVIEW_SETTINGS } from './reviewSettings.js'
import type { ReviewSettings } from './reviewSettings.js'
import type { PanelOptions } from './panel.js'
import type { ClearCheck } from './runner.js'
import { engineReason, INTERRUPTED_ALONE_MS, wasInterrupted } from './history.js'
import { decide, inQuietHours, panelOptionsFor, reviewPlaces } from './scheduler.js'
import type { NextAction, ScheduleConfig } from './scheduler.js'
import type { Retries, Timeouts } from './giveUp.js'
import type { NewNotification } from './notifications.js'
import {
  afterCheckFailed,
  earlyCheckDue,
  pauseAfterLimit,
  readThrottle,
  readUsagePause,
  throttleFailure,
  THROTTLE_HOLD_MS,
} from './usageLimit.js'
import type { UsagePause } from './usageLimit.js'
import { HELD, readReviewOrder } from './reviewOrder.js'
import type { Held } from './reviewOrder.js'
import { readStoredReserve } from './reserve.js'
import { firstReviewWaits } from './firstReviewWait.js'
import type { WatchStore } from './watch-ports.js'
import type { WatchConfig } from './watch-scope.js'
import { waitingBehindReview } from './underReview.js'
import { localDay } from './zonedTime.js'
import {
  OWN_HELD_MOST_MS,
  colleagueDueSoon,
  givesWay,
  keptForColleagues,
  ownPlacesTaken,
  pullName,
} from './ownQueue.js'
import type { QueuedJob } from './watch-types.js'

/** Failures that can only come after the model ran and was billed. The others (a signed-out `claude`, an outage, a refused checkout) cost nothing unless their envelope reported a cost. */
const SEAT_KINDS: ReadonlySet<string> = new Set([
  'timeout',
  'truncated',
  'killed-by-signal',
  'not-json',
  'bad-envelope',
  'forbidden-tool',
  'budget',
  'bad-findings',
  'bad-verdicts',
  'bad-cross',
])

/** The pause with no check asked for or due to a switch: the one that is running is it. */
function withoutAsk(pause: UsagePause): UsagePause {
  const rest = { ...pause }
  delete rest.asked
  delete rest.switched
  return rest
}

/** Looks for the owner's open Claude Code sessions. It never throws: a failure is `unknown`. */
export type SessionDetector = {
  detect(): Promise<InteractiveState>
}

export type SchedulingStore = Pick<
  WatchStore,
  | 'getState'
  | 'patchState'
  | 'listJobs'
  | 'pullFirstSeenAt'
  | 'holdForUsageLimit'
  | 'reviewsOn'
  | 'addReviews'
  | 'abandonClaim'
>

/** Something worth logging that the scheduler cannot log itself (it has no logger). */
export type SchedulingCondition =
  | { kind: 'usage-limit-state-malformed' }
  /** The limit came back `[retries] usage_limit_repeats` times in a row: PRowlet paused itself and keeps the queue. Raised once, when it happens. */
  | { kind: 'usage-limit-gave-up'; scope: string; relimits: number }
  /** A run showed that an administrator switched Claude off for the account. Raised once per episode. */
  | { kind: 'admin-pause' }
  /** A rate-limit signal without a usage limit: the job went back and reviews are held until `until`. */
  | { kind: 'throttle'; streak: number; until: number }
  /** An early check was answered: the wait is over. `stated` when the wait was for a reset Claude had stated. */
  | { kind: 'usage-limit-answered-early'; stated: boolean }
  /** An early check hit a limit with another reset than the stored one, and the wait took it. */
  | { kind: 'usage-limit-reset-moved'; until: number }
  /** Another Claude account is signed in during a wait, and is being asked now. It names neither account. */
  | { kind: 'usage-limit-account-changed' }
  /** A check the owner asked for did not end the wait, which still ends at `until`. */
  | { kind: 'usage-limit-asked'; result: 'limited' | 'failed'; until: number }
  /** What the check at the end of a usage-limit wait found; `until` is the next try or the new pause's end. */
  | {
      kind: 'usage-limit-check'
      outcome: 'answered' | 'limited' | 'failed' | 'resumed-anyway'
      until: number | null
      /** PRowlet pauses itself right after, so no further check runs. */
      givesUp?: boolean
    }

/**
 * What one started review is known by: the local day it was counted on, so a limit can take exactly that count back,
 * and its number in the order reviews began, which says what was recorded after it.
 */
export type StartTicket = { day: string; order: number }

export type Scheduling = {
  /**
   * `besides` is the job of a big review that stands aside: it takes no place. A queued job of a pull request under
   * review never counts as queued.
   */
  nextAction(besides?: number): Promise<NextAction>
  /** Counts a review against today's cap; call it when a job has been claimed and is about to run. */
  recordStart(): StartTicket
  /**
   * A review worked: the seat is evidently available, so the back-off count and the circuit breaker start again. With
   * two or more places only what was recorded before the review began is cleared; with one, everything.
   */
  recordSuccess(ticket: StartTicket): void
  /**
   * A review failed. A `usage-limit` failure pauses the whole queue until its reset (or a back-off),
   * puts the job back as queued with its attempts unchanged, and takes the review back off today's
   * count: returns `paused` (the waits back off up to 3 hours); the limit coming back five times in a row (the sixth limit), with no review that worked between, also pauses
   * PRowlet as `prowlet pause` would and returns `gave-up`. Any other
   * failure goes to the circuit breaker: when it trips (three in a row from at least two jobs) the job
   * goes back as queued (an attempt is counted from its third give-back in a row when the failed run used the Claude seat), the review is taken back off today's count, and
   * `tripped` (or `given-up` when its attempts ran out) is returned; otherwise nothing changes and it returns `ordinary`. Stops, a pull
   * request that moved, a diff too big for one review and a REVIEW.md scan hit are not failures: the caller never
   * passes them here.
   *
   * A throttle or an ordinary failure of a review that was already running when the last one was counted is the same
   * outage: it takes no further step, and its job is released or given back as that one was (with two or more places).
   */
  onFailure(
    jobId: number,
    ticket: StartTicket,
    failure: EngineFailure,
    /** Written in the same transaction when the breaker gives the job up (its attempts ran out). */
    giveUp?: NewNotification,
  ): 'paused' | 'gave-up' | 'throttled' | 'tripped' | 'given-up' | 'ordinary'
  /** When reviews are held by the circuit breaker, until when; else null. */
  breakerHold(): number | null
  /** True once per episode, right after the breaker first trips; the caller writes it to the history. */
  takeBreakerAlert(): boolean
  /** The pause in force now, or null. */
  activePause(): UsagePause | null
  /** The panel's options for the configured per-review budget. */
  panelOptions(): PanelOptions
}

export function createScheduling(deps: {
  clock: Clock
  store: SchedulingStore
  sessions: SessionDetector
  config: ScheduleConfig
  /** The watch settings: each repository's `first_review_wait_minutes`. */
  watch: WatchConfig
  /** A dry run never waits for a head to stand still. */
  dry?: boolean
  /** The owner's `[limits]`; the panel's options follow them. */
  limits: Limits
  /** How long each panel pass may run. */
  timeouts: Timeouts
  /** The owner's `[review]`; absent means the built-in settings. */
  review?: ReviewSettings
  /** When a job or a usage-limit pause is given up on. */
  retries: Pick<Retries, 'claimAttempts' | 'usageLimitRepeats'>
  /** Draws the random part of the wait after a stated reset. */
  rng: Rng
  /** The jobs a killed service left that could not be put back. */
  held?: () => readonly number[]
  /**
   * The small check of a usage-limit wait, on the model given (null for Claude's default). Without it
   * (the `status` command) the scheduler only says the check is due and never runs one.
   */
  clearCheck?: (model: string | null) => (signal?: AbortSignal) => Promise<ClearCheck>
  /** A stop request: it ends a running check, and a check it ended changes nothing. */
  stop?: AbortSignal
  /** Ignore the saved request-reserve hold: `status` sets it when no service is running, so a hold a killed one left says nothing. */
  ignoreSavedReserve?: boolean
  /** Told when the stored pause is not a whole pause and was ignored. */
  onCondition?: (condition: SchedulingCondition) => void
}): Scheduling {
  const { clock, store, sessions, config, rng } = deps

  let reportedMalformed = false
  const storedPause = (): UsagePause | null => {
    const { pause, malformed } = readUsagePause(store.getState().usageLimit, clock.now())
    if (malformed && !reportedMalformed) {
      reportedMalformed = true
      deps.onCondition?.({ kind: 'usage-limit-state-malformed' })
    }
    return pause
  }

  const activePause = (): UsagePause | null => {
    const pause = storedPause()
    return pause !== null && pause.until > clock.now() ? pause : null
  }

  const order = () => readReviewOrder(store.getState().reviewOrder)
  /** Notes that `held` was recorded now, after every review that has begun. */
  const stamp = (held: Held): void => {
    const now = order()
    store.patchState({ reviewOrder: { ...now, [held]: now.begun } })
  }
  // With one place reviews follow one another, except beside a big one that stands aside: there every review that
  // works still clears everything, and every failure counts.
  const several = reviewPlaces(config) > 1
  /** Whether the review was already running when `held` was last recorded. */
  const ranBeside = (held: Held, ticket: StartTicket): boolean =>
    several && ticket.order <= order()[held]

  const heldUntil = (now: number): number | null => {
    const stored = readBreaker(store.getState().breaker)
    const hold = breakerHold(stored, now)
    if (hold !== null && stored.until !== null && hold < stored.until)
      store.patchState({ breaker: { ...stored, until: hold } })
    return hold
  }

  // Reviews that ended with the process gone are read one after another, so the next time only the one that ends it is
  // counted (`releaseInterrupted`). Not for ever: one that cannot be claimed yet does not hold the others to one place.
  const interruptedLately = (jobs: readonly QueuedJob[]): boolean =>
    jobs.some((j) => wasInterrupted(j.failure) && clock.now() - j.updatedAt < INTERRUPTED_ALONE_MS)

  // A pause of the breaker ends with a test, and the test is one review: several at once would each be given back,
  // and from the third give-back on a failure that used the seat costs its pull request an attempt. So one place
  // until a review works. A job a killed service's run may still hold is not one of the reviews that could start.
  const placesNow = (jobs: readonly QueuedJob[]): number => {
    const places = reviewPlaces(config)
    const alone = readBreaker(store.getState().breaker).until !== null || interruptedLately(jobs)
    if (!several || !alone) return places
    const held = new Set(deps.held?.() ?? [])
    const stuck = jobs.filter((j) => j.state === 'reviewing' && held.has(j.id)).length
    return Math.min(places, 1 + stuck)
  }

  const input = (interactive: InteractiveState, besides?: number) => {
    const now = clock.now()
    const jobs = store.listJobs(['queued', 'reviewing'])
    const underReview = new Set(waitingBehindReview(jobs).map((j) => j.id))
    const waits =
      deps.dry === true
        ? { until: new Map<number, number>(), ids: [], earliest: null }
        : firstReviewWaits(store, deps.watch, now)
    const reviewsToday = store.reviewsOn(localDay(now, config.timeZone))
    const { login, followUpReadyAt, ownHeldSince } = store.getState()
    const soon = colleagueDueSoon(jobs, login, waits.until, followUpReadyAt, now)
    // One the claim has not yet seen held still counts, so that the claim runs and notes since when.
    const heldBack = (j: QueuedJob): boolean =>
      soon &&
      now - (ownHeldSince[pullName(j)] ?? -Infinity) < OWN_HELD_MOST_MS &&
      givesWay(j, login)
    // The owner's own do not count as waiting while the rest of the day is kept for colleagues: no claim would take one.
    const kept = keptForColleagues(config.dailyCap, reviewsToday)
    // With two or more places one stays free of his own: while the others are full of them none of his may start.
    const full = ownPlacesTaken(jobs, login, reviewPlaces(config))
    const waitsForColleagues = (j: QueuedJob): boolean =>
      givesWay(j, login) && (kept || full || heldBack(j))
    return {
      now,
      config: { ...config, reviewsAtOnce: placesNow(jobs) },
      queued: jobs.filter(
        (j) =>
          j.state === 'queued' &&
          !waits.until.has(j.id) &&
          !underReview.has(j.id) &&
          !waitsForColleagues(j),
      ).length,
      ownWaiting: jobs.filter(
        (j) =>
          j.state === 'queued' &&
          !waits.until.has(j.id) &&
          !underReview.has(j.id) &&
          waitsForColleagues(j),
      ).length,
      firstReviewReadyAt: waits.earliest,
      // the big one that stands aside takes a place while an interrupted review has to run alone
      running: jobs.filter(
        (j) => j.state === 'reviewing' && (j.id !== besides || interruptedLately(jobs)),
      ).length,
      paused: store.getState().paused,
      pausedFor: store.getState().pausedFor,
      reviewsToday,
      usagePause: storedPause(),
      breakerUntil: heldUntil(now),
      throttleUntil: readThrottle(store.getState().throttle, now)?.until ?? null,
      reserveUntil:
        deps.ignoreSavedReserve === true
          ? null
          : (readStoredReserve(store.getState().requestReserve, now)?.until ?? null),
      interactive,
    }
  }

  let alert = false

  const giveUpNow = (pause: UsagePause, now: number): void => {
    store.patchState({ paused: true, pausedAt: now, pausedFor: 'usage-limit' })
    deps.onCondition?.({
      kind: 'usage-limit-gave-up',
      scope: pause.scope,
      relimits: pause.relimits,
    })
  }

  /** The distinct models a review runs a pass on: the trace's, the tie-break's and the lenses'. */
  const checkModels = (): (string | null)[] => {
    const review = deps.review ?? DEFAULT_REVIEW_SETTINGS
    const trace = review.trace ? [review.traceModel ?? config.reviewModel] : []
    const tiebreak =
      review.lensesDisagree === 'tiebreak' ? [review.tiebreakModel ?? config.reviewModel] : []
    return [...new Set([...trace, ...tiebreak, config.reviewModel])]
  }

  /**
   * A limit can cover one model only, whatever its wording says, so each model the reviews use is
   * asked in turn: limited as soon as one is, answered when none is and at least one answered.
   */
  const ask = async (): Promise<ClearCheck> => {
    let answered = false
    for (const model of checkModels()) {
      let result: ClearCheck = { kind: 'failed' }
      try {
        result = (await deps.clearCheck?.(model)(deps.stop)) ?? result
      } catch {
        // a check that could not be run is a failed one
      }
      if (result.kind === 'limited' || deps.stop?.aborted === true) return result
      answered ||= result.kind === 'answered'
    }
    return { kind: answered ? 'answered' : 'failed' }
  }

  /**
   * The check while a wait is still in force. Only an answer or another stated reset changes the
   * pause: hitting the limit again here is not another limit in a row, so it counts towards nothing.
   * The time is stored before the check starts, so a service that keeps dying does not check at every start.
   */
  const earlyCheck = async (): Promise<void> => {
    if (deps.clearCheck === undefined) return
    const started = clock.now()
    const pause = storedPause()
    if (!earlyCheckDue(pause, started) || pause === null) return
    if (store.getState().paused || store.listJobs(['reviewing']).length > 0) return
    if (config.quietHours !== null && inQuietHours(started, config.quietHours, config.timeZone))
      return
    store.patchState({ usageLimit: { ...withoutAsk(pause), checkedAt: started, checking: true } })
    if (pause.switched === true) deps.onCondition?.({ kind: 'usage-limit-account-changed' })
    const result = await ask()
    // Read again: `resume` may have written while Claude was asked.
    const current = storedPause()
    if (current !== null) {
      delete current.checking
      store.patchState({ usageLimit: current })
    }
    if (current === null || deps.stop?.aborted === true) return
    const now = clock.now()
    const askedAndStill = (found: 'limited' | 'failed'): void => {
      if (pause.asked !== true) return
      deps.onCondition?.({ kind: 'usage-limit-asked', result: found, until: current.until })
    }
    if (result.kind === 'failed') return askedAndStill('failed')
    if (result.kind === 'answered') {
      store.patchState({
        usageLimit: {
          ...withoutAsk(current),
          until: now,
          cleared: true,
          failedChecks: 0,
          early: (current.early ?? 0) + 1,
          wasUntil: current.until,
        },
      })
      deps.onCondition?.({
        kind: 'usage-limit-answered-early',
        stated: current.source === 'reset',
      })
      return
    }
    // Read as a first limit, with today's rules for a reset that is not believed.
    const seen = pauseAfterLimit({
      hit: result.hit,
      now,
      ownerTimeZone: config.timeZone,
      previous: null,
      rng,
    })
    if (seen.source !== 'reset' || seen.resetText === current.resetText) {
      return askedAndStill('limited')
    }
    store.patchState({
      usageLimit: {
        ...current,
        until: seen.until,
        at: now,
        scope: seen.scope,
        source: seen.source,
        resetText: seen.resetText,
        failedChecks: 0,
      },
    })
    deps.onCondition?.({ kind: 'usage-limit-reset-moved', until: seen.until })
  }

  /** What the check at the end of a wait found, applied to the stored pause. */
  const settleCheck = async (pause: UsagePause): Promise<void> => {
    const result = await ask()
    // A stop request ended the check: it says nothing about the seat, so nothing is recorded.
    if (deps.stop?.aborted === true) return
    const now = clock.now()
    if (result.kind === 'answered') {
      store.patchState({ usageLimit: { ...withoutAsk(pause), cleared: true, failedChecks: 0 } })
      deps.onCondition?.({ kind: 'usage-limit-check', outcome: 'answered', until: null })
    } else if (result.kind === 'limited') {
      const again = pauseAfterLimit({
        hit: result.hit,
        now,
        ownerTimeZone: config.timeZone,
        previous: pause,
        rng,
      })
      store.patchState({ usageLimit: again })
      const givesUp = again.relimits >= deps.retries.usageLimitRepeats
      deps.onCondition?.({
        kind: 'usage-limit-check',
        outcome: 'limited',
        until: again.until,
        ...(givesUp ? { givesUp } : {}),
      })
      if (givesUp) giveUpNow(again, now)
    } else {
      const next = afterCheckFailed(pause, now)
      if (next.resume) {
        store.patchState({
          usageLimit: {
            ...withoutAsk(pause),
            cleared: true,
            failedChecks: pause.failedChecks + 1,
          },
        })
        deps.onCondition?.({ kind: 'usage-limit-check', outcome: 'resumed-anyway', until: null })
      } else {
        store.patchState({
          usageLimit: {
            ...withoutAsk(pause),
            until: next.until,
            failedChecks: next.failedChecks,
          },
        })
        deps.onCondition?.({ kind: 'usage-limit-check', outcome: 'failed', until: next.until })
      }
    }
  }

  return {
    async nextAction(besides) {
      await earlyCheck()
      let interactive: InteractiveState = 'closed'
      let decision = decide(input(interactive, besides))
      if (decision.action === 'run' && config.waitForInteractive) {
        try {
          interactive = await sessions.detect()
        } catch {
          interactive = 'unknown'
        }
        decision = decide(input(interactive, besides))
      }
      if (decision.action !== 'run') return decision
      const pause = storedPause()
      if (pause === null || pause.cleared || pause.until > clock.now()) return decision
      if (deps.clearCheck === undefined) {
        return {
          action: 'wait',
          until: null,
          reason: 'usage-limit-check',
          scope: pause.scope,
          resetText: pause.resetText,
        }
      }
      await settleCheck(pause)
      return decide(input(interactive, besides))
    },

    recordStart() {
      const day = localDay(clock.now(), config.timeZone)
      store.addReviews(day, 1)
      const before = order()
      const begun = before.begun + 1
      store.patchState({ reviewOrder: { ...before, begun } })
      return { day, order: begun }
    },

    recordSuccess(ticket) {
      const state = store.getState()
      const stamps = order()
      const clears = (held: Held): boolean => !ranBeside(held, ticket)
      if (clears('usageLimit') && state.usageLimit !== null) store.patchState({ usageLimit: null })
      if (clears('throttle') && state.throttle !== null) store.patchState({ throttle: null })
      if (clears('adminPause') && state.adminPause !== null) store.patchState({ adminPause: null })
      if (clears('breaker') && JSON.stringify(state.breaker) !== JSON.stringify(INITIAL_BREAKER)) {
        store.patchState({ breaker: INITIAL_BREAKER })
      }
      // what is cleared has no stamp any more, so the next failure counts whenever its review began
      const next = { ...stamps }
      for (const held of HELD) if (clears(held)) next[held] = 0
      if (JSON.stringify(next) !== JSON.stringify(stamps)) store.patchState({ reviewOrder: next })
    },

    onFailure(jobId, ticket, failure, giveUp) {
      const now = clock.now()
      const hit = failure.limit
      if (failure.kind === 'throttle') {
        const previous = readThrottle(store.getState().throttle, now)
        if (previous !== null && ranBeside('throttle', ticket)) {
          // a streak past the holds went to the breaker, so this one goes there too
          if (previous.streak <= THROTTLE_HOLD_MS.length) {
            store.abandonClaim(jobId, now, ticket.day)
            return 'throttled'
          }
        } else {
          const next = throttleFailure(previous, now)
          stamp('throttle')
          if (next.hold) {
            store.abandonClaim(jobId, now, ticket.day)
            store.patchState({ throttle: next.throttle })
            deps.onCondition?.({ kind: 'throttle', ...next.throttle })
            return 'throttled'
          }
          store.patchState({ throttle: { streak: next.streak, until: now } })
        }
      }
      if (failure.kind === 'admin-pause') {
        stamp('adminPause')
        if (store.getState().adminPause === null) {
          store.patchState({ adminPause: { at: now } })
          deps.onCondition?.({ kind: 'admin-pause' })
        }
      }
      if (failure.kind === 'usage-limit' && hit === undefined) return 'ordinary'
      if (failure.kind !== 'usage-limit' || hit === undefined) {
        const breaker = readBreaker(store.getState().breaker)
        const beside = ranBeside('breaker', ticket)
        let tripped: boolean
        if (beside && breaker.until !== null) {
          // after a trip every counted failure trips again, so a set end says the last one tripped
          tripped = true
        } else {
          // the failing job is still under review here, so it is one of the open ones
          const open = several ? store.listJobs(['queued', 'reviewing']).length : 0
          const together = several
            ? { beside, most: Math.min(reviewPlaces(config), open) }
            : undefined
          const result = breakerFailure(breaker, jobId, now, together)
          store.patchState({ breaker: result.state })
          // a trip is recorded now too: a review that was running then lifts nothing of it
          if (!beside || result.tripped) stamp('breaker')
          alert ||= result.newEpisode
          tripped = result.tripped
        }
        if (!tripped) return 'ordinary'
        const ended = store.abandonClaim(jobId, now, ticket.day, true, {
          maxAttempts: deps.retries.claimAttempts,
          reason: engineReason(failure.kind),
          seatSpent: SEAT_KINDS.has(failure.kind) || (failure.spentUsd ?? 0) > 0,
          ...(giveUp === undefined ? {} : { notification: giveUp }),
        })
        return ended === 'failed' ? 'given-up' : 'tripped'
      }
      const previous = storedPause()
      const pause = pauseAfterLimit({
        hit,
        now,
        ownerTimeZone: config.timeZone,
        previous,
        rng,
      })
      store.holdForUsageLimit(jobId, pause, now, ticket.day)
      stamp('usageLimit')
      if (pause.relimits >= deps.retries.usageLimitRepeats) {
        giveUpNow(pause, now)
        return 'gave-up'
      }
      return 'paused'
    },

    activePause,

    breakerHold() {
      return breakerHold(readBreaker(store.getState().breaker), clock.now())
    },

    takeBreakerAlert() {
      const was = alert
      alert = false
      return was
    },

    panelOptions() {
      return panelOptionsFor(config, deps.limits, deps.timeouts, deps.review)
    },
  }
}
