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
// config.toml is read again at the start of every turn, so a repository taken off the allow-list
// stops being reviewed within one poll. A file that no longer reads keeps the last good settings
// and adds one history row ("config_unreadable") until it reads again; `prowlet status` then
// reports what is wrong with the file itself. A file that goes missing after one turn has read it
// (init's own advice is to move it aside) is treated the same way, so queued jobs are not dropped
// as "not on the allow-list"; a service that never saw the file reads a missing one as empty settings.
//
// A sender runs beside the loop (notifySender.ts): each turn kicks it and goes on, so a slow
// notification never delays a pass or a review. `--dry` reviews and records but posts and sends
// nothing, exactly as in `run --once`.

import type { CommandContext } from './commands.js'
import { resolveConfig } from './config.js'
import type { ProwletConfig } from './config.js'
import { passCounts, passEvents, watchFailureSentence } from './history.js'
import { HEAD_MOVE_EVERY_MS, headMovePass } from './headMovePass.js'
import { runLoop } from './loop.js'
import { readPrState } from './prStateReader.js'
import { createSender } from './notifySender.js'
import { reviewOptionsFor } from './scheduler.js'
import { createScheduling } from './scheduling.js'
import type { Scheduling } from './scheduling.js'
import { watchOnce } from './watcher.js'
import type { WatchDeps } from './watcher.js'
import { usage } from './command-common.js'
import type { State } from './command-common.js'
import {
  DRY_NOTE,
  EXIT_BUSY,
  STOPPED,
  claimAndReview,
  logEvent,
  postSettingsNow,
  raiseCondition,
  forgetIdentity,
  releaseInterruptedReviews,
  requeueDryReviews,
  underLock,
} from './command-turn.js'

const SYNOPSIS = 'start [--dry]'

export async function startCommand(context: CommandContext): Promise<number> {
  const { args } = context
  const dry = args.length === 1 && args[0] === '--dry'
  if (args.length > 1 || (args.length === 1 && !dry)) return usage(context, SYNOPSIS)
  return underLock(context, (state, stop) => start(state, stop, dry), EXIT_BUSY)
}

type Reread = { kind: 'text' | 'missing'; config: ProwletConfig } | { kind: 'unreadable' }

/** The settings again from config.toml; a missing file carries the empty settings it reads as, and one that is unreadable or no longer valid says so. */
async function reread({ context }: State): Promise<Reread> {
  const { app } = context.ports
  try {
    const file = await app.readConfig()
    if (file.kind === 'unreadable') return { kind: 'unreadable' }
    const resolved = resolveConfig(file.kind === 'text' ? file.text : '', app.systemTimeZone())
    if (!resolved.ok) return { kind: 'unreadable' }
    return { kind: file.kind, config: resolved.config }
  } catch {
    return { kind: 'unreadable' }
  }
}

