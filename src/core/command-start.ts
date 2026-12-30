// `prowlet start [--dry]`: the long-running loop, in this terminal. The loop itself is loop.ts;
// this wires it to the watcher, the scheduler and the review step that `run --once` also uses.
//
//   take the lock (held until the process ends) ─► release interrupted reviews, once
//        │
//        ▼
//   runLoop ─ watch pass at the watcher's own interval ─ scheduler ─ claim and review ─ sleep ─┐
//        ▲        └ every ~5 minutes, after a watch pass that worked: the head-move pass        │
//        └──────────────────────────────────────────────────────────────────────────────────┘
//
// Output is one line when it starts, one for each review and one for each failed pass; a quiet
// pass prints nothing. Ctrl-C (SIGINT), `kill` (SIGTERM) or a closed terminal (SIGHUP) ends a
// sleep at once, aborts the review in flight (the engine ends the whole `claude` process group),
// puts its job back with no attempt counted, releases the lock and exits 130, 143 or 129.
// A failed pass never ends the loop: it is logged as a fixed sentence and the loop goes on after
// the watcher's back-off.
// With `reviews_at_once` above 1, reviews run side by side (reviewPool.ts). While one is under way, every pass leaves
// the pull requests under review alone, a changed config.toml is not applied and nothing new starts until the reviews
// have ended. The retention sweep runs all the same.
//
// config.toml is read again at the start of every turn, so a repository taken off the allow-list
// stops being reviewed within one poll. A file that no longer reads keeps the last good settings
// and adds one history row ("config_unreadable") until it reads again; `prowlet status` then
// reports what is wrong with the file itself. A file that goes missing (init's own advice is to
// move it aside) is treated the same way, so queued jobs are not dropped as "not on the allow-list".
// A file that lost its `[github] account` no longer reads either: the service never runs unpinned.
//
// The read-only local API (localApi.ts, started by command-window.ts) listens beside the loop and is closed when it
// ends; a port it cannot take costs the loop nothing.
//
// The chat worker (askWorker.ts) runs beside the loop too, on its own timer: it answers the questions `prowlet ask`
// stores, one at a time, and a review never makes a question wait. Each question reads config.toml again; the worker
// never touches the review queue, the usage-limit pause or the circuit breaker.
//
// During a usage-limit wait, a look at which Claude account is signed in runs beside the loop (seatLook.ts); a dry run
// has none.
//
// A sender runs beside the loop (notifySender.ts): each turn kicks it and goes on, so a slow
// notification never delays a pass or a review. `--dry` reviews and records but posts and sends
// nothing, exactly as in `run --once`.

import type { CommandContext } from './commands.js'
import { sameLogin } from './account.js'
import { resolveConfig } from './config.js'
import type { ProwletConfig } from './config.js'
import { holdSettingsOf } from './findingDismissals.js'
import { answerTurn } from './askRun.js'
import { createAskWorker } from './askWorker.js'
import { passCounts, passEvents, watchFailureDetail } from './history.js'
import { notesForReview } from './memoryStore.js'
import { DEFAULT_POLL_SECONDS } from './pacing.js'
import { createReserve, readStoredReserve } from './reserve.js'
import { formatLocal } from './zonedTime.js'
import { HEAD_MOVE_EVERY_MS, headMovePass } from './headMovePass.js'
import { runLoop } from './loop.js'
import { createSeatLook, readAccount, readSeat } from './seatLook.js'
import type { Aside } from './loop.js'
import { headAgeOf, readPrState } from './prStateReader.js'
import { createSender } from './notifySender.js'
import { openWindow } from './command-window.js'
import { createClockWatch, recordGithubDate } from './githubDate.js'
import { createRetentionSweeper } from './retentionSweeper.js'
import { reviewOptionsFor, reviewPlaces } from './scheduler.js'
import { createScheduling } from './scheduling.js'
import type { Scheduling } from './scheduling.js'
import { watchOnce } from './watcher.js'
import type { Beside, AtOnce, WatchDeps } from './watcher.js'
import { usage } from './command-common.js'
import type { State } from './command-common.js'
import { attemptGate } from './stopGate.js'
import {
  DRY_NOTE,
  EXIT_BUSY,
  STOPPED,
  claimAndReview,
  endReserveHold,
  logEvent,
  postSettingsNow,
  raiseAccountFailure,
  raiseCondition,
  forgetIdentity,
  reclaimKilledPasses,
  releaseInterruptedReviews,
  requeueBudgetFailures,
  requeueDryReviews,
  underLock,
} from './command-turn.js'

