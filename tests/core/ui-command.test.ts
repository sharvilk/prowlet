// `prowlet tui` end to end over a fake terminal and a real in-memory state database: what it draws, what each key
// does through the same commands the command line has, that the terminal is put back on every way out, and that
// the token is never read.

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { main } from '../../src/core/cli.js'
import { DISMISS_LOG_DETAIL } from '../../src/core/command-dismiss.js'
import { markerFor } from '../../src/core/marker.js'
import {
  ACTIVITY_ROWS,
  NO_TERMINAL_LINE,
  REFRESH_MS,
  colorMode,
  uiCommand,
} from '../../src/core/command-ui.js'
import { PULL_NOTIFICATION_ROWS } from '../../src/core/views.js'
import type { NewNotification } from '../../src/core/notifications.js'
import type { Ports, Ran, Screen, StopSignal } from '../../src/core/ports.js'
import { ENTER_SCREEN, ERASE_LINE_END, HOME, LEAVE_SCREEN } from '../../src/core/tui-sequences.js'
import type {
  KeptFinding,
  NewJob,
  NewReviewRecord,
  WatchStore,
} from '../../src/core/watch-ports.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { FakeGithub, json } from '../fake-github.js'
import { fakeLinks, fakePorts, fakeSetup, fixedClock } from '../fakes.js'
import { fakeWriter } from '../fakeWriter.js'
import type { FakeWriter } from '../fakeWriter.js'
import { pullJson } from '../fixtures/github.js'
import { PALETTE_ESCAPE, escapesOf, hasControl, stripEscapes } from '../tuiFixtures.js'

const T0 = Date.parse('2026-11-25T21:00:00Z')
const HOUR = 60 * 60_000
const FAKE_TOKEN = 'ghp_0123456789abcdefghijklmnopqrstuvwxyzAB'
const PIN = '[github]\naccount = "octo-owner"\n'
const WATCH_ALL = `${PIN}[watch]\nallow = "all"\n[schedule]\nwait_for_interactive = false\n`
const ESC = '\u001b'

let store: WatchStore
let tokenReads: number
beforeEach(async () => {
  store = await openWatchStore(':memory:')
  tokenReads = 0
})
afterEach(() => store.close())

const row = (over: Partial<NewNotification> = {}): NewNotification => ({
  kind: 'needs_you',
  jobId: null,
  repo: 'acme/api',
  number: 412,
  headSha: 'a'.repeat(40),
  title: 'Add retry to the uploader',
  summary: 'The pull request comes from a fork, so it needs your own review.',
  counts: null,
  reviewId: null,
  condition: null,
  episode: null,
  dry: false,
  createdAt: T0 - 2 * HOUR,
  ...over,
})
const seed = (over: Partial<NewNotification> = {}): number => {
  const id = store.raiseNotification(row(over))
  assert.notEqual(id, null)
  store.markSent(id as number, T0 - 2 * HOUR)
  return id as number
}
const job = (n: number, over: Partial<NewJob> = {}): NewJob => ({
  repo: 'acme/api',
  number: n,
  headSha: 'a'.repeat(40),
  baseSha: 'c'.repeat(40),
  baseRef: 'main',
  title: 'Add retry to the uploader',
  author: 'sam',
  via: 'user',
  state: 'backlog',
  source: 'notification',
  ...over,
})

type FakeScreen = Screen & {
  writes: string[]
  opens: number
  closes: number
  rawOn: boolean
  size: () => { columns: number; rows: number }
  resize(columns: number, rows: number): void
  press(chunk: string): void
  frame(): string[]
  failOpen: boolean
}

function fakeScreen(interactive = true): FakeScreen {
  let handlers: { onInput(chunk: string): void; onResize(): void } | null = null
  let dims = { columns: 80, rows: 18 }
  const screen: FakeScreen = {
    interactive,
    writes: [],
    opens: 0,
    closes: 0,
    rawOn: false,
    failOpen: false,
    size: () => dims,
    write: (text) => void screen.writes.push(text),
    open(h) {
      if (screen.failOpen) throw new Error('raw mode refused')
      handlers = h
      screen.opens++
      screen.rawOn = true
      return () => {
        if (!screen.rawOn) return
        screen.rawOn = false
        screen.closes++
        handlers = null
      }
    },
    resize(columns, rows) {
      dims = { columns, rows }
      handlers?.onResize()
    },
    press(chunk) {
      assert.ok(handlers, 'the screen is open')
      handlers.onInput(chunk)
    },
    frame() {
      const last = [...screen.writes].reverse().find((w) => w.startsWith(HOME))
      assert.ok(last, 'a frame was drawn')
      return last
        .slice(HOME.length)
        .split('\r\n')
        .map((l) => stripEscapes(l.replaceAll(ERASE_LINE_END, '')).trimEnd())
    },
  }
  return screen
}

function manualSleeper(): {
  sleep(ms: number, signal: AbortSignal): Promise<void>
  tick(): void
  asked: number[]
  failNext: boolean
} {
  let pending: (() => void)[] = []
  const sleeper = {
    asked: [] as number[],
    failNext: false,
    sleep(ms: number, signal: AbortSignal): Promise<void> {
      sleeper.asked.push(ms)
      if (sleeper.failNext) return Promise.reject(new Error('the timer broke'))
      return new Promise((resolve) => {
        if (signal.aborted) return resolve()
        pending.push(resolve)
        signal.addEventListener('abort', () => resolve(), { once: true })
      })
    },
    tick() {
      const now = pending
      pending = []
      for (const resolve of now) resolve()
    },
  }
  return sleeper
}

type Rig = {
  screen: FakeScreen
  sleeper: ReturnType<typeof manualSleeper>
  out: string[]
  err: string[]
  copied: { file: string; args: readonly string[]; stdin: string | undefined }[]
  signals: ((s: StopSignal) => void)[]
  links: ReturnType<typeof fakeLinks>
  done: Promise<number>
  stop(): Promise<number>
}

const waitFor = async (condition: () => boolean, what: string | (() => string)): Promise<void> => {
  for (let i = 0; i < 400; i++) {
    if (condition()) return
    await new Promise((resolve) => setImmediate(resolve))
  }
  assert.fail(`timed out waiting for ${typeof what === 'string' ? what : what()}`)
}
const frameHas = (rig: Rig, text: string): boolean => {
  const last = [...rig.screen.writes].reverse().find((w) => w.startsWith(HOME))
  return last !== undefined && rig.screen.frame().join(' ').replace(/\s+/g, ' ').includes(text)
}
const shows = (rig: Rig, text: string): Promise<void> =>
  waitFor(
    () => frameHas(rig, text),
    () =>
      `the screen to show ${text}; it shows:\n${rig.screen.writes.some((w) => w.startsWith(HOME)) ? rig.screen.frame().join('\n') : '(nothing)'}`,
  )

