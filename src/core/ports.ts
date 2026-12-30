// What the core needs from the outside world, as types. The implementations live in the ports folder and
// are handed in by the shell (the index module); tests hand in fakes.

import type { AskIo } from './askRun.js'
import type { NotifySettings, ProwletConfig } from './config.js'
import type { NotifyEvent, NotifyResult } from './notifyEvent.js'
import type { LocalApiHandle, PageFiles } from './localApi.js'
import type { LockPort } from './lockfile.js'
import type { OpenLinksWith } from './openLinks.js'
import type { ReclaimReport } from './passRecovery.js'
import type { ReviewRunner } from './reviewRecord.js'
import type { ClearCheck } from './runner.js'
import type { Effort } from './usage.js'
import type { AttemptGate } from './stopGate.js'
import type {
  ApprovalWriter,
  RequestWriter,
  SubmitWriter,
  WithdrawWriter,
} from './review-writer-types.js'
import type { SessionDetector } from './scheduling.js'
import type { GithubHttp, TokenSource, WatchStore } from './watch-ports.js'
import type { WatchState } from './watch-types.js'

/** The current time, in milliseconds since the Unix epoch. */
export type Clock = {
  now(): number
}

/** Waiting for the long-running command; a stop request ends it early. */
export type Sleeper = {
  /** Resolves after `ms` milliseconds, or at once when `signal` is (or becomes) aborted. */
  sleep(ms: number, signal: AbortSignal): Promise<void>
}

/** The notifier behind the settings: one event down every channel they turn on. It never rejects. */
export type NotifierPort = {
  send(event: NotifyEvent): Promise<NotifyResult[]>
}

/** A random number in [0, 1). */
export type Rng = {
  next(): number
}

export type StartOptions = {
  /** The folder the program runs in. */
  cwd: string
  /** Its whole environment; nothing is added, and a variable set to `undefined` is left out. */
  env: Readonly<Record<string, string | undefined>>
  /** After this long it is asked to end (SIGTERM); if it ignores that for a grace period it is killed (SIGKILL). */
  timeoutMs: number
  /** How long a program may ignore SIGTERM before it is killed; the port's default when omitted. */
  graceMs?: number
  /** Text written to the program's standard input, then closed; without it the program gets no input. */
  stdin?: string
  /**
   * Run the program in its own process group and, at the timeout, on abort and once it has ended,
   * signal the whole group, so grandchildren cannot outlive it.
   */
  group?: boolean
  /** Aborting ends the program the way the timeout does, and `aborted` is set on the result. */
  signal?: AbortSignal
  /** End the program the way the timeout does as soon as an output stream passes the cap (`truncated` is set). */
  endAtCap?: boolean
  /**
   * The most bytes of each output stream kept, the rest dropped with `truncated` set. The port's own
   * default (1 MiB) when omitted. A run that streams file text through standard output names a larger one.
   */
  outputCap?: number
  /**
   * The most bytes of standard output alone kept, in place of `outputCap`; `Infinity` keeps all of it.
   * Standard error stays under `outputCap`. Only a run whose output is the very text under review
   * (git's diff) asks for more.
   */
  stdoutCap?: number
  /** Called once, right after the program is spawned, with its process id (the group's id with `group`); not called when it could not be spawned. It must not throw. */
  onStart?: (started: { pid: number }) => void
}

/** How a program ended: with an exit code, or by a signal. */
export type Exit =
  | { readonly code: number; readonly signal: null }
  | { readonly code: null; readonly signal: string }

export type Ran = {
  exit: Exit
  stdout: string
  stderr: string
  timedOut: boolean
  /** True when the run was ended because `signal` was aborted. */
  aborted: boolean
  /** True when the program ignored SIGTERM for the whole grace period and was sent SIGKILL. */
  killed: boolean
  /** True when either output stream hit the size cap and the rest was dropped. */
  truncated: boolean
  /** True when it was the standard output that hit the cap; absent from fakes that do not say. */
  stdoutTruncated?: boolean
}

/**
 * The one way PRowlet starts another program (`gh`, `claude`, `git`): a file and an argument
 * vector, never a command line, so no argument is ever read as shell syntax.
 */