const SYNOPSIS = 'start [--dry]'

/**
 * The config tables the scheduling is built from. Building it and deciding whether a re-read config.toml needs it
 * rebuilt both go through this, so a table `build()` reads through it is one whose change is noticed. A new table
 * belongs here, never read from `state.config` inside `build()`.
 */
const schedulingInputs = (c: ProwletConfig) => ({
  schedule: c.schedule,
  watch: c.watch,
  limits: c.limits,
  timeouts: c.timeouts,
  review: c.review,
  retries: c.retries,
})

/** The size from which a pull request waits behind ordinary ones: the big-review bar of `[review]`. */
const barOf = (c: ProwletConfig): NonNullable<WatchDeps['big']> => ({
  minLines: c.review.bigMinLines,
  minFiles: c.review.bigMinFiles,
})

/** How often the loop looks at the size of the service log. */
const LOG_BOUND_EVERY_MS = 24 * 60 * 60 * 1000

export async function startCommand(context: CommandContext): Promise<number> {
  const { args } = context
  const dry = args.length === 1 && args[0] === '--dry'
  if (args.length > 1 || (args.length === 1 && !dry)) return usage(context, SYNOPSIS)
  return underLock(context, (state, stop) => start(state, stop, dry), EXIT_BUSY)
}

type Reread = { kind: 'text'; config: ProwletConfig } | { kind: 'missing' | 'unreadable' }

/** The settings again from config.toml; a file that is missing, unreadable or no longer valid (no `[github] account` is one) says so. */
async function reread({ context }: State): Promise<Reread> {
  const { app } = context.ports
  try {
    const file = await app.readConfig()
    if (file.kind !== 'text') return { kind: file.kind }
    const resolved = resolveConfig(file.text, app.systemTimeZone())
    if (!resolved.ok) return { kind: 'unreadable' }
    return { kind: 'text', config: resolved.config }
  } catch {
    return { kind: 'unreadable' }
  }
}

const sameSettings = (a: ProwletConfig, b: ProwletConfig): boolean =>
  JSON.stringify(a) === JSON.stringify(b)

