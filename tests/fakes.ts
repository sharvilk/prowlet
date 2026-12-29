import { createHmac } from 'node:crypto'

import { sha256 } from '../src/ports/fingerprint.js'
import { NOTHING_RECLAIMED } from '../src/core/passRecovery.js'
import type { ApiNotes } from '../src/core/memoryStore.js'
import { FONT_FILES, FONT_LICENCES } from '../src/core/localApi.js'
import type {
  ActionResult,
  LocalApiHandle,
  PageFiles,
  WindowActions,
} from '../src/core/localApi.js'
import { OldAppKept } from '../src/core/menubar-applet.js'
import type {
  AppletFiles,
  BrowserPort,
  FilePort,
  HistoryPort,
  ProfilePort,
  LinkOutcome,
  LinkPort,
  Ports,
  Screen,
  SetupPorts,
  Terminal,
  WindowClient,
  WindowListen,
  WindowPort,
} from '../src/core/ports.js'
import { DEFAULT_WATCH_CONFIG } from '../src/core/watch-scope.js'
import type { WatchConfig } from '../src/core/watch-scope.js'
import type { OpenLinksWith } from '../src/core/openLinks.js'
import type { FileFacts } from '../src/core/runner.js'

/** Every `acme/*` repository starts its first review at once: for tests that queue a job and expect it to run now. */
export const NO_FIRST_WAIT: WatchConfig = {
  ...DEFAULT_WATCH_CONFIG,
  allow: 'all',
  repos: [{ pattern: 'acme/*', settings: { firstReviewWaitMinutes: 0 } }],
}

/** A clock that only moves when told to. */
export function fixedClock(start = 1000): { now(): number; set(ms: number): void } {
  let current = start
  return { now: () => current, set: (ms) => void (current = ms) }
}

/** A random source that returns the given numbers in turn, then repeats the last. */
/** A deadline that never passes by itself: it ends only when its signal aborts (the sender aborts it once the send settles). */
export const idleDeadlines = {
  sleep(_ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal.aborted) return resolve()
      signal.addEventListener('abort', () => resolve(), { once: true })
    })
  },
}

export function scriptedRng(...values: number[]): { next(): number } {
  let index = 0
  return { next: () => values[Math.min(index++, values.length - 1)] as number }
}

export type MemoryFiles = FilePort & {
  files: Map<string, { text: string; mode: number }>
  /** Folders by path, with their permission bits. */
  dirs: Map<string, number>
  /** Every write, in order. */
  writes: { path: string; mode: number }[]
  /** Links by path, with the path each one resolves to (`realpath` follows them; `stat` does not). */
  links: Map<string, string>
  /** The user id that owns a path; 501 (the fake setup's user) when not set. */
  owners: Map<string, number>
  /** The last change time of a file as `list` reports it; 0 when not set. */
  ages: Map<string, number>
  /** The hard-link count of a path as `inspect` reports it; 1 when not set. */
  hardLinks: Map<string, number>
}

/** Files in memory; a write is whole at once, as the real port's is. */
export function memoryFiles(initial: Record<string, string> = {}): MemoryFiles {
  const files = new Map(Object.entries(initial).map(([k, text]) => [k, { text, mode: 0o644 }]))
  const writes: { path: string; mode: number }[] = []
  const dirs = new Map<string, number>()
  const links = new Map<string, string>()
  const owners = new Map<string, number>()
  const ages = new Map<string, number>()
  const hardLinks = new Map<string, number>()
  const self: MemoryFiles = {
    files,
    links,
    dirs,
    writes,
    read: (path) => Promise.resolve(files.get(path)?.text),
    writeAtomic: (path, text, mode) => {
      files.set(path, { text, mode })
      writes.push({ path, mode })
      return Promise.resolve()
    },
    append: (path, text, mode) => {
      files.set(path, {
        text: (files.get(path)?.text ?? '') + text,
        mode: files.get(path)?.mode ?? mode,
      })
      writes.push({ path, mode })
      return Promise.resolve()
    },
    remove: (path) => {
      files.delete(path)
      return Promise.resolve()
    },
    realpath: (path) => {
      const target = links.get(path)
      if (target === undefined) return Promise.resolve(path)
      const there = files.has(target) || dirs.has(target) || links.has(target)
      return Promise.resolve(there ? target : undefined)
    },
    exists: (path) => Promise.resolve(files.has(path)),
    stat: (path) => {
      const uid = owners.get(path) ?? 501
      if (links.has(path)) return Promise.resolve({ kind: 'other' as const, mode: 0o755, uid })
      const file = files.get(path)
      if (file !== undefined)
        return Promise.resolve({ kind: 'file' as const, mode: file.mode, uid })
      const dir = dirs.get(path)
      return Promise.resolve(
        dir === undefined ? undefined : { kind: 'dir' as const, mode: dir, uid },
      )
    },
    list: (path) =>
      Promise.resolve(
        [...files.keys()]
          .filter(
            (name) => name.startsWith(`${path}/`) && !name.slice(path.length + 1).includes('/'),
          )
          .map((name) => ({
            name: name.slice(path.length + 1),
            mtimeMs: ages.get(name) ?? 0,
          })),
      ),
    owners,
    ages,
    hardLinks,
    inspect: async (path) => {
      const facts = await self.stat(path)
      return facts === undefined ? undefined : { ...facts, nlink: hardLinks.get(path) ?? 1 }
    },
    readStrict: (path) => Promise.resolve(files.get(path)?.text),
    listStrict: async (path) => (await self.list(path)).map((entry) => entry.name),
  }
  return self
}