export type ProcessPort = {
  run(file: string, args: readonly string[], options: StartOptions): Promise<Ran>
}

/** Finds a program the way a shell would, but only in absolute folders. */
export type ProgramFinder = {
  /**
   * The absolute path of the first regular, executable file called `name` in an absolute entry of
   * `pathValue`, or `undefined`. A file inside `excludeRoot` is never returned.
   */
  find(name: string, pathValue: string, excludeRoot?: string): Promise<string | undefined>
}

/** The configuration file as found on disk. */
export type ConfigFile =
  | { kind: 'missing' }
  | { kind: 'unreadable' }
  | {
      kind: 'text'
      text: string
      /** True when the file or its folder can be written by the group or others (never set where the system has no such modes). */
      writableByOthers?: boolean
    }

/** What `prowlet reset` moved aside, and the way back. */
export type MovedAside = {
  /** The new backup folder. */
  folder: string
  /** The file names that went into it. */
  moved: readonly string[]
  /** Puts them back, removing a fresh database made since; returns the names that could not be put back (empty when all are back). */
  undo(): Promise<string[]>
}

/** The switches the owner (or PRowlet's own usage-limit pause) set in the state database, which a reset carries over. */
export type CarriedSwitches = Pick<
  WatchState,
  | 'paused'
  | 'pausedAt'
  | 'pausedFor'
  | 'usageLimit'
  | 'approvalsOff'
  | 'requestChangesOff'
  | 'login'
>

/** A pull request with an approval of PRowlet's own that still stands. */
export type StandingPull = { repo: string; number: number }

/** Rows read from the old database for the fresh one (opaque to the core): the table, its columns, the rows, and the pull request they belong to. */
export type CarryPart = {
  table: string
  columns: string[]
  rows: unknown[][]
  pull: string | null
}

/** Everything a reset copies into the fresh database: the rows, and for each standing pull request how many approvals stand. */
export type CarryData = {
  parts: CarryPart[]
  pulls: {
    repo: string
    number: number
    approved: number
    /** How many live requests for changes of PRowlet's own the pull request has. */
    requests: number
    /** An approval or an approval hold that may be live stands on it (a pull request with only a request does not). */
    watchesApproval: boolean
  }[]
}

/** A job the start-up recovery could not turn into a watched approval: `closed` when it was ended as failed, false when it stayed claimed. */
export type UnrecordedApproval = {
  jobId: number
  pull: string
  /** The short head the approval may be for. */
  head: string
  closed: boolean
  /** A needs-you notice was written for it. */
  notified: boolean
}

/** What the old state database says, read under the lock after a checkpoint. */
export type OldHistory =
  | { kind: 'none' }
  /** It cannot be read: empty, corrupt, or from a newer PRowlet. */
  | { kind: 'unreadable'; why: 'empty' | 'corrupt' | 'newer'; code: string }
  /** It can be read but not checkpointed, or its standing approvals not listed: a reset must not go on. */
  | { kind: 'failed'; step: 'open' | 'recovery' | 'checkpoint' | 'approvals'; code: string }
  | {
      kind: 'read'
      switches: CarriedSwitches
      standing: StandingPull[]
      carry: CarryData
      /** The approvals the recovery could not watch (absent when none); their closed jobs and notices are in `carry`. */
      unrecorded?: UnrecordedApproval[]
    }

/**
 * PRowlet's history files (the state database with its write-ahead and shared-memory files, and the service log), for
 * `prowlet reset`. It never touches anything else in the state folder.
 */
