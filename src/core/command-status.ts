// `prowlet status`: one screen, fixed wording, no text from a pull request or from the model. The
// one exception is the `last error` row, which shows the first line of the kept tail of a failure
// nobody recognised, with carriage returns turned into line breaks, invisible and control characters removed and secrets redacted, and only to the owner at the terminal.
//
//   service      running (process 4123) | not running
//   window       local API on 127.0.0.1:47615 | window off ([window] enabled = false) | window unavailable: port 47615 in use; set window.port   (only while a service runs)
//   background   installed and loaded | installed but not loaded | not installed   (macOS and Linux only)
//   account      @octo-owner (stays the same if you switch accounts in gh)
//                (while the last pass failed on the account: that failure's own sentence, e.g. GitHub answered as another account)
//   last check   40 s ago | never (the background service's heartbeat: every watch pass records it)
//   queue        1 reviewing · 2 queued · 5 backlog · 1 failed in the last 24 h (that part only when there is one)
//   today        3 reviews, no daily cap | 3 of 20 reviews (max_reviews_per_day in config.toml)
//   trace        at medium effort; at xhigh effort before an approval   (the trace pass, and its second reading)
//   clones       1.2 GiB of 20 GiB   (PRowlet's own clone store, against `[clones] max_gib`)
//   usage        today 3 attempts · 95,954 output tokens · $7.66 API-equivalent; `prowlet usage` shows more
//   asks today   2, $0.31 | 0 | 2, cost not reported | 3, $0.31 (1 did not report its cost)   (chat questions that ran today, failed ones included; never part of the `usage` row)
//   ask limits   asks_per_day is 50 until you set it (0 for no limit); ask_budget_usd, ask_diff_chars, ask_conversation_entries and ask_comment_chars are optional settings in config.toml   (only while none of the five is set; once one is, the `limits` row lists it)
//   last review  12 min ago, a dry run: nothing was posted     (only after a review; "dry run" only when it was)
//   notify       2 notifications not sent yet; `prowlet start` sends them     (only when some are waiting)
//   notify       the webhook has not taken 3 notifications since …; check its settings   (only while a channel is failing)
//   limits       max_diff_chars = 500000 · lens_minutes = 20     (only the limits, timeouts and tries you have set)
//   repository   acme/api: PRowlet cannot read the GitHub id it recorded for this repository, so every review there comes to you in the inbox instead of being posted or approved
//                (only for a repository on the allow-list with approve on whose recorded id cannot be read)
//   re-reviews   acme/api#412  3     (one line per pull request PRowlet queued a fresh review for after its head moved: how many, no cap)
//   next         ready to review the next pull request | waiting until …: quiet hours | …   (left out while reviewing is paused, unless a review is running, and when the usage limit is what it would name; the paused or the claude line says it)
//   last error   2026-11-27 12:35  acme/api#12  first line of what Claude printed   (only after an unrecognised failure; `prowlet log --failure` shows it all)
//   version      (always the last row) 0.3.1 (the background service is on the same version) | 0.3.1; the background service is still on 0.3.0: run `prowlet restart` | 0.3.1; the background service is on 0.3.2, newer than this command: this command is the older one | 0.3.1 (no PRowlet is running) | 0.3.1 (a PRowlet started in a terminal is running; its version is not compared)
//   (more lines only when they apply: nothing watched, paused (by you, or by PRowlet because the
//    usage limit kept coming back), an interrupted review, a usage-limit pause, a throttle hold,
//    an administrator's switch-off, the failing-reviews condition)