async function start(
  options: {
    args?: string[]
    env?: Record<string, string>
    platform?: string
    copy?: (file: string, stdin: string | undefined) => Promise<Ran>
    config?: { kind: 'unreadable' } | { kind: 'text'; text: string }
    inspect?: () => Promise<{ held: true; pid: number }>
    github?: FakeGithub
    writer?: FakeWriter
  } = {},
): Promise<Rig> {
  const base = fakePorts({ clock: fixedClock(T0) })
  const screen = fakeScreen()
  const sleeper = manualSleeper()
  const out: string[] = []
  const err: string[] = []
  const copied: Rig['copied'] = []
  const signals: Rig['signals'] = []
  const links = fakeLinks()
  const ports: Ports = {
    ...base,
    screen,
    sleeper,
    links,
    signals: {
      subscribe(handler) {
        signals.push(handler)
        return () => void signals.splice(signals.indexOf(handler), 1)
      },
    },
    processes: {
      run: (file, args, runOptions) => {
        copied.push({ file, args, stdin: runOptions.stdin })
        return (options.copy ?? (() => Promise.resolve(ran(0))))(file, runOptions.stdin)
      },
    },
    setup: fakeSetup({
      platform: options.platform ?? 'darwin',
      env: options.env ?? { PATH: '/usr/bin' },
    }),
    app: {
      ...base.app,
      readConfig: () =>
        Promise.resolve(options.config ?? { kind: 'text' as const, text: WATCH_ALL }),
      openStore: () => Promise.resolve({ ...store, close: () => undefined }),
      ...(options.github === undefined ? {} : { github: () => options.github as FakeGithub }),
      ...(options.writer === undefined
        ? {}
        : { submitWriter: () => (options.writer as FakeWriter).writer }),
      lock: {
        ...base.app.lock,
        inspect: options.inspect ?? (() => Promise.resolve({ held: true as const, pid: 4123 })),
      },
      tokens: () => ({
        get: () => {
          tokenReads++
          return Promise.resolve(FAKE_TOKEN)
        },
        invalidate: () => undefined,
      }),
    },
  }
  const done = Promise.resolve(
    uiCommand({
      args: options.args ?? [],
      io: { out: (t) => out.push(t), err: (t) => err.push(t) },
      ports,
    }),
  )
  const rig: Rig = {
    screen,
    sleeper,
    out,
    err,
    copied,
    signals,
    links,
    done,
    stop: async () => {
      if (screen.rawOn) screen.press('q')
      return done
    },
  }
  return rig
}

const ran = (code: number): Ran => ({
  exit: { code, signal: null },
  stdout: '',
  stderr: '',
  timedOut: false,
  aborted: false,
  killed: false,
  truncated: false,
})

const opened = (rig: Rig): Promise<void> => waitFor(() => rig.screen.rawOn, 'the screen to open')

describe('prowlet tui without a terminal', () => {
  it('prints one fixed line, points to prowlet inbox and exits 2, touching nothing', async () => {
    const out: string[] = []
    const err: string[] = []
    const ports = fakePorts() // its screen is not a terminal and it refuses to open the state or the config
    const code = await main(['tui'], { out: (t) => out.push(t), err: (t) => err.push(t) }, ports, {
      version: '0',
    })
    assert.equal(code, 2)
    assert.equal(out.join(''), '')
    assert.equal(err.join(''), NO_TERMINAL_LINE)
    assert.match(NO_TERMINAL_LINE, /needs a terminal/)
    assert.match(NO_TERMINAL_LINE, /`prowlet inbox`/)
  })

  it('writes nothing to the screen and opens no raw mode', async () => {
    const screen = fakeScreen(false)
    const code = await uiCommand({
      args: [],
      io: { out: () => undefined, err: () => undefined },
      ports: fakePorts({ screen }),
    })
    assert.equal(code, 2)
    assert.deepEqual(screen.writes, [])
    assert.equal(screen.opens, 0)
  })
})

describe('prowlet tui arguments and start-up', () => {
  it('refuses an unknown argument with the usage line', async () => {
    const err: string[] = []
    const code = await uiCommand({
      args: ['--wide'],
      io: { out: () => undefined, err: (t) => err.push(t) },
      ports: fakePorts({ screen: fakeScreen() }),
    })
    assert.equal(code, 2)
    assert.equal(err.join(''), 'prowlet: usage: prowlet tui [--plain]\n')
  })

  it('stops on a bad configuration before it takes over the terminal', async () => {
    const rig = await start({ config: { kind: 'unreadable' } })
    assert.equal(await rig.done, 1)
    assert.match(rig.err.join(''), /config\.toml could not be read/)
    assert.deepEqual(rig.screen.writes, [])
    assert.equal(rig.screen.opens, 0)
  })
})