/** A terminal that answers from a list, then ends its input; `asked` records each question. */
export function scriptedTerminal(
  answers: readonly string[],
  interactive = true,
): Terminal & { asked: string[] } {
  let index = 0
  const asked: string[] = []
  return {
    interactive,
    asked,
    ask(question) {
      asked.push(question)
      return Promise.resolve(index < answers.length ? (answers[index++] as string) : null)
    },
  }
}

/** A screen that is not a terminal: `prowlet tui` refuses it. */
export const noScreen: Screen = {
  interactive: false,
  size: () => ({ columns: 80, rows: 24 }),
  write: () => undefined,
  open: () => () => undefined,
}

export function fakeSetup(overrides: Partial<SetupPorts> = {}): SetupPorts {
  return {
    platform: 'test',
    uid: 501,
    user: 'tester',
    home: '/home/test',
    env: { PATH: '/usr/bin:/bin' },
    nodePath: '/opt/node/bin/node',
    nodeVersion: '22.15.0',
    cliPath: '/opt/prowlet/bin/prowlet.mjs',
    version: '0',
    files: memoryFiles(),
    programs: { find: () => Promise.resolve(undefined) },
    terminal: scriptedTerminal([], false),
    heartbeat: { waitMs: 90_000, pollMs: 2_000 },
    ...overrides,
  }
}

/** A window port that listens nowhere: it keeps the handler it was given, and answers `listen` as the test says. */
export type FakeWindow = WindowPort & {
  /** The options of each `listen` call, in order. */
  listened: { port: number; handle: LocalApiHandle }[]
  /** How many servers were closed. */
  closed: number
  /** What the next `listen` answers; the default is a server on the port asked for. */
  result: WindowListen | undefined
  /** Makes `token` reject. */
  tokenFails: boolean
  /** How many one-time codes or nonces were handed out. */
  ids: number
  /** Makes `pages` reject. */
  pagesFail: boolean
}

/** A notes store with no notes, for a window rig that does not look at them. */
export const NO_NOTES: ApiNotes = {
  list: (repo) => Promise.resolve({ ok: true, file: { repo, notes: [], ignored: [] } }),
  repos: () => Promise.resolve([]),
}

/** Page files that say nothing; a test that reads the real ones passes a folder to `nodeWindow`. */
export const FAKE_PAGES = {
  'index.html': '<!doctype html><title>fake</title>',
  'window.css': 'body{}',
  'owl.css': '',
  'home.css': '',
  'lists.css': '',
  'pull.css': '',
  'screens.css': '',
  'parts.js': '',
  'icons.js': '',
  'owl.js': '',
  'app.js': '',
  'render.js': '',
  'home.js': '',
  'lists.js': '',
  'pull.js': '',
  'ask.js': '',
  'screens.js': '',
  'memory.js': '',
  'favicon.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>',
  'mascot-watching.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>',
  'mascot-problem.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>',
  ...Object.fromEntries([...FONT_FILES, ...FONT_LICENCES].map((file) => [file, `fake ${file}`])),
} as PageFiles

