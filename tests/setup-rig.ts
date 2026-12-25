// A machine in memory for the `init` and `service` tests: files, programs, a terminal, a state
// database and a clock that moves when something sleeps. Nothing real is touched.

import { main } from '../src/core/cli.js'
import type { Ports, Ran } from '../src/core/ports.js'
import type { GithubHttp, WatchStore } from '../src/core/watch-ports.js'
import { openWatchStore } from '../src/ports/watch-store.js'
import {
  fakePorts,
  fakeSetup,
  fixedClock,
  memoryAppletFiles,
  memoryFiles,
  scriptedTerminal,
} from './fakes.js'

export const HOME = '/home/test'
export const CONFIG = `${HOME}/.prowlet/config.toml`
export const LOG = `${HOME}/.prowlet/prowlet.log`
export const PLIST = `${HOME}/Library/LaunchAgents/dev.prowlet.service.plist`
export const UNIT = `${HOME}/.config/systemd/user/prowlet.service`
export const TOKEN = 'ghp_SECRETTOKEN0123456789'
export const HOOK = 'https://hooks.example.com/services/SECRETPATH'

export function ran(code: number, stdout = '', stderr = ''): Ran {
  return {
    exit: { code, signal: null },
    stdout,
    stderr,
    timedOut: false,
    aborted: false,
    killed: false,
    truncated: false,
  }
}

export const GH_OK = ran(
  0,
  `github.com\n  ✓ Logged in to github.com account octo-cat (keyring)\n  - Token: ${TOKEN}\n  - Token scopes: 'gist', 'read:org', 'repo', 'workflow'\n`,
)
export const CLAUDE_OK = ran(0, '{"loggedIn":true,"email":"me@example.com"}\n')

export type Options = {
  platform?: string
  uid?: number
  /** The account name the operating system reports (default `tester`). */
  user?: string
  interactive?: boolean
  answers?: string[]
  env?: Record<string, string>
  files?: Record<string, string>
  tools?: Record<string, string>
  gh?: Ran
  claude?: Ran
  /** `launchctl bootstrap` / `systemctl enable` result. */
  load?: Ran
  /** The results of the first `launchctl bootstrap` calls, in order; later calls give `load`. */
  bootstrapResults?: Ran[]
  /** What `launchctl managername` prints (default `Aqua`, a screen session); `fail` makes it fail. */
  session?: string
  /** Which call to sleep (counting from 1) records a fresh watch pass; never when absent. */
  passOnSleep?: number
  loaded?: boolean
  /** After a bootout, how many `launchctl print` calls still find the job (it is still being torn down). */
  stopsAfterPrints?: number
  /** After a refused `launchctl bootstrap`, how many `launchctl print` calls still find the job. */
  listedAfterRefusal?: number
  /** After a bootout, how many `launchctl print` calls fail with an exit that is not "not found" (a timeout, a broken launchctl). */
  printErrors?: number
  /** The process id the service manager reports for the loaded service. */
  servicePid?: number
  /** systemd's ActiveState for the loaded unit (default `active`); `activating` is an auto-restart. */
  activeState?: string
  /** Whether `systemctl is-enabled` says yes (default: whenever the unit is loaded). */
  enabled?: boolean
  /** A live PRowlet (not the service) or the service itself holds the lock, with this process id. */
  lockHeldBy?: number
  /** Replaces the lock reader, to count its reads or make them fail. */
  lockInspect?: () => Promise<{ held: false } | { held: true; pid: number }>
  /** Which call to sleep records a failed watch pass with this failure kind instead. */
  failOnSleep?: { call: number; kind: 'token_unavailable' | 'network' }
  /** Which call to sleep leaves a review claimed (state `reviewing`) instead. */
  reviewOnSleep?: number
  /** Replaces the program finder (it gets the PATH searched). */
  find?: (name: string, search: string) => string | undefined
  heartbeat?: { waitMs: number; pollMs: number }
  /** What the state database says the running service was started with: this PRowlet, or one at another version. */
  startedWith?: 'current' | 'other' | { version: string }
  /** The state database to use instead of a fresh in-memory one (to start from recorded repository ids). */
  store?: WatchStore
  /** The version of this command (default `0`). */
  version?: string
  /** GitHub's answers; without it any GitHub read fails the test. */
  github?: GithubHttp
  /** What `loginctl show-user --property=Linger --value` prints (default `yes`). */
  linger?: string
}