describe('prowlet tui drawing and leaving', () => {
  it('takes the alternate screen, draws the inbox, and gives the terminal back on q', async () => {
    seed()
    seed({ kind: 'approved', number: 9, title: 'Bump it', summary: null, repo: 'acme/auth' })
    const rig = await start()
    await opened(rig)
    assert.equal(rig.screen.writes[0], ENTER_SCREEN)
    assert.equal(rig.screen.rawOn, true)
    const frame = rig.screen.frame()
    assert.equal(frame.length, 18)
    assert.ok(
      frame.some((l) => l.includes('acme/api#412') && l.includes('Add retry to the uploader')),
    )
    assert.ok(frame.some((l) => l.includes('running')))
    rig.screen.press('q')
    assert.equal(await rig.done, 0)
    assert.equal(rig.screen.rawOn, false)
    assert.equal(rig.screen.closes, 1)
    assert.equal(rig.screen.writes.at(-1), LEAVE_SCREEN)
    assert.equal(rig.signals.length, 0, 'the signal handlers are removed')
  })

  it('draws the whole frame in one write per change', async () => {
    seed()
    const rig = await start()
    await opened(rig)
    const before = rig.screen.writes.length
    rig.screen.press('j')
    await waitFor(() => rig.screen.writes.length > before, 'a redraw')
    assert.equal(rig.screen.writes.length, before + 1)
    assert.ok(rig.screen.writes.at(-1)?.startsWith(HOME))
    await rig.stop()
  })

  it('moves, opens the detail, goes back and shows help from the keyboard', async () => {
    seed()
    seed({ number: 9, repo: 'acme/web', title: 'Second one' })
    const rig = await start()
    await opened(rig)
    rig.screen.press('\u001b[B')
    rig.screen.press('\r')
    await shows(rig, 'PRowlet pull request')
    assert.ok(rig.screen.frame().some((l) => l.includes('https://github.com/acme/')))
    rig.screen.press('\u007f')
    await shows(rig, 'PRowlet inbox')
    rig.screen.press('?')
    await shows(rig, 'go back')
    rig.screen.press('\u001b')
    await shows(rig, 'PRowlet inbox')
    rig.screen.press('a')
    await shows(rig, 'PRowlet activity')
    await rig.stop()
  })

  it('shows the detail of a pull request from its own records, however much newer there is about the others', async () => {
    seed()
    store.addEvent(
      {
        kind: 'dismissed',
        repo: 'acme/api',
        number: 412,
        headSha: null,
        detail: 'ancient marker of this pull request',
      },
      T0 - 5 * HOUR,
    )
    for (let n = 1; n <= PULL_NOTIFICATION_ROWS + 1; n++) {
      store.raiseNotification(
        row({ kind: 'no_findings', repo: 'acme/web', number: 1000 + n, createdAt: T0 - HOUR }),
      )
    }
    for (let n = 1; n <= ACTIVITY_ROWS + 1; n++) {
      store.addEvent(
        { kind: 'pass', repo: 'acme/web', number: 1000 + n, headSha: null, detail: `row ${n}` },
        T0 - HOUR,
      )
    }
    const rig = await start()
    await opened(rig)
    rig.screen.press('\r')
    await shows(rig, 'PRowlet pull request')
    await shows(rig, 'ancient marker of this pull request')
    await rig.stop()
  })

  it('says older entries are not shown on the activity screen only when more than the cap exist', async () => {
    seed()
    const add = (n: number): void =>
      store.addEvent(
        { kind: 'pass', repo: null, number: null, headSha: null, detail: `row ${n}` },
        T0 - HOUR + n,
      )
    for (let n = 1; n <= ACTIVITY_ROWS; n++) add(n)
    const exact = await start()
    await opened(exact)
    exact.screen.resize(80, ACTIVITY_ROWS + 20)
    exact.screen.press('a')
    await shows(exact, 'PRowlet activity')
    await shows(exact, 'row 1 ')
    assert.ok(!frameHas(exact, 'older entries are not shown'), 'exactly the cap is everything')
    await exact.stop()
    add(0)
    const cut = await start()
    await opened(cut)
    cut.screen.resize(80, ACTIVITY_ROWS + 20)
    cut.screen.press('a')
    await shows(cut, 'older entries are not shown')
    await cut.stop()
  })

  it('leaves on Ctrl-C with 130, the terminal restored', async () => {
    seed()
    const rig = await start()
    await opened(rig)
    rig.screen.press('\u0003')
    assert.equal(await rig.done, 130)
    assert.equal(rig.screen.rawOn, false)
    assert.equal(rig.screen.writes.at(-1), LEAVE_SCREEN)
  })

  it('leaves on a question too: Ctrl-C while it waits for y or n', async () => {
    seed()
    const rig = await start()
    await opened(rig)
    rig.screen.press('d')
    await shows(rig, '(y/n)')
    rig.screen.press('\u0003')
    assert.equal(await rig.done, 130)
    assert.equal(rig.screen.writes.at(-1), LEAVE_SCREEN)
  })

  for (const [signal, code] of [
    ['SIGINT', 130],
    ['SIGTERM', 143],
    ['SIGHUP', 129],
  ] as const) {
    it(`leaves on ${signal} with ${code}, the terminal restored`, async () => {
      seed()
      const rig = await start()
      await opened(rig)
      assert.equal(rig.signals.length, 1)
      rig.signals[0]?.(signal)
      assert.equal(await rig.done, code)
      assert.equal(rig.screen.rawOn, false)
      assert.equal(rig.screen.writes.at(-1), LEAVE_SCREEN)
      assert.equal(rig.signals.length, 0)
    })
  }

  it('restores the terminal and exits 1 when something throws', async () => {
    seed()
    const rig = await start()
    await opened(rig)
    rig.sleeper.failNext = true
    rig.sleeper.tick()
    assert.equal(await rig.done, 1)
    assert.equal(rig.screen.rawOn, false)
    assert.equal(rig.screen.writes.at(-1), LEAVE_SCREEN)
    assert.equal(rig.err.join(''), 'prowlet: the terminal UI stopped unexpectedly (unknown)\n')
  })

  it('restores the terminal when raw mode cannot be turned on', async () => {
    seed()
    const rig = await start()
    // the session is already running with the first screen open; a second run proves the open-failure path
    await opened(rig)
    await rig.stop()
    const failing = fakeScreen()
    failing.failOpen = true
    const err: string[] = []
    const base = fakePorts({ clock: fixedClock(T0) })
    const code = await uiCommand({
      args: [],
      io: { out: () => undefined, err: (t) => err.push(t) },
      ports: {
        ...base,
        screen: failing,
        sleeper: manualSleeper(),
        app: {
          ...base.app,
          readConfig: () => Promise.resolve({ kind: 'text' as const, text: WATCH_ALL }),
          openStore: () => Promise.resolve({ ...store, close: () => undefined }),
          lock: { ...base.app.lock, inspect: () => Promise.resolve({ held: false as const }) },
        },
      },
    })
    assert.equal(code, 1)
    assert.equal(failing.writes[0], ENTER_SCREEN)
    assert.equal(failing.writes.at(-1), LEAVE_SCREEN)
  })

  it('redraws at the new size on a resize', async () => {
    seed()
    const rig = await start()
    await opened(rig)
    assert.equal(rig.screen.frame()[1]?.length, 80)
    rig.screen.resize(120, 14)
    await waitFor(() => rig.screen.frame().length === 14, 'a redraw at the new size')
    assert.equal(rig.screen.frame()[1]?.length, 120)
    await rig.stop()
  })
})

describe('prowlet tui after the screen is given back', () => {
  /** A rig whose reads after the first stay pending until `release()`. */
  async function held(): Promise<{ rig: Rig; hold(): void; release(): void }> {
    let gate: Promise<void> | null = null
    let open: () => void = () => undefined
    const rig = await start({
      inspect: async () => {
        if (gate !== null) await gate
        return { held: true as const, pid: 4123 }
      },
    })
    return {
      rig,
      hold: () => {
        gate = new Promise((resolve) => (open = resolve))
      },
      release: () => open(),
    }
  }
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 30; i++) await new Promise((resolve) => setImmediate(resolve))
  }

  it('draws nothing after Ctrl-C when a refresh was still pending', async () => {
    seed()
    const { rig, hold, release } = await held()
    await opened(rig)
    hold()
    rig.screen.press('r')
    await settle()
    rig.screen.press('\u0003')
    assert.equal(await rig.done, 130)
    const count = rig.screen.writes.length
    release()
    await settle()
    assert.equal(rig.screen.writes.length, count)
    assert.equal(rig.screen.writes.at(-1), LEAVE_SCREEN)
  })

  it('draws nothing after a signal when a refresh was still pending', async () => {
    seed()
    const { rig, hold, release } = await held()
    await opened(rig)
    hold()
    rig.sleeper.tick()
    await settle()
    rig.signals[0]?.('SIGTERM')
    assert.equal(await rig.done, 143)
    const count = rig.screen.writes.length
    release()
    await settle()
    assert.equal(rig.screen.writes.length, count)
    assert.equal(rig.screen.writes.at(-1), LEAVE_SCREEN)
  })
})