/** Actions that must never run: a test that is not about them hands the handler these. */
export const NO_ACTIONS: WindowActions = {
  pause: () => Promise.reject(new Error('no action expected')),
  resume: () => Promise.reject(new Error('no action expected')),
  reviewAgain: () => Promise.reject(new Error('no action expected')),
  dismiss: () => Promise.reject(new Error('no action expected')),
  dismissFinding: () => Promise.reject(new Error('no action expected')),
  undismissFinding: () => Promise.reject(new Error('no action expected')),
  postDraft: () => Promise.reject(new Error('no action expected')),
  rememberNote: () => Promise.reject(new Error('no action expected')),
  removeNote: () => Promise.reject(new Error('no action expected')),
  ask: () => Promise.reject(new Error('no action expected')),
  cancelAsk: () => Promise.reject(new Error('no action expected')),
}

/** Actions that record each call as text ("pause", "dismiss acme/api#412") and answer with `result`. */
export function recordingActions(result: ActionResult = { exit: 0, message: 'done' }): {
  actions: WindowActions
  calls: string[]
} {
  const calls: string[] = []
  const note = (call: string): Promise<ActionResult> => {
    calls.push(call)
    return Promise.resolve(result)
  }
  return {
    calls,
    actions: {
      pause: () => note('pause'),
      resume: () => note('resume'),
      reviewAgain: (repo, number) => note(`review ${repo}#${number}`),
      dismiss: (repo, number) => note(`dismiss ${repo}#${number}`),
      dismissFinding: (repo, number, id, reason, seen, includeSameTitle, remember) =>
        note(
          `dismiss-finding ${repo}#${number} ${id} ${reason} head=${seen.head} ref=${seen.ref}${includeSameTitle ? ' include-same-title' : ''}${remember ? ' remember' : ''}`,
        ),
      undismissFinding: (repo, number, id, seen) =>
        note(`undismiss-finding ${repo}#${number} ${id} head=${seen.head} ref=${seen.ref}`),
      postDraft: (repo, number) => note(`post ${repo}#${number}`),
      rememberNote: (repo, text) => note(`remember ${repo} ${text}`),
      removeNote: (id) => note(`remove-note ${id}`),
      ask: (repo, number, question) => {
        calls.push(`ask ${repo}#${number} ${question}`)
        return Promise.resolve({ kind: 'asked' as const, turn: calls.length })
      },
      cancelAsk: (repo, number) => {
        calls.push(`cancel-ask ${repo}#${number}`)
        return Promise.resolve('cancelled' as const)
      },
    },
  }
}

export function fakeWindow(token = 'fake-token'): FakeWindow {
  const fake: FakeWindow = {
    listened: [],
    closed: 0,
    result: undefined,
    tokenFails: false,
    pid: 4242,
    sessionMac: (key, text) => createHmac('sha256', key).update(text).digest('base64url'),
    readToken: () => Promise.resolve({ state: 'ok' as const, token }),
    issueToken: () => Promise.resolve(token),
    ids: 0,
    pagesFail: false,
    randomId: () => `id-${++fake.ids}-0123456789abcdef`,
    hmac: (key, text) => createHmac('sha256', key).update(text).digest('hex'),
    pages: () =>
      fake.pagesFail ? Promise.reject(new Error('no pages')) : Promise.resolve(FAKE_PAGES),
    token: () => (fake.tokenFails ? Promise.reject(new Error('no token')) : Promise.resolve(token)),
    safeEqual: (a, b) => a === b,
    listen(options) {
      fake.listened.push(options)
      return Promise.resolve(
        fake.result ?? {
          ok: true,
          server: {
            port: options.port,
            close: () => {
              fake.closed++
              return Promise.resolve()
            },
          },
        },
      )
    },
  }
  return fake
}

/** A client that reaches nothing; a test that needs an answer replaces `post`. */
export function fakeWindowClient(): WindowClient & { posted: { port: number; path: string }[] } {
  const client = {
    posted: [] as { port: number; path: string }[],
    post(options: { port: number; path: string }) {
      client.posted.push({ port: options.port, path: options.path })
      return Promise.resolve({ ok: false as const })
    },
  }
  return client
}

/** A browser port that starts nothing: it records what it was asked to start and knows only the files a test lists. */
export function fakeBrowser(installed: readonly string[] = []): BrowserPort & {
  launched: { file: string; args: readonly string[] }[]
  launchWorks: boolean
} {
  const browser = {
    launched: [] as { file: string; args: readonly string[] }[],
    launchWorks: true,
    executable: (path: string) => Promise.resolve(installed.includes(path)),
    launch(file: string, args: readonly string[]) {
      browser.launched.push({ file, args })
      return Promise.resolve(browser.launchWorks)
    },
  }
  return browser
}