import { standingSentence } from './changeRequests.js'
import { describeLinks, describeSettings } from './config.js'
import type { CommandContext } from './commands.js'
import { formatAge, formatSize, watchFailureDetail } from './history.js'
import { DEFAULT_ASKS_PER_DAY } from './limits.js'
import { readUnrecognised } from './limitSignals.js'
import { MAX_SEND_ATTEMPTS } from './notifySender.js'
import { channelName } from './notifyEvent.js'
import { windowSentence } from './localApi.js'
import { lockHolderKind, serviceFacts } from './service.js'
import { compareVersions, isVersion } from './versionOrder.js'
import { asksIn, describeAsks } from './askUsage.js'
import { formatCount, formatUsd, isLighterEffort, orDash, secondTraceRoom } from './usage.js'
import { failedWords, readHealth } from './views.js'
import { createScheduling } from './scheduling.js'
import { firstReviewWaits, minutesLeft } from './firstReviewWait.js'
import { describeNextAction, reviewPlaces } from './scheduler.js'
import type { Load } from './scheduler.js'
import { waitingFacts } from './queueWaits.js'
import type { LineState } from './queueWaits.js'
import type { QueuedJob } from './watch-types.js'
import { WAITS_WORDS } from './stateWords.js'
import { waitingWords } from './command-inbox.js'
import { givesWay } from './ownQueue.js'
import { OWN_WAITS_WORDS, stillHeadWords } from './stateWords.js'
import { resolveRepo, watchesNothing } from './watch-scope.js'
import { formatLocal } from './zonedTime.js'
import { EXIT_OK, usage, withState } from './command-common.js'
import type { State } from './command-common.js'

const row = (label: string, text: string): string => `  ${label.padEnd(11)}  ${text}\n`

/**
 * This command's version against what the process holding the lock says it started with. Only the background service
 * is compared: a PRowlet started in a terminal records its own version at its own start, which says nothing about
 * the service the owner has just updated.
 */
function describeVersions(
  own: string,
  started: { version: string } | null,
  holder: 'none' | 'service' | 'other' | 'unknown',
): string {
  if (holder === 'none') return `${own} (no PRowlet is running)`
  if (holder === 'other') {
    return `${own} (a PRowlet started in a terminal is running; its version is not compared)`
  }
  if (holder === 'unknown') {
    return `${own} (a PRowlet is running; whether it is the background service could not be told, so its version is not compared)`
  }
  if (started === null) return `${own} (the background service has not recorded its version)`
  const theirs = started.version
  if (!isVersion(theirs))
    return `${own} (the background service recorded a version PRowlet cannot read)`
  if (theirs === own) return `${own} (the background service is on the same version)`
  const order = compareVersions(own, theirs)
  if (order !== null && order < 0) {
    return `${own}; the background service is on ${theirs}, newer than this command: this command is the older one`
  }
  return `${own}; the background service is still on ${theirs}: run \`prowlet restart\``
}