export type HistoryPort = {
  /** The names of the history files that exist now. Rejects with `MoveRefusedError` when one of them, or `backups`, is a symbolic link. */
  present(): Promise<string[]>
  /**
   * Opens the old database (its migrations run), runs `recover` on it (the service's start-up recovery), checkpoints its
   * write-ahead log, reads the switches and the standing approvals, then closes it: no handle on it stays open. Never rejects.
   */
  readOld(recover: (store: WatchStore) => readonly UnrecordedApproval[] | void): Promise<OldHistory>
  /**
   * Writes a manifest, then moves the history files into a new folder `backups/reset-<stamp>` (or `-2`, `-3` ... when that
   * exists) in the state folder, mode 0700. Rejects with `MoveRefusedError` (a link), or with `MoveAsideError` (`code`,
   * `left`, `folder`) after putting back whatever it had moved.
   */
  moveAside(stamp: string): Promise<MovedAside>
  /**
   * Copies what `readOld` read (the rows that keep each standing approval or request for changes watched: its outcome
   * rows, its unconfirmed holds, its approval log, its ledger row and its head record; and the repository pins) into the fresh database, in one
   * transaction, and checks every standing approval came across. Rejects with `CarryError` when anything cannot be
   * copied whole.
   */
  carryOver(carry: CarryData): Promise<{ approvals: number; requests: number; pins: number }>
}

/** The files and services the stateful commands use; the shell builds the real ones (ports/app.ts). */
export type AppPorts = {
  /** Where things live, for messages. */
  paths: {
    /** The state folder itself. */
    folder: string
    config: string
    state: string
    lock: string
    clones: string
    /** Where the background service writes its output. */
    log: string
  }
  readConfig(): Promise<ConfigFile>
  /**
   * Cuts the service log down when it is over its limit: the newest part goes to `prowlet.log.1` and `prowlet.log` is
   * truncated in place. Rejects when it cannot; a missing log is not a failure.
   */
  boundLog(): Promise<'missing' | 'within' | 'bounded'>
  /** Makes the state folder its owner's only when others can enter it; true when it changed it. */
  tightenStateFolder(): Promise<boolean>
  /** The machine's IANA time zone name. */
  systemTimeZone(): string
  /** Opens the state database. Rejects with an error named `StoreError` when it cannot be opened. */
  openStore(): Promise<WatchStore>
  /** Opens an existing state database to read its values only: nothing is created, changed or migrated. Rejects like `openStore`. */
  openStateReadOnly(): Promise<
    Pick<
      WatchStore,
      | 'getState'
      | 'listJobs'
      | 'listStandingChangeRequests'
      | 'listOwnSkips'
      | 'listUsage'
      | 'listPins'
      | 'listNoteUse'
      | 'listRecordedRepositoryIds'
      | 'close'
    >
  >
  lock: LockPort
  /** The history files `prowlet reset` moves aside. */
  history: HistoryPort
  /** The owner's notes about repositories (plain files in the state folder's `profile/`). */
  profile: ProfilePort
  /**
   * The program's one GitHub login: the owner's `gh` account, with its short token cache. The same
   * instance every time. `github()` reads with it and `approvalWriter()` writes with it: a pending review is
   * visible only to its author, so a 404 can mean "deleted" only for the account that made it.
   */
  tokens(): TokenSource
  /**
   * Pins `tokens()` to a GitHub login (`gh auth token --user=<login>`). Called with `[github] account`
   * each time the settings are read; a changed login drops the cached token. Until it is called,
   * `tokens()` gives no token at all.
   */
  pinAccount(login: string): void
  /** Drops the cached token, so the next read asks `gh` again; used when GitHub answered as another account. */
  forgetToken(): void
  /** GitHub, read-only; signs in with `tokens()`. */
  github(): GithubHttp
  /**
   * The approval path's writer: the drafts and Comments, the fixed-event approval, and the dismissal of
   * PRowlet's own approval; built on first use, then the same instance. Held only by the publish step's approval branch and the head-move pass; same token source.
   * Each call hands out a writer behind the attempt's gate (`attemptGate`): once the gate has said no, every call answers
   * `refused_after_stop` and sends nothing; once it has said yes, a stop changes nothing.
   */
  approvalWriter(gate: AttemptGate): ApprovalWriter & WithdrawWriter
  /**
   * The request path's writer: the one fixed-event request for changes and nothing else, made for the publisher alone.
   * Built on first use from the same writer and token source, then the same instance; behind the attempt's gate like
   * `approvalWriter`. It is a different object from `approvalWriter`'s, so no holder of that one can reach the call.
   */
  requestWriter(gate: AttemptGate): RequestWriter
  /**
   * The window's post action's writer: submits PRowlet's own pending review as a Comment, behind the gate it is given;
   * the same token source. The window's confirmed action is not part of a review attempt, so it passes a gate that
   * admits every call.
   */
  submitWriter(gate: AttemptGate): SubmitWriter
  /** Looks for the owner's open Claude Code sessions. */
  sessions(): SessionDetector
  /** Disk space PRowlet's own clones use, in bytes (0 when there are none). */
  cloneStoreBytes(): Promise<number>
  /** The `run-*` review and `check-*` limit-check workspaces left in PRowlet's temp folder: how many, and their disk space in bytes; null when they cannot be measured. */
  workspaceLeftovers(): Promise<{ count: number; bytes: number } | null>
  /**
   * What a start does about the `claude` runs a killed service left: ends the process groups of the runs written down
   * (`<state folder>/passes`) whose service is gone, removes their workspace folders and the old `run-*` and `check-*`
   * folders nothing owns. Call it under the lock, before any review starts. It never rejects.
   */
  reclaimKilledPasses(config: ProwletConfig): Promise<ReclaimReport>
  /** How many `claude` runs are written down in the state folder (`<state folder>/passes`): runs in progress, and ones a killed service left that a start has not ended. null when the folder cannot be read. */
  passNotes(): Promise<number | null>
  /** The engine behind one call, for these settings. */
  reviewer(config: ProwletConfig): ReviewRunner
  /**
   * What answering a chat question touches outside the process, for these settings: `claude` and `git`, the checkout,
   * the clone of the repository and the empty folder a question with no files runs in. Built at each question, so a
   * changed `[clones]` or `[timeouts]` applies at once; it rejects only when PRowlet's state folder cannot be resolved.
   */
  askIo(config: ProwletConfig): Promise<AskIo>
  /** The small `claude -p` check that ends a usage-limit wait (runner.ts `runClearCheck`), run in a fresh empty folder that is removed afterwards. It never rejects. */
  clearCheck(
    maxBudgetUsd: number | null,
    model: string | null,
    effort: Effort,
  ): (signal?: AbortSignal) => Promise<ClearCheck>
}