describe('prowlet tui and a pasted or typed-ahead answer', () => {
  it('ignores y in the same chunk as d, keeps the question open and says what to press', async () => {
    seed()
    const rig = await start()
    await opened(rig)
    rig.screen.press('dy')
    await shows(rig, 'press y or n')
    assert.ok(frameHas(rig, '(y/n)'))
    assert.equal(
      rig.screen.writes.some((w) => w.includes('dismissed')),
      false,
    )
    rig.screen.press('n')
    await shows(rig, 'cancelled')
    await rig.stop()
  })

  it('takes y when it arrives alone in a later chunk', async () => {
    seed()
    const rig = await start()
    await opened(rig)
    rig.screen.press('d')
    await shows(rig, '(y/n)')
    rig.screen.press('y')
    await shows(rig, 'dismissed')
    await rig.stop()
  })

  it('ignores y in the same chunk as R', async () => {
    seed()
    const rig = await start()
    await opened(rig)
    rig.screen.press('Ry')
    await shows(rig, 'press y or n')
    assert.ok(frameHas(rig, 'Review again'))
    assert.equal(store.listJobs().length, 0)
    rig.screen.press('n')
    await shows(rig, 'cancelled')
    await rig.stop()
  })
})

describe('prowlet tui refreshing', () => {
  it("keeps an action's own answer when the refresh after it fails", async () => {
    seed()
    const rig = await start()
    await opened(rig)
    rig.screen.press('p')
    await shows(rig, 'paused')
    const real = store.listInboxCandidates
    store.listInboxCandidates = () => {
      throw Object.assign(new Error('disk'), { code: 'EIO' })
    }
    rig.screen.press('p')
    await shows(rig, 'failed unexpectedly (EIO)')
    assert.ok(frameHas(rig, 'resumed'), rig.screen.frame().join('\n'))
    store.listInboxCandidates = real
    await rig.stop()
  })

  it('reads the store again on the timer, with no key pressed, and on r', async () => {
    seed()
    const rig = await start()
    await opened(rig)
    assert.deepEqual(rig.sleeper.asked, [REFRESH_MS])
    assert.ok(REFRESH_MS >= 5_000 && REFRESH_MS <= 10_000)
    assert.ok(!frameHas(rig, 'acme/web#7'))
    seed({ repo: 'acme/web', number: 7, title: 'Appeared later' })
    rig.sleeper.tick()
    await shows(rig, 'acme/web#7')
    seed({ repo: 'acme/web', number: 8, title: 'Appeared by r' })
    rig.screen.press('r')
    await shows(rig, 'acme/web#8')
    await rig.stop()
  })

  it('keeps the selection on the same item when new ones arrive above it', async () => {
    seed()
    const rig = await start()
    await opened(rig)
    seed({ repo: 'acme/web', number: 7, title: 'Newer', createdAt: T0 - HOUR })
    store.markSent(store.listRecent(5).find((n) => n.number === 7)?.id ?? 0, T0 - HOUR)
    rig.sleeper.tick()
    await shows(rig, 'acme/web#7')
    assert.ok(rig.screen.frame().some((l) => l.startsWith('   > acme/api#412')))
    await rig.stop()
  })

  it('t shows the dashboard from the real records, and t again goes back', async () => {
    seed()
    seed({ kind: 'approved', repo: 'acme/web', number: 7, summary: null, createdAt: T0 - HOUR })
    store.markSent(store.listRecent(5).find((n) => n.number === 7)?.id ?? 0, T0 - HOUR)
    const rig = await start()
    await opened(rig)
    rig.screen.resize(100, 30)
    rig.screen.press('t')
    await shows(rig, 'outcomes today')
    assert.ok(rig.screen.frame().some((l) => /approved\s+1\b/.test(l)))
    assert.ok(rig.screen.frame().some((l) => l.includes('no daily cap')))
    rig.screen.press('t')
    await shows(rig, 'needs you')
    await rig.stop()
  })

  it('shows a refresh that fails as a notice and keeps going', async () => {
    seed()
    const rig = await start()
    await opened(rig)
    const real = store.listInboxCandidates
    store.listInboxCandidates = () => {
      throw Object.assign(new Error('disk'), { code: 'EIO' })
    }
    rig.sleeper.tick()
    await shows(rig, 'failed unexpectedly (EIO)')
    store.listInboxCandidates = real
    rig.screen.press('r')
    await waitFor(() => !frameHas(rig, 'failed unexpectedly'), 'the notice to clear')
    await rig.stop()
  })
})