async function start(first: State, stop: AbortSignal, dry: boolean): Promise<number> {
  const { store, context } = first
  const { clock, rng, sleeper, app, setup } = context.ports
  const say = (line: string): void => context.io.out(`${line}\n`)

  // What the loop uses this turn; `turn()` replaces it when config.toml changed.
  let state = first
  // `[limits] reserve_requests` (reserve.ts): every read is observed; the passes' reads are guarded, a review's own publish reads are not.
  const reserve = createReserve({ clock, limit: () => state.config.limits.reserveRequests })
  const clockWatch = createClockWatch()
  const observed = reserve.observe(recordGithubDate(app.github(), { clock, watch: clockWatch }))
  let deps: WatchDeps = {
    http: reserve.guard(observed),
    store,
    clock,
    config: state.config.watch,
    retries: state.config.retries,
    limits: state.config.limits,
    schedule: state.config.schedule,
    big: barOf(state.config),
    account: state.config.github.account,
    forgetToken: () => app.forgetToken(),
  }
  const build = (): Scheduling => {
    const inputs = schedulingInputs(state.config)
    return createScheduling({
      clock,
      store,
      sessions: app.sessions(),
      config: inputs.schedule,
      watch: inputs.watch,
      dry,
      limits: inputs.limits,
      timeouts: inputs.timeouts,
      review: inputs.review,
      retries: inputs.retries,
      rng,
      // The clear check gets 2/3 of a set budget (the old single reviewer pass's share), null with none, and the review
      // effort; the scheduler picks its model.
      clearCheck: (model) =>
        app.clearCheck(
          reviewOptionsFor(inputs.schedule).reviewerBudgetUsd,
          model,
          inputs.review.effort,
        ),
      stop,
      onCondition: (condition) => raiseCondition(state, condition, dry),
      held: () => atOnce.held,
    })
  }
  const atOnce: AtOnce = { id: null, held: [], passed: new Set(), resting: new Map() }
  let scheduling = build()
  let unreadable = false
  // The reviews running beside the loop, the settings read while they ran and not yet in force, and what their claims
  // keep between them.
  let underWay = 0
  let deferred: ProwletConfig | null = null
  const turn = async (): Promise<void> => {
    const read = await reread(state)
    if (read.kind !== 'text') {
      if (!unreadable) {
        unreadable = true
        logEvent(state, {
          kind: 'config_unreadable',
          repo: null,
          number: null,
          headSha: null,
          detail:
            read.kind === 'missing'
              ? 'config.toml is gone: the settings read last stay in force until it is back'
              : 'config.toml no longer reads: the settings read last stay in force until it is fixed',
        })
      }
      // a change already read and waiting for the reviews to end still takes effect
      if (deferred === null) return
    } else unreadable = false
    const config = read.kind === 'text' ? read.config : (deferred as ProwletConfig)
    deferred = null
    if (sameSettings(config, state.config)) return
    // Never under a running review: an account is not swapped, and no limit moves, until all have ended.
    if (underWay > 0) {
      deferred = config
      return
    }
    const scheduleChanged =
      JSON.stringify(schedulingInputs(config)) !== JSON.stringify(schedulingInputs(state.config))
    const previous = state.config
    state = { ...state, config }
    deps = {
      ...deps,
      config: config.watch,
      retries: config.retries,
      limits: config.limits,
      schedule: config.schedule,
      big: barOf(config),
      account: config.github.account,
    }
    app.pinAccount(config.github.account)
    // The stored login and teams belong to the account that was pinned: until a pass has asked
    // `/user` for the new pin, nothing is claimed, published or moved under the old identity.
    if (!sameLogin(config.github.account, previous.github.account)) {
      store.patchState({ login: null, teamIds: null, identityCheckedAt: null })
    }
    store.setRetention(config.limits)
    if (scheduleChanged) scheduling = build()
  }

  // The stored hold means "a running service is holding": one found at boot was left by a service that was killed.
  endReserveHold(
    first,
    'the request reserve ended: the service restarted and counts the requests left afresh',
  )
  // So was a check of a usage-limit wait marked as running.
  const waiting = store.getState().usageLimit
  if (waiting?.checking === true) {
    const rest = { ...waiting }
    delete rest.checking
    store.patchState({ usageLimit: rest })
  }

  // Keeps the stored hold (what `status` and the scheduler read) and the history in step with the reserve; returns the instant it holds until.
  // A dry run saves its hold (the scheduler reads it), marked as dry, and adds no history rows for it.
  const syncReserve = (): number | null => {
    const until = reserve.heldUntil()
    const now = clock.now()
    const stored = readStoredReserve(store.getState().requestReserve, now)
    if (until === null) {
      endReserveHold(state, 'the request reserve is over: background checks run again')
      return null
    }
    if (stored?.until === until) return until
    const remaining = reserve.remaining() ?? 0
    const limit = state.config.limits.reserveRequests ?? 0
    const budget = reserve.budget()
    store.patchState({ requestReserve: { until, remaining, limit, budget, dry } })
    const detail = `GitHub showed ${remaining} requests left this hour, under your reserve_requests of ${limit}: background checks wait until ${formatLocal(until, state.config.schedule.timeZone)}; a finished review is still posted and an approval is still withdrawn${budget !== null && limit >= budget ? `; your reserve is at or above the ${budget} requests an hour GitHub gives your token, so this holds the background checks for the whole hour` : ''}`
    if (!dry)
      logEvent(state, { kind: 'request_reserve', repo: null, number: null, headSha: null, detail })
    say(`request reserve: ${detail}`)
    return until
  }

  if (!dry && (await app.tightenStateFolder()))
    say('prowlet: other users could enter the state folder; it is now yours only (0700)')
  forgetIdentity(state)
  // nothing rests in a service that has just started
  store.patchState({ restWait: [] })
  const held = await reclaimKilledPasses(state)
  releaseInterruptedReviews(state, held, dry)
  // whatever is still claimed now stays claimed until a later start: a run that may still be going, or an approval
  atOnce.held = store.listJobs(['reviewing']).map((job) => job.id)
  requeueDryReviews(state, dry)
  requeueBudgetFailures(state, dry)
  // This process holds the lock, so the lock's holder is its own id. `prowlet ask` answers only when the holder is the
  // process that recorded itself here: a one-off command that holds the lock runs no worker.
  const own = await app.lock.inspect()
  store.patchState({
    startedWith: {
      version: setup.version,
      nodePath: setup.nodePath,
      cliPath: setup.cliPath,
      at: clock.now(),
      ...(own.held ? { pid: own.pid } : {}),
    },
  })
  // A dry run records its notifications and sends none, so it has no sender at all.
  const sender = dry
    ? undefined
    : createSender({
        store,
        // Built from the settings in force at each send, so a `[notify]` change applies at once.
        notifier: { send: (event) => context.ports.notifier(state.config.notify).send(event) },
        headline: () => state.config.notify.headline,
        // The reminder and touch-sweep reads are background checks: they wait while the request reserve holds (a
        // refused read is an unknown answer, looked at again 30 minutes later, or 6 hours for an item over a day old)
        // and count toward it.
        github: reserve.guard(observed),
        clock,
        deadlines: context.ports.deadlines,
        stop,
      })
  const sweeper = createRetentionSweeper({
    store,
    clock,
    keepReviewDays: () => (deferred ?? state.config).rereview.keepReviewDays,
    say,
    watch: clockWatch,
  })
  let prefix = 'pass: nothing new'
  // The sweep removes by config.toml as it reads now, also while a change waits for the reviews to end.
  const sweep = (): void => {
    if (dry) return
    store.setRetention((deferred ?? state.config).limits)
    sweeper.run()
  }
  // The service log is cut down when the loop first turns and then at most once a day; a failure is told once.
  let nextLogBoundAt = 0
  let logBoundFailed = false
  const boundLog = async (): Promise<void> => {
    // a clock set back by days would otherwise hold the next look for days
    const now = clock.now()
    if (now < nextLogBoundAt && now >= nextLogBoundAt - LOG_BOUND_EVERY_MS) return
    nextLogBoundAt = clock.now() + LOG_BOUND_EVERY_MS
    try {
      await app.boundLog()
    } catch {
      if (!logBoundFailed)
        say(`the service log could not be shortened: ${app.paths.log} may keep growing`)
      logBoundFailed = true
    }
  }
  // The head-move pass runs inside the watch turn (a gap's included), at most once per HEAD_MOVE_EVERY_MS.
  let nextHeadMoveAt = 0
  const headMoveMemory = { unread: '', dry: '', wait: '' }
  say(`prowlet: watching${dry ? ` (${DRY_NOTE}; no notifications sent)` : ''}; Ctrl-C stops it`)
  // The chat worker has its own stop: the service's stop request, or the loop ending for any other reason.
  const askStop = new AbortController()
  const onStop = (): void => askStop.abort()
  if (stop.aborted) onStop()
  else stop.addEventListener('abort', onStop, { once: true })
  // `ask_minutes` as the latest answer read it, so a question's deadline and its own run use the same setting.
  let askMs = state.config.timeouts.askMs
  const asks = createAskWorker({
    clock,
    // The worker's two-second look runs on the deadline timer, so the loop's pacing never shares a clock with it.
    sleep: (ms, signal) => context.ports.deadlines.sleep(ms, signal),
    stop: askStop.signal,
    store,
    log: say,
    askTimeoutMs: () => askMs,
    answer: async (turn, signal, stage) => {
      // The settings are read again for each question; a file that does not read leaves the ones in force.
      const read = await reread(state)
      const config = read.kind === 'text' ? read.config : state.config
      askMs = config.timeouts.askMs
      const io = await app.askIo(config)
      // the account in force, for the cleaners, as before a review
      await readAccount(context.ports, signal)
      return answerTurn(
        {
          ...io,
          store,
          http: observed,
          reserve,
          limits: config.limits,
          holdSettings: holdSettingsOf(config, turn.repo),
          clock,
          model: config.schedule.askModel ?? config.schedule.reviewModel ?? null,
          effort: config.review.effort,
          budgetUsd: config.schedule.askBudgetUsd,
          timeoutMs: config.timeouts.askMs,
          timeZone: config.schedule.timeZone,
          stage,
        },
        { repo: turn.repo, number: turn.number, question: turn.question },
        signal,
      )
    },
  })
  // The local API reads the same store and settings as the loop; a port it cannot take costs nothing else.
  const window = await openWindow({
    context,
    read: () => ({ config: state.config, store }),
    record: (windowStatus) => store.patchState({ windowStatus }),
    say,
    wakeAsks: () => asks.kick(),
  })

  const answering = asks.run()
  // The look at which Claude account is signed in runs beside the loop too, and only during a usage-limit wait.
  const look = createSeatLook({
    clock,
    store,
    stop: askStop.signal,
    dry,
    hours: () => state.config.schedule,
    read: (signal) => readSeat(context.ports, signal),
  })

  /** While the reserve holds until `reset`, a pass waits for it, but wakes for the next head-move pass on the way. */
  const secondsUntilReset = (reset: number): number =>
    Math.max(1, Math.ceil((Math.min(reset, nextHeadMoveAt) - clock.now()) / 1000))

  /** The head-move pass when it is due, leaving out the pull requests under review. */
  const moveHeads = async (
    leave: NonNullable<WatchDeps['leave']> = [],
    rereview: State['config']['rereview'] = state.config.rereview,
  ): Promise<void> => {
    if (clock.now() < nextHeadMoveAt) return
    nextHeadMoveAt = clock.now() + HEAD_MOVE_EVERY_MS
    await headMovePass({
      http: deps.http,
      reserve: { heldUntil: reserve.heldUntil, approvedHttp: observed },
      store,
      clock,
      dry,
      account: state.config.github.account,
      limits: state.config.limits,
      onNewCommits: rereview.onNewCommits,
      watch: state.config.watch,
      quietMinutes: rereview.quietMinutes,
      keepReviewDays: rereview.keepReviewDays,
      memory: headMoveMemory,
      leave,
      approval: {
        writer: () => {
          // A pass writes as soon as it has the writer, so a stop already asked for is its whole check.
          const gate = attemptGate(stop)
          if (!gate.admit()) throw new Error('a stop was requested')
          return app.approvalWriter(gate)
        },
        readState: (repo, number) =>
          readPrState(
            deps.http,
            repo,
            number,
            (ms) => sleeper.sleep(ms, stop),
            headAgeOf(store, () => clock.now(), repo, number, dry),
          ),
        readSettings: (repo) => postSettingsNow(state, repo),
        // A review is given only the newest notes of a repository, so a note beyond that cap reads as gone here and
        // a held approval that rested on it ends: the safe direction.
        readNoteIds: async (repo) => {
          const owned = await notesForReview(app.profile, repo)
          return owned.ok ? new Set(owned.notes.map((note) => note.id)) : null
        },
        sleep: (ms) => sleeper.sleep(ms, stop),
        ...(setup.prowletAddress === undefined ? {} : { prowletAddress: setup.prowletAddress }),
      },
      ...(context.ports.approvalSwitchOverride === undefined
        ? {}
        : { approvalSwitchOverride: context.ports.approvalSwitchOverride }),
    })
  }

  // What one big review's gaps run (loop.ts). The settings in force are never replaced here, so the account and the
  // limits the big review started under stay as they were until it has posted. A gap starts a review only while
  // config.toml still reads as those settings: the loop applies a change before it claims anything.
  const standingAside = (): Aside => {
    let beside: Beside = { tried: new Set(), big: new Set() }
    return {
      async watch() {
        const failedBefore = store.getState().lastFailure?.kind
        const underReview = store.listJobs(['reviewing'])
        const report =
          syncReserve() === null ? await watchOnce({ ...deps, leave: underReview }) : null
        if (report !== null) raiseAccountFailure(state, report.failure, failedBefore, dry)
        const holding = syncReserve()
        const reserveStopped =
          holding !== null && (report === null || report.failure?.reserved === true)
        // Approvals are taken back in a gap as between reviews, and a follow-up is queued only as config.toml asks for
        // it now. Not while the file names another account: the loop signs that one in before anything more is written.
        const read = await reread(state)
        const otherAccount =
          read.kind === 'text' &&
          !sameLogin(read.config.github.account, state.config.github.account)
        if ((report?.failure === undefined || reserveStopped) && !otherAccount)
          await moveHeads(underReview, read.kind === 'text' ? read.config.rereview : undefined)
        if (report !== null) for (const event of passEvents(report)) logEvent(state, event)
        if (reserveStopped) return { pollSeconds: secondsUntilReset(holding) }
        if (report === null) return { pollSeconds: DEFAULT_POLL_SECONDS }
        if (report.failure !== undefined) say(`pass failed: ${watchFailureDetail(report.failure)}`)
        return {
          pollSeconds: report.pollSeconds,
          ...(report.failure === undefined ? {} : { failure: report.failure }),
        }
      },
      async next(jobId) {
        const read = await reread(state)
        // changed or unreadable: nothing starts under settings the owner may have moved on from
        if (read.kind !== 'text' || !sameSettings(read.config, state.config))
          return { action: 'idle' }
        syncReserve()
        return scheduling.nextAction(jobId)
      },
      review(first) {
        if (first) beside = { tried: new Set(), big: beside.big }
        return claimAndReview(
          state,
          deps,
          scheduling,
          'a large review stands aside',
          stop,
          dry,
          observed,
          { beside },
        )
      },
      end(jobId, ran) {
        const big = store.listJobs(['reviewing']).find((job) => job.id === jobId)
        if (ran === 0 || big === undefined || stop.aborted) return
        const detail = `the large review goes on, after waiting for ${ran} other ${ran === 1 ? 'review' : 'reviews'}`
        logEvent(state, {
          kind: 'review_started',
          repo: big.repo,
          number: big.number,
          headSha: big.headSha,
          detail,
        })
        say(`${big.repo}#${big.number}: ${detail}`)
      },
    }
  }

  await runLoop({
    clock,
    rng,
    sleep: (ms, signal) => sleeper.sleep(ms, signal),
    stop,
    beside() {
      sender?.kick()
      look.kick()
    },
    rest: () => look.rest(),
    async watch() {
      // between turns, once GitHub has answered and agrees with the clock; never in a dry run
      // beside reviews under way too: a long queue must not hold it off (retentionSweeper.ts)
      sweep()
      await turn()
      await boundLog()
      // While the reserve holds, no check of new pull requests runs; the head-move pass still does, for the approvals.
      const failedBefore = store.getState().lastFailure?.kind
      // the outcome of a review that is running is seen by the pass after it ends
      const under = underWay > 0 ? store.listJobs(['reviewing']) : []
      const report =
        syncReserve() === null
          ? await watchOnce(under.length === 0 ? deps : { ...deps, leave: under })
          : null
      if (report !== null) raiseAccountFailure(state, report.failure, failedBefore, dry)
      const holding = syncReserve()
      // the responses of this pass may be what made the skew fresh, so a sweep follows them whatever the poll interval
      sweep()
      const reserveStopped =
        holding !== null && (report === null || report.failure?.reserved === true)
      // Nothing is written under the old pin once config.toml names another account.
      const otherAccount =
        deferred !== null && !sameLogin(deferred.github.account, state.config.github.account)
      if ((report?.failure === undefined || reserveStopped) && !otherAccount)
        await moveHeads(under, deferred?.rereview)
      if (reserveStopped) {
        // Not a failure of the pass: it waits for the reset, but wakes for the next head-move pass on the way.
        if (report !== null) for (const event of passEvents(report)) logEvent(state, event)
        return { pollSeconds: secondsUntilReset(holding) }
      }
      if (report === null) return { pollSeconds: DEFAULT_POLL_SECONDS }
      for (const event of passEvents(report)) logEvent(state, event)
      const found = passCounts(report)
      prefix = `pass: ${found ?? (report.idle ? 'nothing is watched' : 'nothing new')}`
      if (report.failure !== undefined) {
        say(`pass failed: ${watchFailureDetail(report.failure)}`)
      } else if (found !== null) say(prefix)
      return {
        pollSeconds: report.pollSeconds,
        ...(report.failure === undefined ? {} : { failure: report.failure }),
      }
    },
    async next() {
      await turn()
      syncReserve()
      // settings the owner has moved on from start nothing
      if (deferred !== null) return { action: 'idle' }
      return scheduling.nextAction()
    },
    places: () => reviewPlaces(state.config.schedule),
    async review(standAside, place) {
      if (place === undefined) {
        return claimAndReview(state, deps, scheduling, prefix, stop, dry, observed, {
          ...(standAside === undefined ? {} : { standAside }),
        })
      }
      underWay++
      try {
        // no pass summary: beside other reviews it would be an old one in front of this one's lines
        return await claimAndReview(state, deps, scheduling, '', place.stop, dry, observed, {
          away: place.away,
          atOnce,
        })
      } finally {
        underWay--
      }
    },
    // A dry run is left as it is: a big one there runs to its end.
    ...(dry ? {} : { aside: standingAside }),
  }).finally(async () => {
    window.close()
    stop.removeEventListener('abort', onStop)
    askStop.abort()
    await answering
    await look.settled()
  })
  await sender?.settled()
  endReserveHold(state, 'the request reserve ended: the service stopped')
  return STOPPED
}
