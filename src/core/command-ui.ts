// `prowlet tui [--plain]`: the whole of PRowlet in the terminal, full screen. It reads PRowlet's records, writes only
// through the actions, and refreshes itself every few seconds; the keys that change anything run the very same commands
// as `prowlet dismiss`, `prowlet pause`, `prowlet resume`, `prowlet review`, `prowlet dismiss-finding` and
// `prowlet undismiss-finding`. Only posting a draft (`postDraft.ts`, the code the window's button runs) asks GitHub and
// uses the token, after a yes to a question that names the pull request and the draft's commit.
//
//   keys ──► parseKeys ──► reduce (tui-state.ts) ──► state ──► render (tui-render.ts) ──► one write per change
//                               │ action
//                               ▼
//             quit · refresh · dismiss · review · post-draft · dismiss-finding · undismiss-finding · pause · resume · copy · open
//                                                                                     (this file runs them)
//   timer (the sleeper port) ─► refresh: loadSnapshot reads the store, `withData` keeps the selection
//
// The terminal is put back on every way out: `q`, Ctrl-C (the key, since raw mode makes it a byte), SIGINT,
// SIGTERM, SIGHUP and an exception. Without a terminal on both input and output it prints one fixed line and exits 2.

import { reviewPlaces } from './scheduler.js'
import { isOwnPullOf } from './ownQueue.js'
import { ownModeOf, ownPostsOf } from './ownMode.js'
import type { CommandContext, Handler, Io } from './commands.js'
import {
  EXIT_FAILED,
  EXIT_SIGHUP,
  EXIT_SIGINT,
  EXIT_SIGTERM,
  EXIT_USAGE,
  loadConfig,
  usage,
  withState,
} from './command-common.js'
import { dismissCommand } from './command-dismiss.js'
import { dismissFindingCommand, undismissFindingCommand } from './command-findings.js'
import { pauseCommand, resumeCommand } from './command-pause.js'
import { reviewCommand } from './command-review.js'
import { postDraftCommand } from './postDraft.js'
import { waitingDraft } from './pullDetail.js'
import { errorCodeOf } from './engineTypes.js'
import { findingsViewOf, holdSettingsOf } from './findingDismissals.js'
import { firstReviewWaits } from './firstReviewWait.js'
import { cleanLine } from './notifyEvent.js'
import type { Ports, StopSignal } from './ports.js'
import { parseKeys } from './tui-keys.js'
import type { ColorMode } from './tui-render.js'
import { maxScroll, render, tooSmall } from './tui-render.js'
import { ENTER_SCREEN, ERASE_LINE_END, HOME, LEAVE_SCREEN } from './tui-sequences.js'
import type { Action, Snapshot, UiState } from './tui-state.js'
import { dashboardData } from './tui-data.js'
import { initialState, pullKey, reduce, withData, withNotice } from './tui-state.js'
import {
  PULL_EVENT_ROWS,
  INBOX_ROWS,
  PULL_NOTIFICATION_ROWS,
  activityView,
  newestWithCut,
  pullView,
  readInbox,
} from './views.js'
import type { PullView } from './views.js'

const SYNOPSIS = 'tui [--plain]'

/** What a run without a terminal prints (to standard error, exit 2). */
export const NO_TERMINAL_LINE =
  'prowlet: the terminal UI needs a terminal (a TTY on both input and output); `prowlet inbox` shows the same facts anywhere\n'

/** How often the screen reads the store again by itself. */
export const REFRESH_MS = 7_000

/** The newest history rows the activity screen and each pull request's history are made from. */
export const ACTIVITY_ROWS = 200

const NOTICE_MAX = 400
const ANSWER_HINT = 'press y or n'
const POST_UNDER_WAY =
  'the draft was being posted; waiting for the answer (Ctrl-C again leaves without it)'
const POST_UNKNOWN =
  'it is not known whether the draft was posted; look at the pull request on GitHub'
const PBCOPY = '/usr/bin/pbcopy'
const COPY_TIMEOUT_MS = 5_000

const SIGNAL_EXIT: Record<StopSignal, number> = {
  SIGINT: EXIT_SIGINT,
  SIGTERM: EXIT_SIGTERM,
  SIGHUP: EXIT_SIGHUP,
}

/** Colour unless the person or the terminal says no: `--plain`, a non-empty `NO_COLOR`, or `TERM=dumb`. */
export function colorMode(
  env: Readonly<Record<string, string | undefined>>,
  plainFlag: boolean,
): ColorMode {
  if (plainFlag || (env.NO_COLOR ?? '') !== '' || env.TERM === 'dumb') return 'none'
  const depth = env.COLORTERM ?? ''
  return depth === 'truecolor' || depth === '24bit' ? 'truecolor' : '256'
}

