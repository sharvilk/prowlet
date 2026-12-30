// The real files and services behind the stateful commands, built once by the shell.
//
//   <state folder>/            default ~/.prowlet, or $PROWLET_HOME when absolute
//     config.toml              read by `readConfig` (no larger than 256 KiB)
//     state.db                 the queue, the history, the pause switch (watch-store.ts)
//     prowlet.lock             the single-instance lock (lockfile.ts)
//     prowlet.log              the background service's output (written by launchd or systemd)
//     clones/<owner>/<name>.git  PRowlet's own bare clones (cloneStore.ts)
//     backups/reset-<time>/    the history `prowlet reset` moved aside (history.ts)
//     profile/                 the owner's notes (profile.ts, core/memory.ts)

import { readFile, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'

import type { AppPorts, Clock, ConfigFile, ProcessPort, Rng } from '../core/ports.js'
import type {
  ApprovalWriter,
  RequestWriter,
  ReviewWriter,
  SubmitWriter,
  WithdrawWriter,
} from '../core/review-writer-types.js'
import type { TokenSource } from '../core/watch-ports.js'
import { CLONES_FOLDER, folderBytes } from './cloneStore.js'
import { psSessionDetector } from './claudeSessions.js'
import { ghTokenSource } from './gh-token.js'
import { githubWriter } from './githubWriter.js'
import { githubHttp } from './github-http.js'
import type { FetchLike } from './github-http.js'
import { nodeFiles } from './files.js'
import { nodeHistory } from './history.js'
import { boundLog } from './logBound.js'
import { tightenStateFolder } from './stateFolderMode.js'
import { fileLock } from './lockfile.js'
import { nodeProfile } from './profile.js'
import { nodeProgramFinder } from './program.js'
import { systemRng } from './random.js'
import { gateWriter } from '../core/stopGate.js'
import { LAST_LOOK_REFUSED, lastLook } from '../core/lastLook.js'
import type { LookedAt } from '../core/lastLook.js'
import { redactionClause } from '../core/publishStep.js'
import type { RedactionKinds } from '../core/redact.js'
import { aliasesOf } from '../core/pathAliases.js'
import { runClearCheck } from '../core/runner.js'
import { nodeFileLines } from './fileLines.js'
import { createRepoAccess } from './repoAccess.js'
import { nodePassLedger, PASSES_FOLDER } from './passLedger.js'
import { reclaimOrHold } from './passReclaim.js'
import { forJob, gitReviewRunner } from './reviewRunner.js'
import { lookupProgram } from './lookupProgram.js'
import { openWatchStateReadOnly, openWatchStore } from './watch-store.js'
import { makeCheckFolder, nodeWorkspace, workspaceLeftovers } from './workspace.js'

export const CONFIG_NAME = 'config.toml'
export const LOCK_NAME = 'prowlet.lock'
export const LOG_NAME = 'prowlet.log'
export const MAX_CONFIG_BYTES = 256 * 1024

export const STATE_HOME_REFUSAL =
  'PROWLET_HOME must be an absolute path; it is set to a relative one'

export const HOME_FOLDER_REFUSAL =
  'the home folder must be an absolute path; HOME is set to a relative one'

/** `$PROWLET_HOME`, or the home folder when it is what the state folder hangs from, is not an absolute path. The message never echoes the value. */
export class StateHomeError extends Error {
  constructor(message: string = STATE_HOME_REFUSAL) {
    super(message)
    this.name = 'StateHomeError'
  }
}

/**
 * The state folder: `$PROWLET_HOME` when it is an absolute path, else `<home>/.prowlet`. An empty
 * value counts as unset; any other value that is not absolute throws `StateHomeError`, so a
 * relative setting never silently lands in the real folder. A relative home folder (a relative
 * `HOME`) is refused the same way, whatever `PROWLET_HOME` says, so every path under the state
 * folder, the clones folder included, and every path taken from the home folder is absolute in a
 * running service.
 */
export function stateFolder(
  env: Readonly<Record<string, string | undefined>>,
  home: string,
): string {
  // Refused whatever PROWLET_HOME says: the service file, the review child's HOME and gh's folder all come from it.
  if (!isAbsolute(home)) throw new StateHomeError(HOME_FOLDER_REFUSAL)
  const override = env['PROWLET_HOME']
  if (override === undefined || override === '') return join(home, '.prowlet')
  if (!override.startsWith('/')) throw new StateHomeError()
  return override
}

/** The state folder's real path when that is not the folder itself (a link); undefined when it is the same or cannot be read. */
async function realStateFolder(folder: string): Promise<string | undefined> {
  try {
    const real = await realpath(folder)
    // the /private spelling of /var, /tmp or /etc is the same folder, not a link
    return aliasesOf(folder).includes(real) ? undefined : real
  } catch {
    return undefined
  }
}

export function nodeApp(deps: {
  env: Readonly<Record<string, string | undefined>>
  home: string
  processes: ProcessPort
  clock: Clock
  selfPid: number
  /** The shuffle that hides which lens found what in a review; the system's own when not given. */
  rng?: Rng
  /** Replaces the network for GitHub reads and writes; only tests pass it. */
  fetchImpl?: FetchLike
  /** Replace how the reader and the writer are built, to see which token source each gets; only tests pass them. */
  makeHttp?: typeof githubHttp
  makeWriter?: typeof githubWriter
  /** Replaces the review runner, to see what it is built with; only tests pass it. */
  makeReviewRunner?: typeof gitReviewRunner
  /** Where a one-line warning from the service goes (the error stream); nothing is written when not given. */
  warn?: (line: string) => void
}): AppPorts {
  const folder = stateFolder(deps.env, deps.home)
  const paths = {
    folder,
    config: join(folder, CONFIG_NAME),
    state: join(folder, 'state.db'),
    lock: join(folder, LOCK_NAME),
    clones: join(folder, CLONES_FOLDER),
    log: join(folder, LOG_NAME),
  }
  let http: ReturnType<typeof githubHttp> | undefined
  let approvalWriter: (ApprovalWriter & WithdrawWriter) | undefined
  let requestWriter: RequestWriter | undefined
  let submitWriter: SubmitWriter | undefined
  let fullWriter: ReviewWriter | undefined
  const builtWriter = (): ReviewWriter => {
    // the one place a writer is built, so every write has had its last look
    fullWriter ??= lastLook(
      (deps.makeWriter ?? githubWriter)({
        tokens: tokens(),
        ...(deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
      }),
      (target, kinds, refused) => void tellLastLook(target, kinds, refused),
    )
    return fullWriter
  }
  let tokenSource: TokenSource | undefined
  let pinned: string | null = null
  const ledger = nodePassLedger({
    dir: join(folder, PASSES_FOLDER),
    now: () => deps.clock.now(),
    servicePid: deps.selfPid,
  })

  /** Tells the owner what the last look found: a warning, and a history line with kinds and counts only. */
  const tellLastLook = async (
    target: LookedAt,
    kinds: RedactionKinds,
    refused: boolean,
  ): Promise<void> => {
    const count = Object.values(kinds).reduce((sum, n) => sum + n, 0)
    const detail = refused
      ? `the last check before posting refused the text: ${LAST_LOOK_REFUSED}`
      : `the last check before posting: ${redactionClause(count, kinds)}`
    deps.warn?.(`prowlet: ${target.repo}#${target.number}: ${detail}\n`)
    try {
      const store = await openWatchStore(paths.state)
      try {
        const { repo, number } = target
        store.addEvent({ kind: 'last_look', repo, number, headSha: null, detail }, deps.clock.now())
      } finally {
        store.close()
      }
    } catch {
      // the warning above already said it, and a history that cannot be opened must not stop a write
    }
  }

  const tokens = (): TokenSource => {
    tokenSource ??= ghTokenSource({
      processes: deps.processes,
      clock: deps.clock,
      env: deps.env,
      cwd: deps.home,
      account: () => pinned,
    })
    return tokenSource
  }

  const app: AppPorts = {
    paths,

    async readConfig(): Promise<ConfigFile> {
      try {
        const info = await stat(paths.config)
        if (!info.isFile() || info.size > MAX_CONFIG_BYTES) return { kind: 'unreadable' }
        const folder = await stat(dirname(paths.config))
        const loose = process.platform !== 'win32' && ((info.mode | folder.mode) & 0o022) !== 0
        return { kind: 'text', text: await readFile(paths.config, 'utf8'), writableByOthers: loose }
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'ENOENT'
          ? { kind: 'missing' }
          : { kind: 'unreadable' }
      }
    },

    boundLog: () => boundLog(paths.log),

    tightenStateFolder: () => tightenStateFolder(folder, deps.home),

    systemTimeZone: () => Intl.DateTimeFormat().resolvedOptions().timeZone,

    openStore: () => openWatchStore(paths.state),

    openStateReadOnly: () => openWatchStateReadOnly(paths.state),

    lock: fileLock({ path: paths.lock, processes: deps.processes, selfPid: deps.selfPid }),

    history: nodeHistory(paths),

    profile: nodeProfile(paths.folder, nodeFiles),

    tokens,

    pinAccount(login) {
      if (login === pinned) return
      pinned = login
      tokenSource?.invalidate()
    },

    forgetToken() {
      tokenSource?.invalidate()
    },

    github() {
      http ??= (deps.makeHttp ?? githubHttp)({
        tokens: tokens(),
        ...(deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
      })
      return http
    },

    approvalWriter(gate) {
      if (approvalWriter === undefined) {
        const full = builtWriter()
        // The approval path's calls and nothing more: the fixed-event approval and the dismissal of PRowlet's own approval.
        approvalWriter = {
          createPendingReview: (...args) => full.createPendingReview(...args),
          createCommentReview: (...args) => full.createCommentReview(...args),
          createApprovalReview: (...args) => full.createApprovalReview(...args),
          dismissReview: (...args) => full.dismissReview(...args),
        }
      }
      return gateWriter(approvalWriter, gate)
    },

    requestWriter(gate) {
      requestWriter ??= {
        createChangesReview: (...args) => builtWriter().createChangesReview(...args),
      }
      return gateWriter(requestWriter, gate)
    },

    submitWriter(gate) {
      submitWriter ??= {
        submitPendingReview: (...args) => builtWriter().submitPendingReview(...args),
      }
      return gateWriter(submitWriter, gate)
    },

    sessions: () => psSessionDetector({ processes: deps.processes, selfPid: deps.selfPid }),

    cloneStoreBytes: () => folderBytes(paths.clones),

    workspaceLeftovers: () => workspaceLeftovers(),

    passNotes: () => {
      try {
        return Promise.resolve(ledger.list().length)
      } catch {
        return Promise.resolve(null)
      }
    },

    reclaimKilledPasses: (config) =>
      reclaimOrHold({
        passesDir: join(folder, PASSES_FOLDER),
        processes: deps.processes,
        now: () => deps.clock.now(),
        ownPid: deps.selfPid,
        timeouts: config.timeouts,
      }),

    askIo: async (config) => ({
      processes: deps.processes,
      workspace: nodeWorkspace(deps.processes, deps.env),
      programs: nodeProgramFinder,
      env: deps.env,
      stateFolder: paths.folder,
      stateFolderReal: await realStateFolder(paths.folder),
      passes: forJob(ledger, null),
      repos: createRepoAccess({
        processes: deps.processes,
        programs: nodeProgramFinder,
        env: deps.env,
        clonesDir: paths.clones,
        maxClonesBytes: config.clones.maxGib === null ? null : config.clones.maxGib * 1024 ** 3,
        timeouts: config.timeouts,
        account: () => pinned,
        ...(deps.warn === undefined ? {} : { warn: deps.warn }),
      }),
      lines: nodeFileLines(),
      emptyFolder: () => makeCheckFolder(),
    }),

    clearCheck: (maxBudgetUsd, model, effort) => async (signal) => {
      const folder = await makeCheckFolder()
      if (folder === null) return { kind: 'failed' }
      try {
        return await runClearCheck(
          {
            processes: deps.processes,
            env: deps.env,
            programs: nodeProgramFinder,
            stateFolder: paths.folder,
            stateFolderReal: await realStateFolder(paths.folder),
            passes: forJob(ledger, null),
          },
          folder.dir,
          signal,
          maxBudgetUsd,
          model,
          effort,
        )
      } finally {
        await folder.remove()
      }
    },

    reviewer: (config) =>
      (deps.makeReviewRunner ?? gitReviewRunner)({
        processes: deps.processes,
        workspace: nodeWorkspace(deps.processes, deps.env),
        programs: nodeProgramFinder,
        env: deps.env,
        clonesDir: paths.clones,
        stateFolder: paths.folder,
        stateFolderReal: () => realStateFolder(paths.folder),
        passes: ledger,
        lookupProgram: lookupProgram(),
        maxClonesBytes: config.clones.maxGib === null ? null : config.clones.maxGib * 1024 ** 3,
        limits: config.limits,
        timeouts: config.timeouts,
        github: () => app.github(),
        account: () => pinned,
        rng: deps.rng ?? systemRng,
        ...(deps.warn === undefined ? {} : { warn: deps.warn }),
      }),
  }
  return app
}
