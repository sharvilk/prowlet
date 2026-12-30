// `prowlet run --once [--dry]`: one watcher pass and at most one review, then exit. It is the same
// work `start` loops over, so a cron line or a quick test sees the real behaviour.
//
//   take the lock ─► busy? "already running", exit 0
//        │
//        ▼
//   releaseInterrupted        reviews a crash left half-done go back to queued (and off the day's cap)
//        │
//        ▼
//   watchOnce ──► failed? summary, exit 1 (the review waits for a pass that works)
//        │
//        ▼
//   scheduler.nextAction ──► wait | idle ──► summary, exit 0
//        │ run
//        ▼
//   claim, review, record the outcome (command-turn.ts, shared with `start`)
//        ▼
//   one fixed summary line; exit 0 on a clean pass or review, 1 on a failure
//
// Ctrl-C (SIGINT), `kill` (SIGTERM) or a closed terminal (SIGHUP) while it runs aborts the review
// in flight (the engine ends the whole `claude` process group), puts the job back with no attempt,
// releases the lock and exits 130, 143 or 129. A signal that arrived before a review was claimed
// ends the run the same way, whatever the pass found. The handlers exist only for the length of
// the run.
//
// `--dry` makes the review and records it as a dry run, and posts nothing. Notifications are
// written to the outbox (a dry one, never sent); `run --once` itself sends none: the outbox is
// sent by the next `prowlet start`.

import type { CommandContext } from './commands.js'
import { passCounts, passEvents, watchFailureDetail } from './history.js'
import { describeNextAction, reviewOptionsFor } from './scheduler.js'
import { createScheduling } from './scheduling.js'
import { watchOnce } from './watcher.js'
import type { WatchDeps } from './watcher.js'
import { EXIT_FAILED, EXIT_OK, usage } from './command-common.js'
import type { State } from './command-common.js'
import {
  STOPPED,
  claimAndReview,
  endReserveHold,
  logEvent,
  raiseAccountFailure,
  raiseCondition,
  forgetIdentity,
  reclaimKilledPasses,
  releaseInterruptedReviews,
  requeueBudgetFailures,
  requeueDryReviews,
  underLock,
} from './command-turn.js'

const SYNOPSIS = 'run --once [--dry]'

export async function runCommand(context: CommandContext): Promise<number> {
  const { args } = context
  const dry = args.length === 2 && args[1] === '--dry'
  if (args[0] !== '--once' || args.length > 2 || (args.length === 2 && !dry)) {
    return usage(context, SYNOPSIS)
  }
  return underLock(context, (state, stop) => once(state, stop, dry))
}

async function once(state: State, stop: AbortSignal, dry: boolean): Promise<number> {
  const { config, store, context } = state
  const { clock, app } = context.ports
  const say = (line: string): void => context.io.out(`${line}\n`)

  forgetIdentity(state)
  const held = await reclaimKilledPasses(state)
  releaseInterruptedReviews(state, held, dry)
  requeueDryReviews(state, dry)
  requeueBudgetFailures(state, dry)
  // Under the lock no service runs, so a saved hold was left by one that was killed: it must not hold this review back.
  endReserveHold(state, 'the request reserve ended: the service that saved it is no longer running')

  const deps: WatchDeps = {
    http: app.github(),
    store,
    clock,
    config: config.watch,
    retries: config.retries,
    limits: config.limits,
    schedule: config.schedule,
    big: { minLines: config.review.bigMinLines, minFiles: config.review.bigMinFiles },
    account: config.github.account,
    forgetToken: () => app.forgetToken(),
  }
  const failedBefore = store.getState().lastFailure?.kind
  const report = await watchOnce(deps)
  raiseAccountFailure(state, report.failure, failedBefore, dry)
  for (const event of passEvents(report)) logEvent(state, event)

  if (report.failure !== undefined) {
    const failed = `pass failed: ${watchFailureDetail(report.failure)}`
    if (stop.aborted) {
      say(`${failed}; stopped before a review started`)
      return STOPPED
    }
    say(failed)
    return EXIT_FAILED
  }
  const found = passCounts(report) ?? (report.idle ? 'nothing is watched' : 'nothing new')
  const prefix = `pass: ${found}`

  const scheduling = createScheduling({
    clock,
    store,
    sessions: app.sessions(),
    config: config.schedule,
    watch: config.watch,
    dry,
    limits: config.limits,
    timeouts: config.timeouts,
    review: config.review,
    retries: config.retries,
    rng: context.ports.rng,
    // The clear check gets 2/3 of a set budget (the old single reviewer pass's share), null with none, and the review
    // effort; the scheduler picks its model.
    clearCheck: (model) =>
      app.clearCheck(
        reviewOptionsFor(config.schedule).reviewerBudgetUsd,
        model,
        config.review.effort,
      ),
    stop,
    onCondition: (condition) => raiseCondition(state, condition, dry),
  })
  const next = await scheduling.nextAction()
  if (stop.aborted) {
    say(`${prefix}; stopped before a review started`)
    return STOPPED
  }
  if (next.action !== 'run') {
    say(`${prefix}; no review: ${describeNextAction(next, config.schedule.timeZone)}`)
    return EXIT_OK
  }

  const turn = await claimAndReview(state, deps, scheduling, prefix, stop, dry)
  return turn.code
}