/** An `Io` that keeps what a command prints, so it is shown on the screen instead of tearing it. */
function capture(): { io: Io; text(): string } {
  const parts: string[] = []
  return {
    io: { out: (t) => parts.push(t), err: (t) => parts.push(t) },
    text: () => parts.join(''),
  }
}

/** The last line a command printed, without its `prowlet: ` lead, cleaned for the screen. */
function lastLine(text: string): string {
  const lines = text.split('\n').filter((l) => l.trim() !== '')
  return cleanLine((lines[lines.length - 1] ?? '').replace(/^prowlet: /, ''), NOTICE_MAX)
}

type Loaded = { ok: true; snapshot: Snapshot } | { ok: false; code: number; message: string }

/** Reads everything the screens show from the store, the same way `prowlet inbox` reads it. */
async function loadSnapshot(ports: Ports): Promise<Loaded> {
  const printed = capture()
  let snapshot: Snapshot | undefined
  const code = await withState({ args: [], io: printed.io, ports }, async ({ config, store }) => {
    const now = ports.clock.now()
    const rows = store.listRecent(INBOX_ROWS)
    const inbox = readInbox(
      store,
      await ports.app.lock.inspect(),
      config.schedule.timeZone,
      now,
      config.schedule.dailyCap,
      rows,
      [],
      firstReviewWaits(store, config.watch, now).until,
      config.schedule.quietHours,
      config.notify.headline,
      ownPostsOf(config.watch),
      config.schedule.reviewsAtOnce,
    )
    // One row past the cap tells whether older history was left out.
    const events = store.listEvents(ACTIVITY_ROWS + 1)
    const jobs = store.listJobs()
    const state = store.getState()
    const waits = firstReviewWaits(store, config.watch, now).until
    const pulls: Record<string, PullView> = {}
    const pullsTruncated: Record<string, boolean> = {}
    const drafts: Snapshot['drafts'] = {}
    for (const item of [...inbox.needsYou, ...inbox.recent, ...(inbox.own ?? [])]) {
      if (item.repo === null || item.number === null || item.url === null) continue
      const key = pullKey(item.repo, item.number)
      if (pulls[key] !== undefined) continue
      const notifications = newestWithCut(
        store.listPullNotifications(item.repo, item.number, PULL_NOTIFICATION_ROWS + 1),
        PULL_NOTIFICATION_ROWS,
      )
      const pullEvents = newestWithCut(
        store.listPullEvents(item.repo, item.number, PULL_EVENT_ROWS + 1),
        PULL_EVENT_ROWS,
      )
      const outcomes = store.listOutcomes(item.repo, item.number)
      const draft = waitingDraft(outcomes)
      if (draft !== null) drafts[key] = { head: draft.headSha, reviewId: draft.reviewId }
      pulls[key] = pullView({
        repo: item.repo,
        number: item.number,
        notifications: notifications.rows,
        jobs,
        firstWaits: waits,
        outcomes,
        events: pullEvents.rows,
        state,
        now,
        headline: config.notify.headline,
        own: ownModeOf(store, config.watch, item.repo, item.number),
        places: inbox.health.service.running ? reviewPlaces(config.schedule) : 1,
        findings: findingsViewOf(
          store.getLatestReviewRecord(item.repo, item.number),
          holdSettingsOf(config, item.repo),
          store.listDismissals(item.repo, item.number),
          config.publishing.foldDuplicates,
          store.liveChangeRequest(item.repo, item.number)?.findingKeys ?? [],
          isOwnPullOf(store, item.repo, item.number),
        ),
      })
      pullsTruncated[key] = notifications.cut || pullEvents.cut
    }
    snapshot = {
      inbox,
      activity: activityView(events, ACTIVITY_ROWS),
      activityTruncated: events.length > ACTIVITY_ROWS,
      pulls,
      pullsTruncated,
      drafts,
      dashboard: dashboardData({
        jobs,
        login: state.login,
        notifications: rows,
        rowLimit: INBOX_ROWS,
        dailyCap: config.schedule.dailyCap,
        places: inbox.health.service.running ? reviewPlaces(config.schedule) : 1,
        zone: config.schedule.timeZone,
        now,
      }),
    }
    return 0
  })
  if (code === 0 && snapshot !== undefined) return { ok: true, snapshot }
  return { ok: false, code: code === 0 ? EXIT_FAILED : code, message: printed.text() }
}