/**
 * The owner's notes folder (`<state folder>/profile`). Names are relative to it, such as `repos/acme__api.md` or
 * `log.md`; the real one is ports/profile.ts.
 */
export type ProfilePort = {
  /** The text of a file, or `undefined` when there is none. Rejects (code `ENOTFILE`) when the name is not a plain file, such as a link, with code `ENOTDIR` when a folder on the way is a link or not a folder, with `EBADUTF8` when the bytes are not UTF-8, and with the system's code for any other failure: only a missing file is `undefined`. */
  read(name: string): Promise<string | undefined>
  /** Writes the whole file or none of it, readable by the owner only; the folders are made private. Rejects like `read` when the file is a link or a folder, with code `EMLINK` when the file has more than one hard link, and with code `ENOTDIR` when a folder on the way is a link. */
  write(name: string, text: string): Promise<void>
  /** Adds a line's worth of text to the end of a file, making it when it is not there; same refusals as `write`. */
  append(name: string, text: string): Promise<void>
  /** The names of the plain files in a folder of it, empty when there is none; folders, links and other things are left out. */
  list(folder: string): Promise<string[]>
}

/** The files `init` and `service` write and read; the real one is ports/files.ts. */
export type FilePort = {
  /** The text of a file, or `undefined` when there is none; any other failure rejects. */
  read(path: string): Promise<string | undefined>
  /**
   * Writes the whole file or none of it: to a temporary file beside it, then renamed over it, with
   * `mode` as its permissions. Missing parent folders are made (readable by the owner only when
   * `privateFolder` is set).
   */
  writeAtomic(path: string, text: string, mode: number, privateFolder?: boolean): Promise<void>
  /**
   * Adds `text` to the end of a file, making it (with `mode`) when it is not there; missing parent folders are made as
   * `writeAtomic` makes them. Nothing already in the file is rewritten.
   */
  append(path: string, text: string, mode: number, privateFolder?: boolean): Promise<void>
  /** Removes one file; a file that is not there is not an error. */
  remove(path: string): Promise<void>
  exists(path: string): Promise<boolean>
  /** What a path is, its permission bits and the user id that owns it, without following a link; `undefined` when there is nothing there. */
  stat(
    path: string,
  ): Promise<{ kind: 'file' | 'dir' | 'other'; mode: number; uid: number } | undefined>
  /**
   * Like `stat`, with the number of hard links, and only a missing path (or one under a file) answers `undefined`: any
   * other failure, a permission error say, rejects instead of reading as "nothing there".
   */
  inspect(
    path: string,
  ): Promise<
    { kind: 'file' | 'dir' | 'other'; mode: number; uid: number; nlink: number } | undefined
  >
  /** Like `read`, but the bytes must be valid UTF-8 (rejects with code `EBADUTF8` otherwise) and any failure but a missing file rejects. */
  readStrict(path: string): Promise<string | undefined>
  /** The names in a folder; empty only when there is no such folder: any other failure rejects. */
  listStrict(path: string): Promise<string[]>
  /** The names in a folder, each with its last change time in milliseconds; empty when there is no such folder. */
  list(path: string): Promise<{ name: string; mtimeMs: number }[]>
  /** The path with every link resolved; `undefined` when it does not exist or cannot be resolved. */
  realpath(path: string): Promise<string | undefined>
}