describe('prowlet tui keys that act, through the same commands', () => {
  const needsYou = async (): Promise<number[]> => {
    const out: string[] = []
    const base = fakePorts({ clock: fixedClock(T0) })
    await main(
      ['inbox', '--json'],
      { out: (t) => out.push(t), err: () => undefined },
      {
        ...base,
        app: {
          ...base.app,
          readConfig: () => Promise.resolve({ kind: 'text' as const, text: PIN }),
          openStore: () => Promise.resolve({ ...store, close: () => undefined }),
          lock: {
            ...base.app.lock,
            inspect: () => Promise.resolve({ held: true as const, pid: 1 }),
          },
        },
      },
      { version: '0' },
    )
    return (JSON.parse(out.join('')) as { needsYou: { id: number }[] }).needsYou.map((i) => i.id)
  }

  it('d asks, n changes nothing', async () => {
    const id = seed()
    const rig = await start()
    await opened(rig)
    rig.screen.press('d')
    await shows(rig, 'Dismiss acme/api#412 from your inbox on this Mac only? (y/n)')
    rig.screen.press('n')
    await shows(rig, 'cancelled')
    assert.deepEqual(await needsYou(), [id])
    assert.deepEqual(
      store.listEvents(10).filter((e) => e.kind === 'dismissed'),
      [],
    )
    await rig.stop()
  })

  it('d then y dismisses the pull request exactly as `prowlet dismiss` does', async () => {
    const other = seed({ repo: 'acme/web', number: 3, title: 'Another' })
    const first = seed()
    const second = seed({ kind: 'draft_ready', summary: null, headSha: 'd'.repeat(40) })
    const rig = await start()
    await opened(rig)
    rig.screen.press('d')
    await shows(rig, '(y/n)')
    rig.screen.press('y')
    await shows(rig, 'dismissed acme/api#412 from your inbox on this Mac only')
    assert.deepEqual(await needsYou(), [other])
    const log = store.listEvents(10).filter((e) => e.kind === 'dismissed')
    assert.equal(log.length, 2)
    assert.ok(
      log.every(
        (e) => e.detail === DISMISS_LOG_DETAIL && e.repo === 'acme/api' && e.number === 412,
      ),
    )
    assert.ok(
      [first, second].every(
        (id) => !store.listRecent(10).some((n) => n.id === id && n.lastTouchedAt === null),
      ),
    )
    assert.ok(!frameHas(rig, 'acme/api#412  '), 'the item left the list')
    await rig.stop()
  })

  it('d then y from the detail screen keeps the answer of the command after the refresh', async () => {
    seed()
    const rig = await start()
    await opened(rig)
    rig.screen.press('\r')
    await shows(rig, 'waiting')
    rig.screen.press('d')
    await shows(rig, '(y/n)')
    let reads = 0
    const real = store.listInboxCandidates.bind(store)
    store.listInboxCandidates = ((...args: Parameters<typeof real>) => {
      reads++
      return real(...args)
    }) as typeof real
    rig.screen.press('y')
    await shows(rig, 'dismissed acme/api#412 from your inbox on this Mac only')
    const before = reads
    rig.sleeper.tick()
    await waitFor(() => reads > before, 'a refresh after the answer')
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.ok(
      frameHas(rig, 'dismissed acme/api#412 from your inbox on this Mac only'),
      rig.screen.frame().join('\n'),
    )
    assert.ok(!frameHas(rig, 'no longer on the list'), 'the answer was not replaced')
    store.listInboxCandidates = real
    await rig.stop()
  })

  it('d on a recent item says it cannot be dismissed, and asks nothing', async () => {
    seed({ kind: 'approved', summary: null })
    const rig = await start()
    await opened(rig)
    rig.screen.press('d')
    await shows(rig, 'only an item that needs you can be dismissed')
    await rig.stop()
  })

  it('p pauses and p again resumes, through `prowlet pause` and `prowlet resume`', async () => {
    seed()
    const rig = await start()
    await opened(rig)
    rig.screen.press('p')
    await shows(rig, 'paused: no review starts until `prowlet resume`')
    assert.equal(store.getState().paused, true)
    await shows(rig, 'paused by you')
    rig.screen.press('p')
    await shows(rig, 'resumed: reviews start again when the schedule allows')
    assert.equal(store.getState().paused, false)
    assert.deepEqual(
      store
        .listEvents(10)
        .map((e) => e.kind)
        .filter((k) => k === 'paused' || k === 'resumed')
        .sort(),
      ['paused', 'resumed'],
    )
    await rig.stop()
  })

  it('R reviews again; n queues nothing; y queues it through `prowlet review`', async () => {
    seed()
    store.saveCheck(
      {
        repo: 'acme/api',
        number: 412,
        seenUpdatedAt: null,
        verdict: 'accepted',
        reason: null,
        baseline: true,
        checkedAt: T0 - HOUR,
        fingerprint: null,
        detail: null,
      },
      job(412),
    )
    const rig = await start()
    await opened(rig)
    rig.screen.press('R')
    await shows(rig, 'Review again acme/api#412? It costs one review of the latest commit. (y/n)')
    rig.screen.press('n')
    await shows(rig, 'cancelled')
    assert.equal(store.listJobs()[0]?.state, 'backlog')
    rig.screen.press('R')
    await shows(rig, '(y/n)')
    rig.screen.press('y')
    await shows(
      rig,
      'queued acme/api#412 (head aaaaaaa): it is reviewed when the next review may start',
    )
    assert.equal(store.listJobs()[0]?.state, 'queued')
    assert.deepEqual(
      store
        .listEvents(5)
        .filter((e) => e.kind === 'requested')
        .map((e) => e.detail),
      ['you asked for a review: queued'],
    )
    await rig.stop()
  })

  it("R shows the command's own answer when there is nothing to queue", async () => {
    seed()
    const rig = await start()
    await opened(rig)
    rig.screen.press('R')
    await shows(rig, '(y/n)')
    rig.screen.press('y')
    await shows(
      rig,
      'acme/api#412 has not been seen asking for your review, so there is nothing to queue',
    )
    await rig.stop()
  })
})

describe('prowlet tui: review again at the same head', () => {
  it('R queues a reviewed head again; the screen then shows it queued, and reviewing once it is claimed', async () => {
    seed()
    store.saveCheck(
      {
        repo: 'acme/api',
        number: 412,
        seenUpdatedAt: null,
        verdict: 'accepted',
        reason: null,
        baseline: true,
        checkedAt: T0 - HOUR,
        fingerprint: null,
        detail: null,
      },
      { ...job(412), state: 'queued' },
    )
    store.finish(store.claimNext(T0)!.id, 'done', T0, 1)
    // the command asks GitHub whether a PRowlet draft is still pending: none is
    store.patchState({ login: 'octo-owner' })
    const github = new FakeGithub().on('/repos/acme/api/pulls/412/reviews', json(200, []))
    const rig = await start({ github })
    await opened(rig)
    rig.screen.press('R')
    await shows(rig, '(y/n)')
    rig.screen.press('y')
    await shows(
      rig,
      'queued acme/api#412 (head aaaaaaa) to be reviewed again: it is reviewed when the next review may start',
    )
    rig.screen.press('r')
    await shows(rig, 'Queued for review · place 1')
    store.claimNext(T0)
    rig.screen.press('r')
    await shows(rig, 'Reviewing now')
    await rig.stop()
  })
})