export const uiCommand: Handler = async (context: CommandContext): Promise<number> => {
  const { args, io, ports } = context
  const plain = args.length === 1 && args[0] === '--plain'
  if (args.length > 0 && !plain) return usage(context, SYNOPSIS)
  const { screen } = ports
  if (!screen.interactive) {
    io.err(NO_TERMINAL_LINE)
    return EXIT_USAGE
  }
  const first = await loadSnapshot(ports)
  if (!first.ok) {
    io.err(first.message)
    return first.code
  }
  const color = colorMode(ports.setup.env, plain)
  let crash: unknown
  let failed = false
  let code = 0
  try {
    code = await session(ports, color, first.snapshot, (line) => io.out(`prowlet: ${line}\n`))
  } catch (error) {
    failed = true
    crash = error
  }
  if (failed) {
    io.err(`prowlet: the terminal UI stopped unexpectedly (${errorCodeOf(crash)})\n`)
    return EXIT_FAILED
  }
  return code
}

async function session(
  ports: Ports,
  color: ColorMode,
  first: Snapshot,
  say: (line: string) => void,
): Promise<number> {
  const { screen } = ports
  let state: UiState = initialState(first)
  const aborted = new AbortController()
  let finish!: (code: number) => void
  let crash!: (error: unknown) => void
  const ended = new Promise<number>((resolve, reject) => {
    finish = resolve
    crash = reject
  })

  // set once the screen is given back: nothing is drawn after that, whatever work is still queued
  let closed = false

  const draw = (): void => {
    if (closed) return
    const { columns, rows } = screen.size()
    const view = { columns, rows, color }
    // the state may scroll past the end; the view cannot, so Up moves it at once after holding Down
    const limit = maxScroll(state, view)
    if (state.scroll > limit) state = { ...state, scroll: limit }
    const lines = render(state, view)
    screen.write(`${HOME}${lines.map((l) => `${l}${ERASE_LINE_END}`).join('\r\n')}`)
  }

  const show = (notice: string): void => {
    if (closed) return
    state = withNotice(state, notice)
    draw()
  }

  /** Reads the store again. A failure is added after `kept` (the answer of the action that asked), never over it. */
  const refresh = async (kept: string | null = null): Promise<void> => {
    const loaded = await loadSnapshot(ports)
    if (closed) return
    if (loaded.ok) {
      state = withData(state, loaded.snapshot, kept !== null)
    } else {
      const failure = lastLine(loaded.message) || 'could not read the records'
      state = withNotice(state, kept === null ? failure : `${kept}  (then: ${failure})`)
    }
    draw()
  }

  /** Runs one of the commands the keys stand for, shows its answer, then reads the store again. */
  const runCommand = async (handler: Handler, commandArgs: readonly string[]): Promise<void> => {
    await showAnswer(await answerOf(handler, commandArgs))
  }

  const answerOf = async (handler: Handler, commandArgs: readonly string[]): Promise<string> => {
    const printed = capture()
    const exit = await handler({ args: commandArgs, io: printed.io, ports })
    const answer = lastLine(printed.text())
    return answer === '' ? `finished with exit code ${exit}` : answer
  }

  const showAnswer = async (answer: string): Promise<void> => {
    if (closed) return
    state = withNotice(state, answer)
    await refresh(answer)
  }

  /** The answer of a draft being posted, while it is: the one action whose result must be told even after the screen is left. */
  const underWay: { post: Promise<string> | null } = { post: null }

  const copy = async (url: string): Promise<void> => {
    let copied = false
    if (ports.setup.platform === 'darwin') {
      try {
        const ran = await ports.processes.run(PBCOPY, [], {
          cwd: '/',
          env: { PATH: '/usr/bin:/bin' },
          timeoutMs: COPY_TIMEOUT_MS,
          stdin: url,
        })
        copied = ran.exit.code === 0
      } catch {
        copied = false
      }
    }
    show(copied ? `link copied: ${url}` : `could not copy; the link is ${url}`)
  }

  const openLink = async (url: string): Promise<void> => {
    const printed = capture()
    const loaded = await loadConfig({ args: [], io: printed.io, ports })
    if (!loaded.ok) return show(lastLine(printed.text()) || 'could not read config.toml')
    const opened = await ports.links.open(url, loaded.config.openLinksWith)
    if (!opened.ok) return show(`${opened.sentence}; the link is ${url}`)
    show(opened.note === undefined ? `opened in ${opened.via}: ${url}` : `${opened.note}: ${url}`)
  }

  const perform = async (action: Action): Promise<void> => {
    switch (action.kind) {
      case 'quit':
        finish(action.code)
        return
      case 'refresh':
        await refresh()
        return
      case 'copy':
        await copy(action.url)
        return
      case 'open':
        await openLink(action.url)
        return
      case 'pause':
        await runCommand(pauseCommand, [])
        return
      case 'resume':
        await runCommand(resumeCommand, [])
        return
      case 'dismiss': {
        const { item } = action
        const target =
          item.repo !== null && item.number !== null
            ? pullKey(item.repo, item.number)
            : String(item.id)
        await runCommand(dismissCommand, [target])
        return
      }
      case 'dismiss-finding': {
        const { target, reason } = action
        await runCommand(dismissFindingCommand, [
          pullKey(target.repo, target.number),
          target.id,
          '--reason',
          reason,
          '--head',
          target.head,
          '--ref',
          target.ref,
          // the question named the findings with the same title, so the answer covers them
          ...(target.siblings.length > 0 ? ['--include-same-title'] : []),
        ])
        return
      }
      case 'undismiss-finding': {
        const { target } = action
        await runCommand(undismissFindingCommand, [
          pullKey(target.repo, target.number),
          target.id,
          '--head',
          target.head,
          '--ref',
          target.ref,
        ])
        return
      }
      case 'review': {
        const { item } = action
        if (item.repo === null || item.number === null)
          return show('this item has no pull request to review')
        await runCommand(reviewCommand, [pullKey(item.repo, item.number)])
        return
      }
      case 'post-draft': {
        const { item, draft } = action
        if (item.repo === null || item.number === null) return show('this item has no pull request')
        const post = answerOf(
          (context) => postDraftCommand(context, { where: 'terminal', draft }),
          [pullKey(item.repo, item.number)],
        )
        underWay.post = post
        const answer = await post
        // left while it ran: the way out below tells the answer
        if (closed) return
        underWay.post = null
        await showAnswer(answer)
        return
      }
    }
  }

  // one thing at a time: a key, a refresh and a command never overlap
  let queue: Promise<void> = Promise.resolve()
  const enqueue = (work: () => Promise<void> | void): void => {
    queue = queue.then(() => (closed ? undefined : work())).catch(crash)
  }

  // Input chunks are numbered as they arrive; `askedAt` is how many had arrived when the open question was drawn.
  // A y or n from a chunk up to that number was typed before the question could be seen, so it is no answer. Neither is
  // one that came with other keys: a long paste arrives in several chunks, so a later one can hold a y nobody meant.
  let arrived = 0
  let askedAt = 0

  const onKey = (key: string, chunk: number, alone: boolean): Promise<void> => {
    if (closed) return Promise.resolve()
    const answering = state.confirm !== null && (key === 'y' || key === 'n')
    // a window too small to draw the question has not asked it
    if (answering && (chunk <= askedAt || !alone || tooSmall(screen.size()))) {
      show(ANSWER_HINT)
      return Promise.resolve()
    }
    const wasAsking = state.confirm !== null
    const step = reduce(state, key)
    state = step.state
    draw()
    if (!wasAsking && state.confirm !== null) askedAt = arrived
    return step.action === undefined ? Promise.resolve() : perform(step.action)
  }

  const unsubscribe = ports.signals.subscribe((signal) => finish(SIGNAL_EXIT[signal]))
  screen.write(ENTER_SCREEN)
  let closeInput: () => void = () => undefined
  try {
    closeInput = screen.open({
      onInput: (chunk) => {
        const keys = parseKeys(chunk)
        if (keys.includes('ctrl-c')) return finish(EXIT_SIGINT)
        const chunkNumber = ++arrived
        enqueue(async () => {
          for (const key of keys) await onKey(key, chunkNumber, keys.length === 1)
        })
      },
      onResize: () => enqueue(draw),
    })
    draw()
    const ticker = (async (): Promise<void> => {
      while (!aborted.signal.aborted) {
        await ports.sleeper.sleep(REFRESH_MS, aborted.signal)
        if (!aborted.signal.aborted) enqueue(refresh)
      }
    })().catch(crash)
    const code = await ended
    aborted.abort()
    await ticker
    return code
  } finally {
    aborted.abort()
    unsubscribe()
    closeInput()
    closed = true
    screen.write(LEAVE_SCREEN)
    if (underWay.post !== null) {
      say(POST_UNDER_WAY)
      say(await underWay.post.catch(() => POST_UNKNOWN))
    }
  }
}
