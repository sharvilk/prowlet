// Starts the local API beside the loop of `prowlet start` and stops it with the service.
//
//   token file, page files ─► createLocalApi ─► window.listen(port) ─► ok:     status "listening", closed at stop
//                                                       └ not ok:  status "in_use" or "failed", one log line,
//                                                                  and the service keeps reviewing
//   page files missing: the API still listens (the menu-bar icon reads it), but the status is "no_page", so `status`
//   and `prowlet open` say the window cannot open.
//
// The window's actions (pause, resume, review again, dismiss, dismiss a finding with or without keeping its reason as a
// note, undo a dismissal, post the draft, keep a note, remove a note) run the terminal's own command handlers
// (`pauseCommand`, `resumeCommand`, `reviewCommand`, `dismissCommand`, `dismissFindingCommand`,
// `undismissFindingCommand`, `rememberCommand`, `memoryCommand`, and `postDraftCommand`, which `prowlet tui` runs too) with the same ports,
// each with an `Io` that keeps what the command printed; the answer is the command's last line, cleaned like the
// terminal UI's notice. A question and its cancel are not commands run whole: they call the storing half of
// `prowlet ask` (askEnqueue.ts) and the store's cancel, and wake the service's chat worker; neither waits for it.
//
// With `[window] enabled = false` none of that happens: no token file, no port, and the status is "off". The setting
// is read when the service starts; a change made while it runs applies at the next start.
//
// The token file fails closed while the service runs: when it goes missing, stops being the owner's private regular
// file, or stops holding a token, the service writes a new token and refuses every earlier cookie; when the state
// folder is not the owner's alone, it keeps no window session at all until that is fixed.
//
// The state database's `windowStatus` is what `prowlet status` and `doctor` read, from their own process.

import { enqueueAsk } from './askEnqueue.js'
import { EXIT_OK, withState } from './command-common.js'
import { dismissCommand } from './command-dismiss.js'
import { dismissFindingCommand, undismissFindingCommand } from './command-findings.js'
import { pauseCommand, resumeCommand } from './command-pause.js'
import { postDraftCommand } from './postDraft.js'
import { reviewCommand } from './command-review.js'
import type { CommandContext, Handler } from './commands.js'
import { LAUNCHER_STALE_MS, launcherName, sweepLaunchers } from './launcher.js'
import { memoryCommand, rememberCommand } from './command-memory.js'
import { readOnlyNotes } from './memoryStore.js'
import { WINDOW_TOKEN_NAME, createLocalApi, createRefusalLog } from './localApi.js'
import type {
  ActionResult,
  ApiStore,
  AskActionResult,
  CancelAskResult,
  PageFiles,
  WindowActions,
} from './localApi.js'
import { cleanLine } from './notifyEvent.js'
import type { ProwletConfig } from './config.js'
import type { WatchState } from './watch-types.js'

/** The longest sentence an action answers with. */
const ANSWER_MAX = 400
/** What a dismissal's line says when no review could be queued: the reason is in the parentheses. */
const QUEUE_REFUSED = /no review could be queued \((.*)\); ask for one with/
/** The sentence a dismissal adds for findings of the same problem that still hold approval (`sameProblemSentence`). */
const SAME_PROBLEM =
  /\d+ more findings? (?:is|are) the same problem and (?:still holds? the approval|(?:is|are) still listed): [^;]*; dismiss (?:it|them) too if (?:it is|they are) not a problem/

/**
 * The actions of the window: each calls the terminal's handler with the arguments the terminal would be given.
 *
 * The handlers re-read config.toml and pin the account on their app port, which is the running service's own. The
 * service moves its pin only in `turn()`, at the next watch pass after the account changes in config.toml, and clears
 * its stored login in the same step. An action must not move it: outside `turn()` the new account's token would
 * sit beside the old stored login until the next pass. So the context given to the handlers has a `pinAccount`
 * that does nothing. This is safe because pause and dismiss only read the clock and write the state database, resume
 * also looks at who holds the service's lock, review makes one read-only GitHub call (whether PRowlet's draft is still pending), and post-draft reads the
 * pull request and its reviews and then submits the one draft, all with the service's own port and stored login,
 * which change together in `turn()`.
 *
 * Dismissing a finding reads and writes the state database and then makes the same ask as `review`. Keeping or
 * removing a note reads and writes only the owner's notes folder (and, best effort, one history row); neither is
 * held back by a paused service. Every window action but a question and its cancel runs in its turn, one at a time; a terminal command in another
 * process is not in that line (see the notes store for what a read-modify-write of one file can lose).
 *
 * An action therefore still runs when config.toml names another account than the one the service runs with, and never
 * pairs a new token with the old login.
 */