/** Questions to the person at the terminal. */
export type Terminal = {
  /** True when both standard input and standard output are a terminal. */
  interactive: boolean
  /** Prints `question` and reads one line; `null` when the input ended. */
  ask(question: string): Promise<string | null>
  /** Whether the last question that got no answer was cancelled with Ctrl-C (rather than the input ending). */
  interrupted?(): boolean
}

/** Standard output as a terminal that a waiting command draws on in place. */
export type LiveTerminal = {
  /** True when standard output is a terminal. */
  tty: boolean
  /** True when standard error is a terminal too; nothing is drawn or coloured on it otherwise. */
  errorTty: boolean
  /** The terminal's size in character cells. */
  size(): { columns: number; rows: number }
  /** Writes text to the terminal; it is dropped once the terminal is gone. */
  write(text: string): void
  /** Calls `tick` every `ms` and on a resize, until the returned function is called; it never keeps the process running. */
  every(ms: number, tick: () => void): () => void
  /**
   * Calls `restore` if the process ends before the returned function is called: on exit, and on Ctrl-C, Ctrl-\,
   * `kill` and a closed terminal when nothing else listens for them, after which the process ends by that signal.
   * `job.suspend` is called before Ctrl-Z stops the process, `job.resume` when it goes on.
   */
  guard(restore: () => void, job?: { suspend(): void; resume(): void }): () => void
  /** Whether this process is in the terminal's foreground group now. It starts a program: ask rarely. */
  foreground(): boolean
}

/** The full-screen terminal the `tui` command draws on. */
export type Screen = {
  /** True when both standard input and standard output are a terminal. */
  interactive: boolean
  /** The terminal's size in character cells. */
  size(): { columns: number; rows: number }
  /** Writes text to the terminal; it is dropped once the terminal is gone. */
  write(text: string): void
  /**
   * Puts the terminal in raw mode and starts reading keys: `onInput` gets what was typed, `onResize` is called when
   * the window changes size. The returned function undoes it all (raw mode off, listeners removed) and may be
   * called more than once.
   */
  open(handlers: { onInput(chunk: string): void; onResize(): void }): () => void
}

/** What `init` and `service` need to know about this machine and to change on it. */
export type SetupPorts = {
  /** Node's `process.platform`. */
  platform: string
  uid: number
  /** The login name, for the one command that needs it. */
  user: string
  home: string
  env: Readonly<Record<string, string | undefined>>
  /** The absolute path of the Node that is running PRowlet. */
  nodePath: string
  /** That Node's version, as `process.versions.node` ("22.15.0"). */
  nodeVersion: string
  /** The absolute path of the `prowlet` command file the service runs. */
  cliPath: string
  /** The version of the PRowlet that is running (from its package.json). */
  version: string
  /** PRowlet's own page as the package states it, which a review's footer links to. */
  prowletAddress?: string
  files: FilePort
  programs: ProgramFinder
  terminal: Terminal
  /** After starting the background service: how long to wait for it to show life, and how often to look. */
  heartbeat: { waitMs: number; pollMs: number }
}

