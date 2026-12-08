// `prowlet status`: one screen, fixed wording, no text from a pull request or from the model. The
// one exception is the `last error` row, which shows the first line of the kept tail of a failure
// nobody recognised, with carriage returns turned into line breaks, invisible and control characters removed and secrets redacted, and only to the owner at the terminal.
//
//   service      running (process 4123) | not running
//   background   installed and loaded | installed but not loaded | not installed   (macOS and Linux only)
//   account      pinned to @octo-owner | not pinned to an account; run `prowlet init` again, or add account = "<login>" under [github] in config.toml
//   last check   40 s ago | never (the background service's heartbeat: every watch pass records it)
//   queue        1 reviewing · 2 queued · 5 backlog · 0 failed
//   today        3 reviews, no daily cap | 3 of 20 reviews (a cap set in config.toml)
//   clones       1.2 GiB of 20 GiB   (PRowlet's own clone store, against `[clones] max_gib`)
//   usage        today 3 attempts · 95,954 output tokens · $7.66 API-equivalent; `prowlet usage` shows more
//   last review  12 min ago, a dry run: nothing was posted     (only after a review; "dry run" only when it was)
//   notify       2 notifications not sent yet; `prowlet start` sends them     (only when some are waiting)
//   notify       the webhook has not taken 3 notifications since …; check its settings   (only while a channel is failing)
//   limits       max_diff_chars = 500000 · lens_minutes = 20     (only the limits, timeouts and tries you have set)
//   pinned       acme/api  1234567     (one line per watched repository: the GitHub id pinned the first time it was read)
//   re-reviews   acme/api#412  3     (one line per pull request PRowlet queued a fresh review for after its head moved: how many, no cap)
//   next         ready to review the next pull request | waiting until …: quiet hours | …
//   last error   2026-11-27 12:35  acme/api#12  first line of what Claude printed   (only after an unrecognised failure; `prowlet log --failure` shows it all)
//   (more lines only when they apply: nothing watched, paused (by you, or by PRowlet because the
//    usage limit kept coming back), an interrupted review, a usage-limit pause, a throttle hold,
//    an administrator's switch-off, the failing-reviews condition)

import { NOT_PINNED_SENTENCE } from './account.js'
import { describeSettings } from './config.js'
import type { CommandContext } from './commands.js'
import { formatAge, formatSize } from './history.js'
import { breakerHold, readBreaker } from './breaker.js'
import { readStoredReserve } from './reserve.js'
import { readUnrecognised } from './limitSignals.js'
import { MAX_SEND_ATTEMPTS } from './notifySender.js'
import { channelName } from './notifyEvent.js'
import { serviceFacts } from './service.js'
import { formatCount, formatUsd, isMarked, orDash } from './usage.js'
import { attemptsOf, totalsOf } from './usageReport.js'
import { createScheduling } from './scheduling.js'
import { describeNextAction } from './scheduler.js'
import { watchesNothing } from './watch-scope.js'
import { formatLocal, localDay } from './zonedTime.js'
import { EXIT_OK, usage, withState } from './command-common.js'
import type { State } from './command-common.js'

const row = (label: string, text: string): string => `  ${label.padEnd(11)}  ${text}\n`

export async function statusCommand(context: CommandContext): Promise<number> {
  if (context.args.length > 0) return usage(context, 'status')
  return withState(context, (state) => report(state))
}