/** A link port that starts nothing: it records the addresses and settings it was given. */
export function fakeLinks(): LinkPort & {
  opened: { url: string; setting: OpenLinksWith }[]
  outcome: LinkOutcome
} {
  const links = {
    opened: [] as { url: string; setting: OpenLinksWith }[],
    outcome: { ok: true, via: 'your default browser' } as LinkOutcome,
    open(url: string, setting: OpenLinksWith) {
      links.opened.push({ url, setting })
      return Promise.resolve(links.outcome)
    },
  }
  return links
}

/** Applet files that must never be touched: a test that is not about the menu bar hands these over. */
export const noAppletFiles: AppletFiles = {
  addResources: () => Promise.reject(new Error('no applet files may be written in this test')),
  removeBundle: () => Promise.reject(new Error('no applet files may be removed in this test')),
  swapIn: () => Promise.reject(new Error('no applet files may be moved in this test')),
  clearBuild: () => Promise.reject(new Error('no applet files may be removed in this test')),
  lock: () => Promise.reject(new Error('no applet files may be locked in this test')),
}

export type AppletFileFailures = Partial<
  Record<
    'addResources' | 'removeBundle' | 'swapIn' | 'swapLosesOld' | 'clearBuild' | 'lockHeld',
    true
  >
>

/**
 * Applet files in memory: the bundle becomes a folder holding the marker and a few tiles, a swap moves the built
 * bundle into place, and removing one clears everything under it. `log` receives the name of each call, so a test can
 * order them against the tools that were started; `fail` makes the named methods reject (`swapLosesOld`: a swap
 * that could not put the old app back, `lockHeld`: another install holds the lock).
 */
export function memoryAppletFiles(
  files: MemoryFiles,
  options: { log?: string[]; fail?: AppletFileFailures } = {},
): AppletFiles & {
  added: string[]
  removed: string[]
  swapped: number
  cleared: number
  locks: number
  /** True while the lock is held. */
  locked: boolean
} {
  const fail = options.fail ?? {}
  const note = (name: string): void => {
    options.log?.push(name)
  }
  const dropUnder = (prefix: string): void => {
    for (const name of [...files.dirs.keys()]) {
      if (name === prefix || name.startsWith(`${prefix}/`)) files.dirs.delete(name)
    }
    for (const name of [...files.files.keys()]) {
      if (name.startsWith(`${prefix}/`)) files.files.delete(name)
    }
  }
  const fake = {
    added: [] as string[],
    removed: [] as string[],
    swapped: 0,
    cleared: 0,
    locks: 0,
    locked: false,
    addResources(bundle: string) {
      note('addResources')
      if (fail.addResources) return Promise.reject(new Error('no pictures'))
      fake.added.push(bundle)
      files.dirs.set(bundle, 0o755)
      const resources = `${bundle}/Contents/Resources`
      files.files.set(`${resources}/written-by-prowlet`, { text: 'x', mode: 0o644 })
      files.files.set(`${resources}/tiles/idle-36.png`, { text: 'png', mode: 0o644 })
      return Promise.resolve()
    },
    removeBundle(bundle: string, _stateFolder: string) {
      note('removeBundle')
      if (fail.removeBundle) return Promise.reject(new Error('cannot remove'))
      fake.removed.push(bundle)
      dropUnder(bundle)
      return Promise.resolve()
    },
    swapIn(stateFolder: string) {
      note('swapIn')
      if (fail.swapLosesOld)
        return Promise.reject(new OldAppKept(`${stateFolder}/menubar/previous/PRowlet.app`))
      if (fail.swapIn) return Promise.reject(new Error('cannot swap'))
      const build = `${stateFolder}/menubar/build`
      const staged = `${build}/PRowlet.app`
      const bundle = `${stateFolder}/menubar/PRowlet.app`
      dropUnder(bundle)
      files.dirs.set(bundle, files.dirs.get(staged) ?? 0o755)
      for (const [name, file] of [...files.files]) {
        if (name.startsWith(`${staged}/`)) {
          files.files.set(`${bundle}${name.slice(staged.length)}`, file)
        }
      }
      dropUnder(build)
      fake.swapped++
      return Promise.resolve()
    },
    clearBuild(stateFolder: string) {
      note('clearBuild')
      if (fail.clearBuild) return Promise.reject(new Error('cannot clear'))
      dropUnder(`${stateFolder}/menubar/build`)
      fake.cleared++
      return Promise.resolve()
    },
    lock(_stateFolder: string) {
      if (fail.lockHeld || fake.locked) return Promise.resolve(null)
      fake.locked = true
      fake.locks++
      return Promise.resolve(() => {
        fake.locked = false
        return Promise.resolve()
      })
    },
  }
  return fake
}