/** The most of the owner's own queued pull requests `status` names; the rest are counted. */
const OWN_ROWS_MAX = 5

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
  const health = readHealth(store, held, zone, now, config.schedule)
  const { queue, today: usedToday } = health

  const lines: string[] = []
  lines.push(
    row(
      'service',
      health.service.running ? `running (process ${health.service.pid})` : 'not running',
    ),
  )
  const window = health.service.running
    ? windowSentence(state.windowStatus, health.service.pid, config.window.enabled)
    : null
  if (window !== null) lines.push(row('window', window))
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
  // The account row is the account PRowlet acts as, or what is wrong with it while the last pass failed on it.
  const passFailure = state.lastFailure
  const accountFailed =
    passFailure !== null &&
    (passFailure.kind === 'account_mismatch' || passFailure.kind === 'account_unavailable')
  lines.push(
    row(
      'account',
      accountFailed
        ? watchFailureDetail(passFailure)
        : `@${config.github.account} (stays the same if you switch accounts in gh)`,
    ),
  )
  lines.push(
    row(
      'last check',
      health.lastCheckAt === null ? 'never' : `${formatAge(now - health.lastCheckAt)} ago`,
    ),
  )
  lines.push(
    row(
      'queue',
      `${queue.reviewing} reviewing · ${queue.queued} queued · ${queue.backlog} backlog${failedWords(health)}`,
    ),
  )
  const cap = config.schedule.dailyCap
  lines.push(
    row(
      'today',
      cap === null
        ? `${usedToday.reviews} ${usedToday.reviews === 1 ? 'review' : 'reviews'}, no daily cap`
        : `${usedToday.reviews} of ${cap} reviews (max_reviews_per_day in config.toml)`,
    ),
  )

  const { trace, traceEffort, approvalTraceEffort } = config.review
  const firstTrace = trace ? `at ${traceEffort} effort` : 'off'
  // With the first trace off, an approval still waits for one.
  const beforeApproval = !trace || isLighterEffort(traceEffort, approvalTraceEffort)
  const budget = config.schedule.reviewBudgetUsd
  lines.push(
    row(
      'trace',
      beforeApproval
        ? `${firstTrace}; at ${approvalTraceEffort} effort before an approval${budget === null ? '' : `. ${secondTraceRoom(budget, store.listUsage(null))}`}`
        : `${firstTrace}; no second trace before an approval`,
    ),
  )

  // Counts attempts (a failed or stopped run is one too), so it can exceed the `today` row's finished reviews.
  lines.push(
    row(
      'usage',
      `today ${usedToday.attempts} ${usedToday.attempts === 1 ? 'attempt' : 'attempts'} · ${orDash(usedToday.outputTokens, formatCount)} output tokens · ${orDash(usedToday.costUsd, formatUsd)}${usedToday.partial ? '*' : ''} API-equivalent${usedToday.partial ? ' (* some figures were not reported or are partial)' : ''}; \`prowlet usage\` shows more`,
    ),
  )

  lines.push(
    row('asks today', describeAsks(asksIn(store.listAskUsage(), { kind: 'today' }, zone, now))),
  )
  if (
    config.limits.asksPerDay === DEFAULT_ASKS_PER_DAY &&
    config.limits.askDiffChars === null &&
    config.limits.askConversationEntries === null &&
    config.limits.askCommentChars === null &&
    config.schedule.askBudgetUsd === null
  ) {
    lines.push(
      row(
        'ask limits',
        `asks_per_day is ${DEFAULT_ASKS_PER_DAY} until you set it (0 for no limit); ask_budget_usd, ask_diff_chars, ask_conversation_entries and ask_comment_chars are optional settings in config.toml`,
      ),
    )
  }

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

  const link = describeLinks(config)
  if (link !== null) lines.push(row('links', link))

  const set = describeSettings(config).filter((entry) => !entry.startsWith('clones.max_gib'))
  if (set.length > 0) lines.push(row('limits', set.join(' · ')))

  let pins: ReturnType<typeof store.listPins> = []
  try {
    pins = store.listPins()
  } catch {
    // a file that predates the recorded ids has none to show
  }
  for (const pin of pins) {
    if (pin.repositoryId !== null) continue
    // With approve off an unreadable id changes nothing; a repository off the allow-list has no approve setting.
    if (!resolveRepo(config.watch, pin.repo).settings.approve) continue
    lines.push(
      row(
        'repository',
        `${pin.repo}: PRowlet cannot read the GitHub id it recorded for this repository, so every review there comes to you in the inbox instead of being posted or approved`,
      ),
    )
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
  let asked: ReturnType<typeof store.listAskedAgain> = []
  try {
    asked = store.listAskedAgain()
  } catch {
    // a file that predates the column has none to show
  }
  for (const r of asked) {
    lines.push(row('asked again', `${r.repo}#${r.number}  ${r.count}`))
  }

  const stillWaiting = firstReviewWaits(store, config.watch, now).until
  let ownRows = 0
  let ownMore = 0
  const places0 = reviewPlaces(config.schedule)
  const inLine = places0 > 1 ? store.listJobs(['queued', 'reviewing']) : []
  for (const waiting of store.listJobs(['queued'])) {
    const readyAt = stillWaiting.get(waiting.id)
    const own = givesWay(waiting, state.login)
    const facts =
      places0 > 1
        ? waitingFacts(waiting, inLine, { ...state, places: health.service.running ? places0 : 1 })
        : { own }
    if (readyAt === undefined && !own) continue
    if (own && ownRows >= OWN_ROWS_MAX) {
      ownMore++
      continue
    }
    if (own) ownRows++
    const words = [
      facts.own ? OWN_WAITS_WORDS : null,
      facts.waits === 'own_place' ? WAITS_WORDS.own_place : null,
      readyAt === undefined ? null : stillHeadWords(minutesLeft(readyAt, now)),
    ].filter((w) => w !== null)
    if (words.length === 0) continue
    lines.push(row('waiting', `${waiting.repo}#${waiting.number}  ${words.join(' · ')}`))
  }
  if (ownMore > 0) lines.push(row('waiting', `and ${ownMore} more of your own`))

  const scheduling = createScheduling({
    clock,
    store,
    sessions: app.sessions(),
    config: config.schedule,
    watch: config.watch,
    limits: config.limits,
    timeouts: config.timeouts,
    review: config.review,
    retries: config.retries,
    rng: context.ports.rng,
    ignoreSavedReserve: !held.held,
  })
  const nextAction = await scheduling.nextAction()
  const saysPaused =
    nextAction.action === 'wait' &&
    (nextAction.reason === 'paused' || nextAction.reason === 'paused-usage-limit')
  // the `claude` row below says the same wait, and when Claude is next asked
  const saysLimit =
    health.usageLimit !== null &&
    nextAction.action === 'wait' &&
    nextAction.reason === 'usage-limit'
  const places = reviewPlaces(config.schedule)
  const load: Load = { running: health.queue.reviewing, places }
  if (places > 1)
    load.own = ownWaitingWords(store.listJobs(['queued', 'reviewing']), state.login, places)
  if (!saysPaused && !saysLimit) {
    lines.push(row('next', describeNextAction(nextAction, zone, load)))
  } else if (places > 1 && load.running > 0) {
    // the pause or the wait has its own row; how many still run is said here
    lines.push(
      row(
        'next',
        describeNextAction({ action: 'wait', until: null, reason: 'already-running' }, zone, load),
      ),
    )
  }
  if (health.usageLimit !== null) {
    lines.push(row('claude', waitingWords(health.usageLimit, health, now)))
  }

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
  if (health.paused !== null) {
    const since = health.paused.since === null ? '' : ` ${formatAge(now - health.paused.since)} ago`
    lines.push(
      row(
        'paused',
        health.paused.by === 'prowlet'
          ? `by PRowlet${since}: the Claude usage limit kept coming back; the queue is kept, and \`prowlet resume\` starts reviewing again`
          : `by you${since}; \`prowlet resume\` starts reviewing again`,
      ),
    )
  }
  try {
    const sentence = standingSentence(store.listStandingChangeRequests(), health.paused !== null)
    if (sentence !== '') lines.push(row('requests', sentence))
  } catch {
    // a file that predates the ledger has none to show
  }
  if (health.interrupted) {
    lines.push(
      row(
        'interrupted',
        places > 1 && health.queue.reviewing > 1
          ? 'reviews were cut off; they go back in the queue at the next start'
          : 'a review was cut off; it goes back in the queue at the next start',
      ),
    )
  }
  if (health.adminSwitchedOff) {
    lines.push(
      row(
        'condition',
        'Claude is switched off for this account by an administrator; PRowlet does not wait this out, and a review that works clears this',
      ),
    )
  }
  // A saved hold means a running service is holding; one left by a service that stopped says nothing.
  const reserveHold = health.reserve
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
  if (health.breaker !== null) {
    const hold = health.breaker.until
    lines.push(
      row(
        'condition',
        hold === null
          ? 'reviews failed in a row across pull requests; the next review is the test, and one that works clears this'
          : `reviews failed in a row across pull requests; paused until ${formatLocal(hold, zone)}, and a review that works clears this`,
      ),
    )
  }
  const holder = held.held ? await lockHolderKind(context.ports, held.pid) : 'none'
  lines.push(
    row('version', describeVersions(context.ports.setup.version, state.startedWith, holder)),
  )
  context.io.out(`prowlet status\n${lines.join('')}`)
  return EXIT_OK
}

/** What `status` says of the owner's own that wait, with several places: the reason that holds them. */
function ownWaitingWords(
  jobs: readonly QueuedJob[],
  login: LineState['login'],
  places: number,
): string {
  const facts = jobs
    .filter((job) => job.state === 'queued')
    .map((job) => waitingFacts(job, jobs, { login, bigWait: null, places }))
  if (facts.some((one) => one.waits === 'own_place')) return WAITS_WORDS.own_place
  return facts.some((one) => one.own)
    ? OWN_WAITS_WORDS
    : "the rest of today is kept for your colleagues' pull requests"
}