export function windowActions(
  serviceContext: CommandContext,
  /** Wakes the service's chat worker, so a question from the window starts at once. */
  wakeAsks: () => void = () => undefined,
): WindowActions {
  const context: CommandContext = {
    ...serviceContext,
    ports: {
      ...serviceContext.ports,
      app: { ...serviceContext.ports.app, pinAccount: () => undefined },
    },
  }
  const run = async (
    handler: Handler,
    args: readonly string[],
    keepQueueRefusal = false,
  ): Promise<ActionResult> => {
    const lines: string[] = []
    const keep = (text: string): void => {
      lines.push(...text.split('\n').filter((line) => line.trim() !== ''))
    }
    const exit = await handler({
      args,
      io: { out: keep, err: keep },
      ports: context.ports,
    })
    const last = (lines[lines.length - 1] ?? '').replace(/^prowlet: /, '')
    // A dismissal that also keeps a note ends on the note's line; the line before it says whether a review was queued,
    // and a refusal to queue one is carried on the end so the window can say it.
    const why = keepQueueRefusal
      ? lines
          .slice(0, -1)
          .map((line) => QUEUE_REFUSED.exec(line)?.[1])
          .find((found) => found !== undefined)
      : undefined
    const clause = why === undefined ? '' : `; no review could be queued (${why})`
    // The note's line ends the output, so the same-problem sentence of the line before it is carried on the end too.
    const same = keepQueueRefusal
      ? lines
          .slice(0, -1)
          .map((line) => SAME_PROBLEM.exec(line)?.[0])
          .find((found) => found !== undefined)
      : undefined
    const more = same === undefined ? '' : `; ${same}`
    return {
      exit,
      message:
        cleanLine(`${last}${clause}${more}`, ANSWER_MAX) || `finished with exit code ${exit}`,
    }
  }
  // What `prowlet ask` would print to a terminal has no reader here: each outcome is one of a fixed list.
  const silent: CommandContext = {
    args: [],
    io: { out: () => undefined, err: () => undefined },
    ports: context.ports,
  }
  const ask = async (repo: string, number: number, question: string): Promise<AskActionResult> => {
    let result: AskActionResult = { kind: 'failed' }
    await withState(silent, async (state) => {
      // No service check: this runs inside the service that answers.
      const made = await enqueueAsk(
        { config: state.config, store: state.store, clock: context.ports.clock },
        { repo, number },
        question,
        'window',
      )
      if (made.kind === 'asked') result = { kind: 'asked', turn: made.id }
      else if (made.kind !== 'not_ready') result = { kind: made.kind }
      return EXIT_OK
    })
    return result
  }
  const cancelAsk = async (
    repo: string,
    number: number,
    turn?: number,
  ): Promise<CancelAskResult> => {
    let result: CancelAskResult = 'failed'
    await withState(silent, ({ store }) => {
      result = store.requestTurnCancel(repo, number, context.ports.clock.now(), turn)
      return Promise.resolve(EXIT_OK)
    })
    return result
  }
  return {
    ask: async (repo, number, question) => {
      const result = await ask(repo, number, question)
      if (result.kind === 'asked') wakeAsks()
      return result
    },
    cancelAsk,
    pause: () => run(pauseCommand, []),
    resume: () => run(resumeCommand, []),
    reviewAgain: (repo, number) => run(reviewCommand, [`${repo}#${number}`]),
    dismiss: (repo, number) => run(dismissCommand, [`${repo}#${number}`]),
    dismissFinding: (repo, number, id, reason, seen, includeSameTitle, remember) =>
      run(
        dismissFindingCommand,
        [
          `${repo}#${number}`,
          id,
          '--reason',
          reason,
          '--head',
          seen.head,
          '--ref',
          seen.ref,
          ...(includeSameTitle ? ['--include-same-title'] : []),
          ...(remember === true ? ['--remember'] : []),
        ],
        remember === true,
      ),
    undismissFinding: (repo, number, id, seen) =>
      run(undismissFindingCommand, [
        `${repo}#${number}`,
        id,
        '--head',
        seen.head,
        '--ref',
        seen.ref,
      ]),
    postDraft: (repo, number) =>
      run((context) => postDraftCommand(context, { where: 'window' }), [`${repo}#${number}`]),
    rememberNote: (repo, text) => run(rememberCommand, [repo, text]),
    removeNote: (id) => run(memoryCommand, ['remove', id]),
  }
}