describe('prowlet tui: posting the draft', () => {
  const HEAD = 'a'.repeat(40)
  /** A finished review that left a draft on the commit. */
  const reviewedAt = (headSha: string, reviewId: number, at: number): void => {
    store.saveCheck(
      {
        repo: 'acme/api',
        number: 412,
        seenUpdatedAt: null,
        verdict: 'accepted',
        reason: null,
        baseline: false,
        checkedAt: at - HOUR,
        fingerprint: null,
        detail: null,
      },
      job(412, { state: 'queued', headSha }),
    )
    const claimed = store.claimNext(at - HOUR)
    assert.ok(claimed)
    store.finish(
      claimed.id,
      'done',
      at,
      1,
      false,
      row({ jobId: claimed.id, headSha, reviewId: String(reviewId), createdAt: at }),
      { kind: 'needs_you', reviewId, postedHead: headSha, repositoryId: '5001' },
    )
  }
  const drafted = (): { github: FakeGithub; writer: FakeWriter } => {
    reviewedAt(HEAD, 5150, T0 - 2 * HOUR)
    store.patchState({ login: 'octo-owner' })
    const github = new FakeGithub()
    github.on(
      '/repos/acme/api/pulls/412$',
      json(200, pullJson({ repo: 'acme/api', number: 412, head: HEAD })),
    )
    github.on(
      '/repos/acme/api/pulls/412/reviews',
      json(200, [
        {
          id: 5150,
          user: { login: 'octo-owner' },
          state: 'PENDING',
          body: `Findings.\n\n${markerFor(HEAD)}`,
        },
      ]),
    )
    return { github, writer: fakeWriter() }
  }

  it('P asks with the pull request and the commit; n posts nothing; y posts it as a Comment and the item leaves the list', async () => {
    const { github, writer } = drafted()
    const rig = await start({ github, writer })
    await opened(rig)
    rig.screen.resize(150, 30)
    rig.screen.press('P')
    await shows(
      rig,
      'Post the draft on acme/api#412 as a Comment review, from your GitHub account, with any comment you added to it (commit aaaaaaa)? (y/n)',
    )
    rig.screen.press('n')
    await shows(rig, 'cancelled')
    assert.deepEqual(github.calls, [], 'GitHub is asked nothing before a yes')
    assert.deepEqual(writer.calls, [])
    rig.screen.press('P')
    await shows(rig, '(y/n)')
    rig.screen.press('y')
    await shows(rig, 'posted the draft on acme/api#412 as a Comment review (commit aaaaaaa)')
    assert.deepEqual(writer.submitted(), [
      { repo: 'acme/api', number: 412, reviewId: 5150, commitId: HEAD },
    ])
    assert.equal(store.listOutcomes('acme/api', 412)[0]?.kind, 'posted')
    assert.equal(store.listInboxCandidates(10).length, 0)
    await rig.stop()
  })

  it('posts nothing when a new review left another draft while the question was open', async () => {
    const { github, writer } = drafted()
    const rig = await start({ github, writer })
    await opened(rig)
    rig.screen.resize(150, 30)
    rig.screen.press('P')
    await shows(rig, '(commit aaaaaaa)? (y/n)')
    reviewedAt('b'.repeat(40), 5151, T0 - HOUR)
    rig.screen.press('y')
    await shows(rig, 'PRowlet has left another draft since you were asked; look at it first')
    assert.deepEqual(github.calls, [])
    assert.deepEqual(writer.calls, [])
    await rig.stop()
  })

  it('a long paste, which arrives in several pieces, posts nothing', async () => {
    const { github, writer } = drafted()
    const rig = await start({ github, writer })
    await opened(rig)
    const text = 'Please check why the retry loop never ends, and say why you think so. '.repeat(30)
    for (let at = 0; at < text.length; at += 1022) {
      rig.screen.press(text.slice(at, at + 1022))
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    assert.ok(text.slice(1022).includes('y'), 'a later piece holds a y')
    assert.deepEqual(github.calls, [])
    assert.deepEqual(writer.calls, [])
    rig.screen.press('n')
    await shows(rig, 'cancelled')
    await rig.stop()
  })

  it('takes no answer while the window is too small to show the question', async () => {
    const { github, writer } = drafted()
    const rig = await start({ github, writer })
    await opened(rig)
    rig.screen.resize(19, 30)
    rig.screen.press('P')
    await shows(rig, 'the window is')
    rig.screen.press('y')
    await new Promise((resolve) => setTimeout(resolve, 5))
    assert.deepEqual(writer.calls, [])
    rig.screen.resize(150, 30)
    await shows(rig, '(commit aaaaaaa)? (y/n)')
    rig.screen.press('n')
    await rig.stop()
  })

  it('left while the draft is being posted, it says in the terminal how the post ended', async () => {
    const { github, writer } = drafted()
    let answer!: () => void
    const held = new Promise<void>((resolve) => (answer = resolve))
    const real = writer.writer.submitPendingReview
    writer.writer.submitPendingReview = async (input) => {
      const result = await real(input)
      await held
      return result
    }
    const rig = await start({ github, writer })
    await opened(rig)
    rig.screen.press('P')
    await shows(rig, '(y/n)')
    rig.screen.press('y')
    await waitFor(() => writer.submitted().length === 1, 'the post to start')
    rig.screen.press('\u0003')
    await waitFor(() => rig.out.length === 1, 'the line that it waits')
    assert.equal(rig.screen.rawOn, false, 'the terminal is given back first')
    answer()
    assert.equal(await rig.done, 130)
    assert.deepEqual(rig.out, [
      'prowlet: the draft was being posted; waiting for the answer (Ctrl-C again leaves without it)\n',
      'prowlet: posted the draft on acme/api#412 as a Comment review (commit aaaaaaa)\n',
    ])
    assert.equal(store.listOutcomes('acme/api', 412)[0]?.kind, 'posted')
  })

  it('a y typed ahead with the P posts nothing', async () => {
    const { github, writer } = drafted()
    const rig = await start({ github, writer })
    await opened(rig)
    rig.screen.press('Py')
    await shows(rig, 'press y or n')
    rig.screen.press('n')
    await shows(rig, 'cancelled')
    assert.deepEqual(writer.calls, [])
    await rig.stop()
  })

  it('shows the refusal in one line when the pull request moved, and writes nothing', async () => {
    const { github, writer } = drafted()
    github.on(
      '/repos/acme/api/pulls/412$',
      json(200, pullJson({ repo: 'acme/api', number: 412, head: 'f'.repeat(40) })),
    )
    const rig = await start({ github, writer })
    await opened(rig)
    rig.screen.resize(150, 30)
    rig.screen.press('P')
    await shows(rig, '(y/n)')
    rig.screen.press('y')
    await shows(rig, 'the pull request has a newer commit than the draft; review it again instead')
    assert.deepEqual(writer.calls, [])
    await rig.stop()
  })
})

describe('prowlet tui: dismissing a finding', () => {
  const finding = (over: Partial<KeptFinding>): KeptFinding => ({
    id: 'x',
    severity: 'major',
    category: 'correctness',
    file: 'src/a.ts',
    line: 11,
    endLine: null,
    text: 'The loop skips the last row\nThe final page is never shown.',
    kept: true,
    lens: 'correctness',
    verdict: 'confirmed',
    ...over,
  })
  const record: NewReviewRecord = {
    jobId: 1,
    repo: 'acme/api',
    number: 412,
    headSha: 'a'.repeat(40),
    baseSha: 'b'.repeat(40),
    gate: 'REVISE',
    reasons: ['surviving_finding'],
    findingsText: '',
    findings: [finding({ id: 'f1' })],
    draftText: null,
    coverage: { readInFull: [], diffOnly: [], deleted: [], binary: [] },
    lenses: [],
    postedKind: 'draft',
    reviewId: null,
    model: null,
    costUsd: null,
    costPartial: false,
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    createdAt: T0 - HOUR,
  }
  const seedPull = (): void => {
    seed()
    store.saveCheck(
      {
        repo: 'acme/api',
        number: 412,
        seenUpdatedAt: null,
        verdict: 'accepted',
        reason: null,
        baseline: true,
        checkedAt: T0 - HOUR,
        fingerprint: null,
        detail: null,
      },
      job(412),
    )
    store.saveReviewRecord(record)
  }

  it('lists the holding findings on the detail screen, then x, the reason, Enter and y dismiss one through `prowlet dismiss-finding`', async () => {
    seedPull()
    const rig = await start()
    await opened(rig)
    rig.screen.resize(100, 40)
    rig.screen.press('\r')
    await shows(rig, 'F1 major src/a.ts The loop skips the last row')
    rig.screen.press('x')
    await shows(rig, 'Why is F1 of acme/api#412 not a problem?')
    rig.screen.press('by design')
    await shows(rig, 'by design')
    rig.screen.press('\r')
    await shows(rig, 'Dismiss F1 (The loop skips the last row) of acme/api#412 because "by design"')
    assert.deepEqual(store.listDismissals('acme/api', 412), [], 'nothing is written before y')
    rig.screen.press('y')
    await shows(rig, 'dismissed F1 (The loop skips the last row) of acme/api#412 on this Mac only')
    const [dismissal] = store.listDismissals('acme/api', 412)
    assert.equal(dismissal?.reason, 'by design')
    assert.equal(dismissal?.revokedAt, null)
    assert.equal(store.listEvents(10).filter((e) => e.kind === 'finding_dismissed').length, 1)
    assert.equal(store.listJobs()[0]?.promoted, true, 'the review was asked for')
    await shows(rig, 'dismissed by you')
    assert.equal(tokenReads, 0)
    await rig.stop()
  })

  it('names the findings with the same title in the question, and a y dismisses them together', async () => {
    seedPull()
    store.saveReviewRecord({
      ...record,
      jobId: 99,
      createdAt: T0 - HOUR + 1000,
      findings: [
        finding({ id: 'a' }),
        finding({ id: 'b', text: 'The loop skips the last row\nA second, separate problem.' }),
      ],
    })
    const rig = await start()
    await opened(rig)
    rig.screen.resize(120, 40)
    rig.screen.press('\r')
    await shows(rig, 'F2 major')
    rig.screen.press(']')
    rig.screen.press('x')
    rig.screen.press('twins')
    rig.screen.press('\r')
    await shows(
      rig,
      'Dismiss F2 (The loop skips the last row) and F1 (the same title) of acme/api#412',
    )
    rig.screen.press('y')
    await shows(rig, '(it also covers F1, which has the same title in the same file)')
    assert.equal(store.listDismissals('acme/api', 412).length, 1)
    await rig.stop()
  })

  it('a group of twelve of the same problem: the notice after a dismissal still says so', async () => {
    seedPull()
    const title = 'A long title about the same slip, '.repeat(5).slice(0, 150)
    store.saveReviewRecord({
      ...record,
      jobId: 99,
      createdAt: T0 - HOUR + 1000,
      findings: Array.from({ length: 12 }, (_, i) =>
        finding({
          id: `g${i + 1}`,
          file: `src/p${i + 1}.ts`,
          text: `${title} ${i + 1}\nThe slip is repeated.`,
          lens: 'security',
          category: 'security',
          ...(i === 0 ? {} : { sameAs: 'g1' }),
        }),
      ),
    })
    const rig = await start()
    await opened(rig)
    rig.screen.resize(200, 40)
    rig.screen.press('\r')
    await shows(rig, 'F1 major src/p1.ts')
    rig.screen.press('x')
    rig.screen.press('by design')
    rig.screen.press('\r')
    await shows(rig, '(y/n)')
    rig.screen.press('y')
    await shows(rig, '11 more findings are the same problem and still hold the approval: F2 (')
    await rig.stop()
  })

  it('a reason pasted with its newline and a y in one read opens the question and does not run it', async () => {
    seedPull()
    const rig = await start()
    await opened(rig)
    rig.screen.resize(100, 40)
    rig.screen.press('\r')
    await shows(rig, 'F1 major')
    rig.screen.press('x')
    rig.screen.press('by design\ry')
    await shows(rig, 'press y or n')
    assert.ok(frameHas(rig, '(y/n)'), 'the question is open')
    assert.deepEqual(store.listDismissals('acme/api', 412), [], 'nothing was run')
    rig.screen.press('y')
    await shows(rig, 'dismissed F1')
    assert.equal(store.listDismissals('acme/api', 412).length, 1)
    await rig.stop()
  })

  it('Ctrl-C while the reason is being typed leaves with 130', async () => {
    seedPull()
    const rig = await start()
    await opened(rig)
    rig.screen.resize(100, 40)
    rig.screen.press('\r')
    await shows(rig, 'F1 major')
    rig.screen.press('x')
    rig.screen.press('par')
    rig.screen.press('\u0003')
    assert.equal(await rig.done, 130)
  })

  it('n after the reason writes nothing, and u then y undoes a dismissal', async () => {
    seedPull()
    const rig = await start()
    await opened(rig)
    rig.screen.resize(100, 40)
    rig.screen.press('\r')
    await shows(rig, 'F1 major')
    rig.screen.press('x')
    rig.screen.press('because')
    rig.screen.press('\r')
    await shows(rig, '(y/n)')
    rig.screen.press('n')
    await shows(rig, 'cancelled')
    assert.deepEqual(store.listDismissals('acme/api', 412), [])
    rig.screen.press('x')
    rig.screen.press('because')
    rig.screen.press('\r')
    await shows(rig, '(y/n)')
    rig.screen.press('y')
    await shows(rig, 'dismissed F1')
    rig.screen.press('u')
    await shows(rig, 'Undo the dismissal of F1 (The loop skips the last row) of acme/api#412')
    rig.screen.press('y')
    await shows(rig, 'undid the dismissal of F1')
    assert.equal(store.listDismissals('acme/api', 412)[0]?.revokedAt, T0)
    await rig.stop()
  })
})

describe('prowlet tui links', () => {
  it('c copies the link with pbcopy on macOS', async () => {
    seed()
    const rig = await start()
    await opened(rig)
    rig.screen.resize(100, 40)
    rig.screen.press('c')
    await shows(rig, 'link copied: https://github.com/acme/api/pull/412')
    assert.deepEqual(
      rig.copied.map((c) => [c.file, c.args, c.stdin]),
      [['/usr/bin/pbcopy', [], 'https://github.com/acme/api/pull/412']],
    )
    await rig.stop()
  })

  it('c shows the link when pbcopy fails, throws, or is not there', async () => {
    seed()
    for (const copy of [
      () => Promise.resolve(ran(1)),
      () => Promise.reject(new Error('spawn failed')),
    ]) {
      const rig = await start({ copy })
      await opened(rig)
      rig.screen.resize(100, 40)
      rig.screen.press('c')
      await shows(rig, 'could not copy; the link is https://github.com/acme/api/pull/412')
      await rig.stop()
    }
    const other = await start({ platform: 'linux' })
    await opened(other)
    other.screen.press('c')
    await shows(other, 'could not copy; the link is https://github.com/acme/api/pull/412')
    assert.deepEqual(other.copied, [])
    await other.stop()
  })

  it('o opens the checked link with the setting in config.toml', async () => {
    seed()
    const text = `open_links_with = "chrome-incognito"\n${WATCH_ALL}`
    const rig = await start({ config: { kind: 'text', text } })
    await opened(rig)
    rig.screen.resize(100, 40)
    rig.screen.press('o')
    await shows(rig, 'opened in your default browser: https://github.com/acme/api/pull/412')
    assert.deepEqual(rig.links.opened, [
      { url: 'https://github.com/acme/api/pull/412', setting: { kind: 'chrome-incognito' } },
    ])
    await rig.stop()
  })

  it('o opens with the default browser when the setting is not set', async () => {
    seed()
    const rig = await start()
    await opened(rig)
    rig.screen.resize(100, 40)
    rig.screen.press('o')
    await shows(rig, 'opened in your default browser')
    assert.deepEqual(
      rig.links.opened.map((o) => o.setting),
      [{ kind: 'default' }],
    )
    await rig.stop()
  })

  it('o says what went wrong, with the link, and says when Chrome was not found', async () => {
    seed()
    const rig = await start()
    await opened(rig)
    rig.screen.resize(100, 40)
    rig.links.outcome = { ok: false, sentence: 'the program that opens links could not be started' }
    rig.screen.press('o')
    await shows(
      rig,
      'the program that opens links could not be started; the link is https://github.com/acme/api/pull/412',
    )
    rig.links.outcome = {
      ok: true,
      via: 'your default browser',
      note: 'Google Chrome is not installed',
    }
    rig.screen.press('o')
    await shows(rig, 'Google Chrome is not installed: https://github.com/acme/api/pull/412')
    assert.equal(frameHas(rig, 'opened in your default browser'), false)
    await rig.stop()
  })
})

describe('prowlet tui and outside text', () => {
  const hostile = `${ESC}[2J${ESC}]0;pwned\u0007Fix‮ it\r\n${ESC}[31mGo\u009b31m`

  it('lets no control sequence of a title through, in colour or plain', async () => {
    seed({ title: hostile, summary: `see ${hostile}` })
    store.addEvent(
      { kind: 'dismissed', repo: 'acme/api', number: 412, headSha: null, detail: hostile },
      T0,
    )
    for (const env of [
      { PATH: '/usr/bin', COLORTERM: 'truecolor' },
      { PATH: '/usr/bin', NO_COLOR: '1' },
    ]) {
      const rig = await start({ env })
      await opened(rig)
      rig.screen.resize(100, 40)
      rig.screen.press('\r')
      await shows(rig, 'PRowlet pull request')
      rig.screen.press('\u001b')
      rig.screen.press('a')
      await shows(rig, 'PRowlet activity')
      await rig.stop()
      const drawn = rig.screen.writes
        .join('')
        .replaceAll(ENTER_SCREEN, '')
        .replaceAll(LEAVE_SCREEN, '')
        .replaceAll(HOME, '')
        .replaceAll(ERASE_LINE_END, '')
      for (const e of escapesOf(drawn))
        assert.match(e, PALETTE_ESCAPE, 'only palette escapes remain')
      assert.ok(!hasControl(stripEscapes(drawn)), 'no control character left')
      assert.ok(drawn.includes('Fix it'))
    }
  })
})

describe('prowlet tui and the token', () => {
  it('never reads it, through start-up, refreshes and every action', async () => {
    seed()
    store.saveCheck(
      {
        repo: 'acme/api',
        number: 412,
        seenUpdatedAt: null,
        verdict: 'accepted',
        reason: null,
        baseline: true,
        checkedAt: T0,
        fingerprint: null,
        detail: null,
      },
      job(412),
    )
    const rig = await start()
    await opened(rig)
    rig.screen.resize(100, 40)
    for (const key of ['r', 'p', 'p', 'c', 'o', '\r']) {
      rig.screen.press(key)
      await new Promise((resolve) => setImmediate(resolve))
    }
    rig.screen.press('\u001b')
    rig.screen.press('R')
    await shows(rig, '(y/n)')
    rig.screen.press('y')
    await shows(rig, 'queued acme/api#412')
    rig.screen.press('d')
    await shows(rig, '(y/n)')
    rig.screen.press('y')
    await shows(rig, 'dismissed')
    rig.sleeper.tick()
    await rig.stop()
    assert.equal(tokenReads, 0)
    assert.ok(!rig.screen.writes.join('').includes(FAKE_TOKEN))
  })
})

describe('colour choice', () => {
  it('is plain for --plain, NO_COLOR and TERM=dumb, 256 by default, and true colour when the terminal says so', () => {
    assert.equal(colorMode({}, true), 'none')
    assert.equal(colorMode({ NO_COLOR: '1' }, false), 'none')
    assert.equal(colorMode({ TERM: 'dumb' }, false), 'none')
    assert.equal(colorMode({ NO_COLOR: '' }, false), '256')
    assert.equal(colorMode({}, false), '256')
    assert.equal(colorMode({ COLORTERM: 'truecolor' }, false), 'truecolor')
    assert.equal(colorMode({ COLORTERM: '24bit' }, false), 'truecolor')
  })

  it('draws no colour with --plain and with NO_COLOR', async () => {
    seed()
    for (const rig of [
      await start({ args: ['--plain'] }),
      await start({ env: { NO_COLOR: '1' } }),
    ]) {
      await opened(rig)
      rig.screen.resize(100, 40)
      assert.ok(!rig.screen.writes.slice(1).join('').includes(`${ESC}[0;`))
      await rig.stop()
    }
    const colored = await start({ env: { COLORTERM: 'truecolor' } })
    await opened(colored)
    assert.ok(colored.screen.writes.join('').includes(`${ESC}[0;48;2;11;14;20;`))
    await colored.stop()
  })
})

describe('prowlet tui scrolling past the end', () => {
  const screens: [string, string[], string][] = [
    ['detail', ['\r'], 'PRowlet pull request'],
    ['help', ['?'], 'PRowlet help'],
    ['activity', ['a'], 'PRowlet activity'],
  ]
  for (const [name, open, title] of screens) {
    it(`one k moves the ${name} view after holding j past the end`, async () => {
      seed()
      for (let i = 0; i < 12; i++) {
        store.addEvent(
          { kind: 'dismissed', repo: 'acme/api', number: 412, headSha: null, detail: `event ${i}` },
          T0 - i * 1000,
        )
      }
      const rig = await start()
      await opened(rig)
      rig.screen.resize(100, 40)
      rig.screen.resize(80, 9)
      for (const key of open) rig.screen.press(key)
      await shows(rig, title)
      for (let i = 0; i < 80; i++) rig.screen.press(i % 4 === 0 ? '\u001b[6~' : 'j')
      await new Promise((resolve) => setTimeout(resolve, 20))
      const atEnd = rig.screen.frame().join('\n')
      rig.screen.press('k')
      await waitFor(
        () => rig.screen.frame().join('\n') !== atEnd,
        'the view to move up after one k',
      )
      await rig.stop()
    })
  }
})

describe('prowlet tui and an answer typed before the question was drawn', () => {
  it('ignores a y that arrived while the question was still waiting to be drawn', async () => {
    seed()
    let release!: (r: Ran) => void
    const rig = await start({ copy: () => new Promise<Ran>((resolve) => (release = resolve)) })
    await opened(rig)
    rig.screen.resize(100, 40)
    rig.screen.press('c')
    await waitFor(() => rig.copied.length === 1, 'the copy to start')
    rig.screen.press('d')
    rig.screen.press('y')
    release(ran(0))
    await shows(rig, 'press y or n')
    assert.ok(frameHas(rig, '(y/n)'))
    assert.equal(store.listJobs().length, 0)
    assert.equal(
      rig.screen.writes.some((w) => w.includes('dismissed')),
      false,
    )
    rig.screen.press('y')
    await shows(rig, 'dismissed')
    await rig.stop()
  })
})