/** The signals a long command stops on. */
export type StopSignal = 'SIGINT' | 'SIGTERM' | 'SIGHUP'

/** Where a stop request (Ctrl-C, `kill`) comes from. */
export type SignalSource = {
  /** Calls `handler` for each stop signal until the returned function is called, which removes it. */
  subscribe(handler: (signal: StopSignal) => void): () => void
}

/** A listening local API server. */
export type WindowServer = {
  /** The port it listens on. */
  port: number
  /** Stops listening and drops every open connection; resolves once it has. */
  close(): Promise<void>
}

export type WindowListen =
  { ok: true; server: WindowServer } | { ok: false; reason: 'in_use' | 'failed' }

/**
 * What the token file holds now. `ok`: a token. `invalid`: the file is missing, not a regular file, a link, not the
 * owner's, open to group or others, or not shaped like a token (`file`), or the state folder is not the owner's or can
 * be written by others (`folder`). `unreadable`: a passing I/O error, so nothing is known.
 */
export type TokenRead =
  | { state: 'ok'; token: string }
  | { state: 'invalid'; cause: 'file' | 'folder' }
  | { state: 'unreadable' }

/** The HTTP side of the local API (ports/window.ts): the install's token, a constant-time compare, and a server on 127.0.0.1. */
export type WindowPort = {
  /** The id of the process serving the API; `status` and `doctor` show the window only while that process holds the lock. */
  pid: number
  /** The token in the state folder when it is a private, token-shaped file (so a restart keeps the sessions it signed), else a new one (32 random bytes as base64url) written there readable by the owner only; also removes the launcher files an earlier run left. Rejects when the token file cannot be written or read, or when the state folder is not the owner's and private to them. */
  token(): Promise<string>
  /** The token file as it is now; see `TokenRead`. Never rejects. */
  readToken(): Promise<TokenRead>
  /** Writes a new token the way a start does (whole, 0600, atomically) and returns it. Rejects when it cannot be written. */
  issueToken(): Promise<string>
  /** HMAC-SHA256 of `text` keyed by `key`, as base64url (the session cookie's MAC). */
  sessionMac(key: string, text: string): string
  /** Whether the two texts are equal, in time that does not depend on where they differ. */
  safeEqual(a: string, b: string): boolean
  /** A new random one-time code or nonce (32 random bytes as base64url). */
  randomId(): string
  /** HMAC-SHA256 of `text` keyed by `key`, as hex. */
  hmac(key: string, text: string): string
  /** The page's files, read from the package (never from a request's path). Rejects when one cannot be read. */
  pages(): Promise<PageFiles>
  /** Listens on 127.0.0.1 and gives each request to `handle`; the server enforces the connection, size and time limits. Never rejects. */
  listen(options: { port: number; handle: LocalApiHandle }): Promise<WindowListen>
}

/** What a request to the local server of this machine got back; `ok: false` when nothing answered in time or the answer was not read. */
export type WindowReply = { ok: true; status: number; body: string } | { ok: false }

/** The client `prowlet open` uses to talk to the running service: POST to 127.0.0.1 only, with the headers it names and no others of a browser's (no Origin, no Sec-Fetch-*). */
export type WindowClient = {
  post(options: {
    port: number
    path: string
    headers?: Readonly<Record<string, string>>
    body: string
  }): Promise<WindowReply>
}

/** Starts the browser for `prowlet open`: only through an argument vector, with a minimal environment. */
export type BrowserPort = {
  /** Whether the file at the absolute path exists and can be run. */
  executable(path: string): Promise<boolean>
  /** Starts the program detached and does not wait for it; false when it could not be started. */
  launch(file: string, args: readonly string[]): Promise<boolean>
}

/** What opening a pull request's link did: where it went, and a sentence when that is not what the setting asked for. */
export type LinkOutcome = { ok: true; via: string; note?: string } | { ok: false; sentence: string }