/** A history port for tests that are not about `prowlet reset`: nothing may be read or moved. */
export const noHistory: HistoryPort = {
  present: () => Promise.reject(new Error('no history may be read in this test')),
  readOld: () => Promise.reject(new Error('no history may be read in this test')),
  moveAside: () => Promise.reject(new Error('no history may be moved in this test')),
  carryOver: () => Promise.reject(new Error('no history may be copied in this test')),
}

/** A notes port for tests that are not about the notes: nothing may be read or written. */
export const noProfile: ProfilePort = {
  read: () => Promise.reject(new Error('no notes may be read in this test')),
  write: () => Promise.reject(new Error('no notes may be written in this test')),
  append: () => Promise.reject(new Error('no notes may be written in this test')),
  list: () => Promise.reject(new Error('no notes may be read in this test')),
}

/** A notes port with no notes: every read finds nothing, and no note may be written. */
export const emptyProfile: ProfilePort = {
  read: () => Promise.resolve(undefined),
  write: () => Promise.reject(new Error('no notes may be written in this test')),
  append: () => Promise.reject(new Error('no notes may be written in this test')),
  list: () => Promise.resolve([]),
}

export function fakePorts(overrides: Partial<Ports> = {}): Ports {
  return {
    clock: fixedClock(),
    sleeper: { sleep: () => Promise.resolve() },
    rng: scriptedRng(0.5),
    deadlines: idleDeadlines,
    notifier: () => ({
      send: () => Promise.reject(new Error('no notification may be sent in this test')),
    }),
    fingerprint: sha256,
    processes: {
      run: () => Promise.reject(new Error('no program may be started in this test')),
    },
    screen: noScreen,
    signals: { subscribe: () => () => undefined },
    window: fakeWindow(),
    windowClient: fakeWindowClient(),
    browser: fakeBrowser(),
    links: fakeLinks(),
    appletFiles: noAppletFiles,
    app: {
      paths: {
        folder: '/home/test/.prowlet',
        config: '/home/test/.prowlet/config.toml',
        state: '/home/test/.prowlet/state.db',
        lock: '/home/test/.prowlet/prowlet.lock',
        clones: '/home/test/.prowlet/clones',
        log: '/home/test/.prowlet/prowlet.log',
      },
      readConfig: () => Promise.reject(new Error('no config may be read in this test')),
      boundLog: () => Promise.resolve('missing' as const),
      systemTimeZone: () => 'UTC',
      openStore: () => Promise.reject(new Error('no state may be opened in this test')),
      openStateReadOnly: () => Promise.reject(new Error('no state may be opened in this test')),
      lock: {
        acquire: () => Promise.reject(new Error('no lock may be taken in this test')),
        inspect: () => Promise.reject(new Error('no lock may be read in this test')),
      },
      history: noHistory,
      profile: noProfile,
      tokens: () => {
        throw new Error('no GitHub login in this test')
      },
      pinAccount: () => undefined,
      forgetToken: () => undefined,
      github: () => {
        throw new Error('no GitHub in this test')
      },
      approvalWriter: () => {
        throw new Error('no review writer in this test')
      },
      requestWriter: () => {
        throw new Error('no review writer in this test')
      },
      submitWriter: () => {
        throw new Error('no review writer in this test')
      },
      sessions: () => ({ detect: () => Promise.resolve('closed' as const) }),
      cloneStoreBytes: () => Promise.resolve(0),
      workspaceLeftovers: () => Promise.resolve({ count: 0, bytes: 0 }),
      reclaimKilledPasses: () => Promise.resolve(NOTHING_RECLAIMED),
      passNotes: () => Promise.resolve(0),
      reviewer: () => () => Promise.reject(new Error('no review may run in this test')),
      clearCheck: () => () => Promise.reject(new Error('no check may run in this test')),
      askIo: () => Promise.reject(new Error('no question may be answered in this test')),
    },
    setup: fakeSetup(),
    ...overrides,
  }
}

/** What a workspace fake answers for `fileFacts` unless a test says otherwise: a plain text file. */
export const plainFile = async (): Promise<FileFacts> => ({
  regular: true,
  executable: false,
  hasNul: false,
})