async function start(first: State, stop: AbortSignal, dry: boolean): Promise<number> {
  const { store, context } = first
  const { clock, rng, sleeper, app, setup } = context.ports
  const say = (line: string): void => context.io.out(`${line}\n`)

  // What the loop uses this turn; `turn()` replaces it when config.toml changed.
  let state = first
  let deps: WatchDeps = {
    http: app.github(),
    store,
    clock,
    config: state.config.watch,
    retries: state.config.retries,
    limits: state.config.limits,
  }
  const build = (): Scheduling =>
    createScheduling({
      clock,
      store,
      sessions: app.sessions(),
      config: state.config.schedule,
      limits: state.config.limits,
      timeouts: state.config.timeouts,
      retries: state.config.retries,
      rng,
      // The clear check gets 2/3 of a set budget (the old single reviewer pass's share), null with none, and the review model.
      clearCheck: app.clearCheck(
        reviewOptionsFor(state.config.schedule).reviewerBudgetUsd,
        state.config.schedule.reviewModel ?? null,
      ),
      stop,
      onCondition: (condition) => raiseCondition(state, condition, dry),
    })
  let scheduling = build()
  let unreadable = false
  // Whether a turn has read config.toml as a file: from then on a missing file keeps the last
  // good settings (it was moved aside), where before that it is empty settings as at a first start.
  let sawFile = false
  const turn = async (): Promise<void> => {
    const read = await reread(state)
    const gone = read.kind === 'unreadable' || (read.kind === 'missing' && sawFile)
    if (gone) {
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
      return
    }
    unreadable = false
    const config = read.config
    if (read.kind === 'text') sawFile = true
    if (JSON.stringify(config) === JSON.stringify(state.config)) return
    const scheduleChanged =
      JSON.stringify([config.schedule, config.limits, config.timeouts, config.retries]) !==
      JSON.stringify([
        state.config.schedule,
        state.config.limits,
        state.config.timeouts,
        state.config.retries,
      ])
    state = { ...state, config }
    deps = { ...deps, config: config.watch, retries: config.retries, limits: config.limits }
    store.setRetention(config.limits)
    if (scheduleChanged) scheduling = build()
  }

  forgetIdentity(state)
  releaseInterruptedReviews(state)
  requeueDryReviews(state, dry)
  store.patchState({
    startedWith: {
      version: setup.version,
      nodePath: setup.nodePath,
      cliPath: setup.cliPath,
      at: clock.now(),
    },
  })
  // A dry run records its notifications and sends none, so it has no sender at all.
  const sender = dry
    ? undefined
    : createSender({
        store,
        // Built from the settings in force at each send, so a `[notify]` change applies at once.
        notifier: { send: (event) => context.ports.notifier(state.config.notify).send(event) },
        github: app.github(),
        clock,
        deadlines: context.ports.deadlines,
        stop,
      })
  let prefix = 'pass: nothing new'
  // The head-move pass runs inside the watch turn, at most once per HEAD_MOVE_EVERY_MS.
  let nextHeadMoveAt = 0
  const headMoveMemory = { unread: '', dry: '', wait: '' }
  say(`prowlet: watching${dry ? ` (${DRY_NOTE}; no notifications sent)` : ''}; Ctrl-C stops it`)

  await runLoop({
    clock,
    rng,
    sleep: (ms, signal) => sleeper.sleep(ms, signal),
    stop,
    beside: () => sender?.kick(),
    async watch() {
      await turn()
      const report = await watchOnce(deps)
      if (report.failure === undefined && clock.now() >= nextHeadMoveAt) {
        nextHeadMoveAt = clock.now() + HEAD_MOVE_EVERY_MS
        await headMovePass({
          http: deps.http,
          store,
          clock,
          dry,
          limits: state.config.limits,
          memory: headMoveMemory,
          approval: {
            writer: () => app.approvalWriter(),
            readState: (repo, number) => readPrState(deps.http, repo, number),
            readSettings: (repo) => postSettingsNow(state, repo),
            sleep: (ms) => sleeper.sleep(ms, stop),
          },
          ...(context.ports.approvalSwitchOverride === undefined
            ? {}
            : { approvalSwitchOverride: context.ports.approvalSwitchOverride }),
        })
      }
      for (const event of passEvents(report)) logEvent(state, event)
      const found = passCounts(report)
      prefix = `pass: ${found ?? (report.idle ? 'nothing is watched' : 'nothing new')}`
      if (report.failure !== undefined) {
        say(`pass failed: ${watchFailureSentence(report.failure.kind)}`)
      } else if (found !== null) say(prefix)
      return {
        pollSeconds: report.pollSeconds,
        ...(report.failure === undefined ? {} : { failure: report.failure }),
      }
    },
    async next() {
      await turn()
      return scheduling.nextAction()
    },
    review: () => claimAndReview(state, deps, scheduling, prefix, stop, dry),
  })
  await sender?.settled()
  return STOPPED
}