/**
 * Opens a pull request's link the way `open_links_with` says. It takes only `https://github.com/<owner>/<repo>/pull/<n>`
 * and refuses any other address before anything is started; every start is a program and an argument vector, never a shell.
 */
export type LinkPort = {
  open(url: string, setting: OpenLinksWith): Promise<LinkOutcome>
}

/**
 * The menu bar's applet bundle, which PRowlet builds in its own state folder (`<state folder>/menubar/PRowlet.app`),
 * first inside `<state folder>/menubar/build/` and swapped into place only once it is whole. What a compiler cannot do
 * for it: put the packaged owl pictures inside, move the finished bundle in, and delete bundles. Every method that
 * deletes or moves takes the state folder and judges the paths against it (real paths, so a link anywhere in them is
 * refused).
 */
export type AppletFiles = {
  /** Copies the packaged tile pictures into the bundle's resources and marks the bundle as PRowlet's; rejects when they are missing or cannot be written. */
  addResources(bundle: string): Promise<void>
  /**
   * Deletes a bundle PRowlet built, and only that: the path must be `PRowlet.app` directly inside the real folder
   * `<state folder>/menubar`, a real folder (not a link) that holds PRowlet's marker. Nothing there is not an error;
   * anything else rejects.
   */
  removeBundle(bundle: string, stateFolder: string): Promise<void>
  /**
   * Puts the finished bundle in `<state folder>/menubar/build/PRowlet.app` (which must hold PRowlet's marker) in the
   * place of the one at `<state folder>/menubar/PRowlet.app` (absent, or one PRowlet built), then clears the build
   * folder. The old bundle waits in `<state folder>/menubar/previous/` meanwhile, outside the build folder; when the
   * second move fails the first is undone and the old bundle is as it was. When that undo fails too the old bundle is
   * left where it is and the call rejects with `OldAppKept`; a later swap puts a leftover one back first.
   */
  swapIn(stateFolder: string): Promise<void>
  /**
   * Deletes the build folder `<state folder>/menubar/build`, but only one PRowlet made: it holds PRowlet's marker file
   * (or is empty). Nothing there is not an error; any other build folder rejects and stays.
   */
  clearBuild(stateFolder: string): Promise<void>
  /**
   * Takes the install lock, a file in `<state folder>/menubar`, so that two installs or removes never run together.
   * Resolves to the function that releases it, or to null while another live process holds it. A lock left by a
   * process that is gone, or older than a few minutes, is taken over.
   */
  lock(stateFolder: string): Promise<(() => Promise<void>) | null>
}

/** Re-exported where the ports are listed: what `AppPorts.askIo` returns. */
export type { AskIo }

/** Everything a command may use from outside the process. */
export type Ports = {
  clock: Clock
  sleeper: Sleeper
  rng: Rng
  /** Times out a notification send and paces the chat worker's two-second look; kept apart from `sleeper` so the loop's pacing never shares a clock with them. */
  deadlines: Sleeper
  /** The notifier for the `[notify]` settings. */
  notifier(settings: NotifySettings): NotifierPort
  processes: ProcessPort
  /** A one-way SHA-256 of a text, in hexadecimal. */
  fingerprint(text: string): string
  /** The full-screen terminal for `prowlet tui`. */
  screen: Screen
  /** Where waiting commands draw their steps; without it they print plain lines. */
  live?: LiveTerminal
  signals: SignalSource
  app: AppPorts
  /** The local API's server; used only by `start`. */
  window: WindowPort
  /** The client `open` uses to ask the running service for a one-time code. */
  windowClient: WindowClient
  /** Starts a browser for `open`. */
  browser: BrowserPort
  /** Opens a pull request's link where `open_links_with` says. */
  links: LinkPort
  setup: SetupPorts
  /** Builds and removes the menu bar's applet bundle (macOS). */
  appletFiles: AppletFiles
  /** Replaces the switch in code (`codeSwitch`) for a whole run; only tests set it, and `src/index.ts` and `src/ports/` never do. */
  approvalSwitchOverride?: boolean | undefined
}