export async function rig(options: Options = {}) {
  const platform = options.platform ?? 'darwin'
  const store = options.store ?? (await openWatchStore(':memory:'))
  const clock = fixedClock(Date.parse('2026-11-25T21:00:00Z'))
  const files = memoryFiles(options.files)
  const appletFiles = memoryAppletFiles(files)
  if (options.startedWith !== undefined) {
    const own = fakeSetup(options.version === undefined ? {} : { version: options.version })
    store.patchState({
      startedWith: {
        version:
          typeof options.startedWith === 'object'
            ? options.startedWith.version
            : options.startedWith === 'current'
              ? own.version
              : '0-older',
        nodePath: own.nodePath,
        cliPath: own.cliPath,
        at: clock.now() - 1000,
      },
    })
  }
  const terminal = scriptedTerminal(options.answers ?? [], options.interactive ?? false)
  const calls: string[] = []
  const envs: { line: string; env: Readonly<Record<string, string | undefined>> }[] = []
  const state = { loaded: options.loaded ?? false, sleeps: 0, stopping: 0, printErrors: 0 }
  const tools = options.tools ?? {
    git: '/usr/bin/git',
    gh: '/opt/homebrew/bin/gh',
    claude: `${HOME}/.local/bin/claude`,
  }

  const base = fakePorts()
  const ports: Ports = {
    ...base,
    clock,
    appletFiles,
    sleeper: {
      sleep(ms) {
        state.sleeps++
        clock.set(clock.now() + ms)
        if (state.sleeps === options.passOnSleep) store.patchState({ lastPassAt: clock.now() })
        if (state.sleeps === options.failOnSleep?.call) {
          store.patchState({
            lastPassAt: clock.now(),
            lastFailure: { kind: options.failOnSleep.kind, message: 'x', at: clock.now() },
          })
        }
        if (state.sleeps === options.reviewOnSleep) {
          store.saveCheck(
            {
              repo: 'o/n',
              number: 1,
              seenUpdatedAt: null,
              verdict: 'accepted',
              reason: null,
              baseline: false,
              checkedAt: clock.now() - 1,
              fingerprint: null,
              detail: null,
            },
            {
              repo: 'o/n',
              number: 1,
              headSha: 'a'.repeat(40),
              baseSha: 'b'.repeat(40),
              baseRef: 'main',
              title: 't',
              author: 'a',
              via: 'user',
              state: 'queued',
              source: 'notification',
            },
          )
          store.claimNext(clock.now())
        }
        return Promise.resolve()
      },
    },
    processes: {
      run(file, args, runOptions) {
        const line = [file.split('/').pop(), ...args].join(' ')
        calls.push(line)
        envs.push({ line, env: runOptions?.env ?? {} })
        if (line.startsWith('launchctl print') && state.printErrors > 0) {
          state.printErrors--
          return Promise.resolve(ran(1, '', 'Bad request.\n'))
        }
        if (line.startsWith('launchctl print') && state.stopping > 0) {
          state.stopping--
          return Promise.resolve(ran(0, 'dev.prowlet.service = {\n}\n'))
        }
        if (
          line.startsWith('launchctl print') &&
          state.loaded &&
          options.servicePid !== undefined
        ) {
          return Promise.resolve(
            ran(0, `dev.prowlet.service = {\n\tpid = ${options.servicePid}\n}\n`),
          )
        }
        if (line === 'launchctl managername') {
          return Promise.resolve(
            options.session === 'fail' ? ran(1) : ran(0, `${options.session ?? 'Aqua'}\n`),
          )
        }
        if (line.startsWith('systemctl --user show --property=ActiveState')) {
          return Promise.resolve(
            ran(
              0,
              `ActiveState=${state.loaded ? (options.activeState ?? 'active') : 'inactive'}\n`,
            ),
          )
        }
        if (line.startsWith('systemctl --user is-enabled')) {
          return Promise.resolve(ran((options.enabled ?? state.loaded) ? 0 : 1))
        }
        if (line.startsWith('systemctl --user show')) {
          return Promise.resolve(ran(0, `${options.servicePid ?? 0}\n`))
        }
        if (line.startsWith('loginctl show-user')) {
          return Promise.resolve(ran(0, `${options.linger ?? 'yes'}\n`))
        }
        if (file.endsWith('/gh')) return Promise.resolve(options.gh ?? GH_OK)
        if (file.endsWith('/claude')) return Promise.resolve(options.claude ?? CLAUDE_OK)
        if (line.startsWith('launchctl print')) {
          return Promise.resolve(ran(state.loaded ? 0 : 113))
        }
        if (
          line.startsWith('launchctl bootstrap') ||
          line.startsWith('systemctl --user enable') ||
          line.startsWith('systemctl --user restart') ||
          line.startsWith('launchctl kickstart') ||
          line.startsWith('launchctl kill')
        ) {
          const scripted = line.startsWith('launchctl bootstrap')
            ? options.bootstrapResults?.shift()
            : undefined
          const result = scripted ?? options.load ?? ran(0)
          if (result.exit.code === 0) state.loaded = true
          else if (line.startsWith('launchctl bootstrap'))
            state.stopping = options.listedAfterRefusal ?? 0
          return Promise.resolve(result)
        }
        if (line.startsWith('launchctl bootout') || line.startsWith('systemctl --user disable')) {
          state.loaded = false
          if (line.startsWith('launchctl bootout')) {
            state.stopping = options.stopsAfterPrints ?? 0
            state.printErrors = options.printErrors ?? 0
          }
        }
        return Promise.resolve(ran(0))
      },
    },
    app: {
      ...base.app,
      paths: {
        folder: `${HOME}/.prowlet`,
        config: CONFIG,
        state: `${HOME}/.prowlet/state.db`,
        lock: `${HOME}/.prowlet/prowlet.lock`,
        clones: `${HOME}/.prowlet/clones`,
        log: LOG,
      },
      readConfig: async () => {
        const text = await files.read(CONFIG)
        return text === undefined ? { kind: 'missing' } : { kind: 'text', text }
      },
      lock: {
        acquire: () => Promise.reject(new Error('no lock may be taken in this test')),
        inspect:
          options.lockInspect ??
          (() =>
            Promise.resolve(
              options.lockHeldBy === undefined
                ? { held: false as const }
                : { held: true as const, pid: options.lockHeldBy },
            )),
      },
      ...(options.github === undefined ? {} : { github: () => options.github as GithubHttp }),
      openStore: () => Promise.resolve({ ...store, close: () => undefined } as WatchStore),
      openStateReadOnly: () =>
        Promise.resolve({
          getState: () => store.getState(),
          listJobs: (states) => store.listJobs(states),
          listPins: () => store.listPins(),
          listStandingChangeRequests: () => store.listStandingChangeRequests(),
          listOwnSkips: (since) => store.listOwnSkips(since),
          listUsage: (since) => store.listUsage(since),
          listNoteUse: () => store.listNoteUse(),
          listRecordedRepositoryIds: (repo) => store.listRecordedRepositoryIds(repo),
          close: () => undefined,
        }),
    },
    setup: fakeSetup({
      platform,
      ...(options.version === undefined ? {} : { version: options.version }),
      uid: options.uid ?? 501,
      ...(options.user === undefined ? {} : { user: options.user }),
      home: HOME,
      env: { PATH: '/usr/bin:/bin', ...options.env },
      files,
      terminal,
      programs: {
        find: (name, search) =>
          Promise.resolve(options.find === undefined ? tools[name] : options.find(name, search)),
      },
      heartbeat: options.heartbeat ?? { waitMs: 90_000, pollMs: 2_000 },
    }),
  }

  async function prowlet(...argv: string[]) {
    const out: string[] = []
    const err: string[] = []
    const code = await main(argv, { out: (t) => out.push(t), err: (t) => err.push(t) }, ports, {
      version: '0',
    })
    return { code, out: out.join(''), err: err.join('') }
  }

  return { prowlet, files, calls, envs, state, terminal, store, clock, ports, appletFiles }
}