async function report({ config, store, context }: State): Promise<number> {
  const { clock, app } = context.ports
  const now = clock.now()
  const zone = config.schedule.timeZone
  const held = await app.lock.inspect()
  const state = store.getState()
  const jobs = store.listJobs(['queued', 'backlog', 'reviewing', 'failed'])
  const count = (s: string): number => jobs.filter((j) => j.state === s).length

  const lines: string[] = []
  lines.push(row('service', held.held ? `running (process ${held.pid})` : 'not running'))
  const facts = await serviceFacts(context.ports)
  if (facts.kind !== 'unsupported') {
    lines.push(
      row(
        'background',
        facts.kind === 'unavailable'
          ? `cannot be installed here: ${facts.why}`
          : facts.kind === 'absent'
            ? 'not installed; `prowlet service install` sets it up'
            : facts.kind === 'foreign'
              ? 'a startup file is there that PRowlet did not write'
              : facts.loaded
                ? 'installed and loaded'
                : 'installed but not loaded; `prowlet service install` loads it',
      ),
    )
  }
  lines.push(
    row(
      'account',
      config.github.account === null
        ? NOT_PINNED_SENTENCE
        : `pinned to @${config.github.account}; \`gh auth switch\` does not change it`,
    ),
  )
  lines.push(
    row(
      'last check',
      state.lastPassAt === null ? 'never' : `${formatAge(now - state.lastPassAt)} ago`,
    ),
  )
  lines.push(
    row(
      'queue',
      `${count('reviewing')} reviewing · ${count('queued')} queued · ${count('backlog')} backlog · ${count('failed')} failed`,
    ),
  )
  const today = store.reviewsOn(localDay(now, zone))
  const cap = config.schedule.dailyCap
  lines.push(
    row('today', cap === null ? `${today} reviews, no daily cap` : `${today} of ${cap} reviews`),
  )

  // Counts attempts (a failed or stopped run is one too), so it can exceed the `today` row's finished reviews.
  const day = localDay(now, zone)
  const usedToday = totalsOf(
    attemptsOf(store.listUsage(now - 2 * 24 * 60 * 60 * 1000)).filter(
      (a) => localDay(a.at, zone) === day,
    ),
  )
  lines.push(
    row(
      'usage',
      `today ${usedToday.attempts} ${usedToday.attempts === 1 ? 'attempt' : 'attempts'} · ${orDash(usedToday.outputTokens, formatCount)} output tokens · ${orDash(usedToday.costUsd, formatUsd)}${isMarked(usedToday) ? '*' : ''} API-equivalent${isMarked(usedToday) ? ' (* some figures were not reported or are partial)' : ''}; \`prowlet usage\` shows more`,
    ),
  )

  if (state.lastReview !== null) {
    const how = state.lastReview.dry ? ', a dry run: nothing was posted' : ''
    lines.push(row('last review', `${formatAge(now - state.lastReview.at)} ago${how}`))
  }

  const unsent = store.countUnsent()
  if (unsent > 0) {
    lines.push(
      row(
        'notify',
        `${unsent} ${unsent === 1 ? 'notification' : 'notifications'} not sent yet; \`prowlet start\` sends them`,
      ),
    )
  }

  const givenUp = store.countGivenUp(MAX_SEND_ATTEMPTS)
  if (givenUp > 0) {
    lines.push(
      row(
        'notify',
        `${givenUp} ${givenUp === 1 ? 'notification' : 'notifications'} could not be sent and ${givenUp === 1 ? 'was' : 'were'} given up on; check the notify settings in config.toml`,
      ),
    )
  }

  for (const [channel, failed] of Object.entries(state.notifyFailures)) {
    lines.push(
      row(
        'notify',
        `${channelName(channel)} did not take ${failed.count} ${failed.count === 1 ? 'notification' : 'notifications'} since ${formatLocal(failed.firstAt, zone)} (the last ${formatAge(now - failed.lastAt)} ago); check its settings in config.toml`,
      ),
    )
  }

  const maxGib = config.clones.maxGib
  const used = await app.cloneStoreBytes().catch(() => null)
  const limit = maxGib === null ? null : maxGib * 1024 ** 3
  lines.push(
    row(
      'clones',
      used === null
        ? `the clone store could not be measured${maxGib === null ? '' : `; limit ${maxGib} GiB`}`
        : limit === null
          ? `${formatSize(used)}, no size limit`
          : `${formatSize(used)} of ${maxGib} GiB${used >= limit ? '; no new clone is made until the store is under the limit' : ''}`,
    ),
  )

  const set = describeSettings(config).filter((entry) => !entry.startsWith('clones.max_gib'))
  if (set.length > 0) lines.push(row('limits', set.join(' · ')))

  let pins: ReturnType<typeof store.listPins> = []
  try {
    pins = store.listPins()
  } catch {
    // a file that predates the pins has none to show
  }
  for (const pin of pins) {
    lines.push(row('pinned', `${pin.repo}  ${pin.repositoryId ?? 'not a usable id'}`))
  }

  let rereviews: ReturnType<typeof store.listRereviews> = []
  try {
    rereviews = store.listRereviews()
  } catch {
    // a file that predates the column has none to show
  }
  for (const r of rereviews) {
    lines.push(row('re-reviews', `${r.repo}#${r.number}  ${r.count}`))
  }

  const scheduling = createScheduling({
    clock,
    store,
    sessions: app.sessions(),
    config: config.schedule,
    limits: config.limits,
    timeouts: config.timeouts,
    retries: config.retries,
    rng: context.ports.rng,
    ignoreSavedReserve: !held.held,
  })
  lines.push(row('next', describeNextAction(await scheduling.nextAction(), zone)))

  const failure = readUnrecognised(state.lastUnrecognisedFailure)
  if (failure !== null) {
    // An unusable answer is model prose, which can echo pull-request text: status shows the engine's own sentence.
    const first =
      failure.tail.kind === 'answer'
        ? (failure.detail ?? 'the answer could not be used')
        : ((failure.tail.stderr.trim() || failure.tail.stdout.trim()).split('\n')[0] ?? '')
    lines.push(
      row(
        'last error',
        `${formatLocal(failure.at, zone)}  ${failure.job}  ${first.slice(0, 120) || `(no text; ${failure.tail.exit})`}`,
      ),
    )
  }

  if (watchesNothing(config.watch)) {
    lines.push(row('watching', 'nothing: list repositories under [repos] in config.toml'))
  }
  if (state.paused) {
    const since = state.pausedAt === null ? '' : ` ${formatAge(now - state.pausedAt)} ago`
    lines.push(
      row(
        'paused',
        state.pausedFor === 'usage-limit'
          ? `by PRowlet${since}: the Claude usage limit kept coming back; the queue is kept, and \`prowlet resume\` starts reviewing again`
          : `by you${since}; \`prowlet resume\` starts reviewing again`,
      ),
    )
  }
  if (!held.held && count('reviewing') > 0) {
    lines.push(
      row('interrupted', 'a review was cut off; it goes back in the queue at the next start'),
    )
  }
  if (state.adminPause !== null) {
    lines.push(
      row(
        'condition',
        'Claude is switched off for this account by an administrator; PRowlet does not wait this out, and a review that works clears this',
      ),
    )
  }
  // A saved hold means a running service is holding; one left by a service that stopped says nothing.
  const reserveHold = held.held ? readStoredReserve(state.requestReserve, now) : null
  if (reserveHold !== null) {
    const whole =
      reserveHold.budget !== null && reserveHold.limit >= reserveHold.budget
        ? `; your reserve is at or above the ${reserveHold.budget} requests an hour GitHub gives your token, so the background checks wait the whole hour`
        : ''
    lines.push(
      row(
        'condition',
        `background checks wait until ${formatLocal(reserveHold.until, zone)}: GitHub showed ${reserveHold.remaining} requests left, under your reserve_requests of ${reserveHold.limit}; a finished review is still posted, and an approval is still withdrawn when its pull request moves (checked every few minutes)${whole}`,
      ),
    )
  }
  const breaker = readBreaker(state.breaker)
  if (breaker.raised) {
    const hold = breakerHold(breaker, now)
    lines.push(
      row(
        'condition',
        hold === null
          ? 'reviews failed in a row across pull requests; the next review is the test, and one that works clears this'
          : `reviews failed in a row across pull requests; paused until ${formatLocal(hold, zone)}, and a review that works clears this`,
      ),
    )
  }
  context.io.out(`prowlet status\n${lines.join('')}`)
  return EXIT_OK
}