export type RunningWindow = { close(): Promise<void> }

export async function openWindow(args: {
  context: CommandContext
  /** The settings and store in force at each request. */
  read: () => { config: ProwletConfig; store: ApiStore }
  /** Records the window's status where `status` and `doctor` read it. */
  record(status: WatchState['windowStatus']): void
  say(line: string): void
  /** Wakes the service's chat worker after a question is stored. */
  wakeAsks?: () => void
}): Promise<RunningWindow> {
  const { context, read, record, say } = args
  const { window, clock, app, setup } = context.ports
  const { port: asked, enabled } = read().config.window
  const pid = window.pid
  // A failure here must never replace the loop's own result or error.
  const clear = (): void => {
    try {
      record(null)
    } catch {
      // the status row is a courtesy; the next start replaces it
    }
  }
  const unavailable = (error: 'in_use' | 'failed', line: string): RunningWindow => {
    record({ port: asked, error, pid })
    say(line)
    return { close: () => Promise.resolve(clear()) }
  }

  if (!enabled) {
    // No token is made and no port is bound; a token left by an earlier start is removed, as nothing serves it now.
    try {
      await setup.files.remove(`${app.paths.folder}/${WINDOW_TOKEN_NAME}`)
      await sweepLaunchers(app.paths.folder, setup.files, LAUNCHER_STALE_MS, clock.now())
    } catch {
      say('window: switched off, but the old token file in the state folder could not be removed')
    }
    record({ port: asked, error: 'off', pid })
    return { close: () => Promise.resolve(clear()) }
  }

  let token: string
  try {
    token = await window.token()
  } catch {
    return unavailable(
      'failed',
      'window: the token file could not be read or written, or the state folder is not yours alone (it must belong to you and not be writable by others); the window is unavailable',
    )
  }
  let pages: PageFiles | null = null
  try {
    pages = await window.pages()
  } catch {
    say('window: the page files could not be read; the local API runs without the window page')
  }
  const status = (port: number): NonNullable<WatchState['windowStatus']> => ({
    port,
    error: pages === null ? 'no_page' : null,
    pid,
  })
  const handle = createLocalApi({
    token,
    version: setup.version,
    safeEqual: window.safeEqual,
    sessionMac: window.sessionMac,
    readToken: window.readToken,
    issueToken: window.issueToken,
    notice: say,
    randomId: window.randomId,
    hmac: window.hmac,
    pages,
    read,
    notes: readOnlyNotes(app.profile),
    lock: app.lock,
    actions: windowActions(context, args.wakeAsks),
    clock,
    refused: createRefusalLog({ clock, say }),
    // The launcher file of a spent code holds nothing live any more; remove it so `prowlet open` can return.
    codeSpent: (code, current) => {
      const name = launcherName(window.hmac, current, code)
      void context.ports.setup.files.remove(`${app.paths.folder}/${name}`).catch(() => undefined)
    },
  })
  const listened = await window.listen({ port: asked, handle })
  if (!listened.ok) {
    return unavailable(
      listened.reason,
      listened.reason === 'in_use'
        ? `window: port ${asked} is in use; the window is unavailable until the port is free or window.port in config.toml names another`
        : `window: could not listen on port ${asked}; the window is unavailable`,
    )
  }
  record(status(listened.server.port))
  return {
    async close() {
      try {
        await listened.server.close()
      } finally {
        clear()
      }
    },
  }
}
