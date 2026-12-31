// The rig for the crash and sleep tests: `prowlet start` over a real SQLite file in a scratch folder, a
// stateful scripted GitHub (a review written is a review listed), a recording notifier and a clock that only
// moves when told to. A "kill" models a hard kill of the process (a crash), not a power loss: the process is
// abandoned at that point with no `finally`, no store close and no lock release, and from then on every sleep,
// request, write and store call of that boot hangs or throws, so nothing of it runs after the kill point.
// `boot` then opens a second process on the same file. The store runs WAL with `synchronous = NORMAL`, under
// which SQLite may roll back a committed transaction after a power loss; that is not modelled here.

import { NOTHING_RECLAIMED } from '../src/core/passRecovery.js'
import type { PanelOptions } from '../src/core/panel.js'
import type { ReclaimReport } from '../src/core/passRecovery.js'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'

import { main } from '../src/core/cli.js'
import type { NotifySettings } from '../src/core/config.js'
import type { AppPorts, Ports, StopSignal } from '../src/core/ports.js'
import type { NotifyEvent } from '../src/core/notifyEvent.js'
import type { PanelReviewResult } from '../src/core/panel.js'
import type { GetOptions, GithubHttp, HttpResponse, WatchStore } from '../src/core/watch-ports.js'
import type { CreatePendingReview, ReviewWriter } from '../src/core/review-writer-types.js'
import { openWatchStore } from '../src/ports/watch-store.js'
import { sha256 } from '../src/ports/fingerprint.js'
import {
  fakeBrowser,
  fakeLinks,
  fakeSetup,
  fakeWindow,
  fakeWindowClient,
  fixedClock,
  idleDeadlines,
  noScreen,
  scriptedRng,
  noAppletFiles,
  noHistory,
  emptyProfile,
} from './fakes.js'
import { FakeGithub, json } from './fake-github.js'
import { finding } from './findingFixtures.js'
import { atHead, panelReview } from './panelFixtures.js'
import {
  OWNER,
  TEAM_CORE,
  pullJson,
  searchJson,
  sha,
  teamsJson,
  viewerJson,
} from './fixtures/github.js'

export const newFolder = (): string => mkdtempSync(join(realpathSync(tmpdir()), 'prowlet-rig-'))

export const T0 = Date.parse('2026-11-25T21:00:00Z')
export const MIN = 60_000
export const DAY = '2026-11-25'
export const HEAD1 = sha(0xa1)
export const HEAD2 = sha(0xee)
export const BASE = `[github]\naccount = "${OWNER}"\n[watch]\nallow = "all"\n[schedule]\nwait_for_interactive = false\n`
export const DRAFT = `${BASE}[repos."acme/api"]\npublish = "draft"\n`
export const POST = `${BASE}[repos."acme/api"]\npublish = "post"\n`
export const APPROVE = `${BASE}[repos."acme/api"]\napprove = true\npublish = "post"\naccept_stale_approval = true\n`
export const REQUESTS = `${BASE}[repos."acme/api"]\npublish = "post"\nrequest_changes = true\n`

export type CrashPoint =
  | 'after-claim'
  | 'review'
  | 'before-publish'
  | 'after-draft'
  | 'after-comment'
  | 'before-approval-write'
  | 'after-approval'
  | 'before-request-write'
  | 'after-request'
  | 'after-dismiss'
  | 'send'

export type Review = {
  id: number
  state: 'PENDING' | 'COMMENTED' | 'APPROVED' | 'CHANGES_REQUESTED' | 'DISMISSED'
  user: { login: string }
  body: string
  commit_id: string
}

/** The outside world that survives a crash: GitHub, the clock, and what was sent to the owner. */
export function world(folder: string) {
  const opened: WatchStore[] = []
  const clock = fixedClock(T0)
  const gh = new FakeGithub()
  const reviews: Review[] = []
  const writes = {
    createPendingReview: 0,
    createCommentReview: 0,
    createApprovalReview: 0,
    createChangesReview: 0,
    dismissReview: 0,
  }
  const sent: NotifyEvent[] = []
  const state = {
    head: HEAD1,
    /** Set to make the pull request this login's own: nobody is asked to review it then. */
    author: undefined as string | undefined,
    nextId: 9000,
    armed: null as CrashPoint | 'next-get' | null,
    reviewerRuns: 0,
    /** While set, a review waits on it after it has started; `enteredReview` says when it got there. */
    reviewGate: null as Promise<void> | null,
    enteredReview: (): void => undefined,
    /** The pull request has a merge conflict (a review cannot be approved while it does). */
    conflict: false,
    /** How many times the small check after a usage-limit wait ran. */
    clearChecks: 0,
    crashed: null as Promise<void> | null,
    /** How many kill points have fired; a boot started before the n-th one is dead from then on. */
    kills: 0,
  }
  let signalCrash = (): void => undefined
  const hang = (): Promise<never> => new Promise<never>(() => undefined)
  const arm = (point: CrashPoint): Promise<void> => {
    state.armed = point
    state.crashed = new Promise<void>((resolve) => void (signalCrash = resolve))
    return state.crashed
  }
  /** True once, at the armed point: the caller then never returns. */
  const hit = (point: CrashPoint): boolean => {
    if (state.armed !== point) return false
    state.armed = null
    state.kills++
    signalCrash()
    return true
  }
  const ownerSpoke = (): boolean =>
    reviews.some(
      (r) => r.state === 'COMMENTED' || r.state === 'APPROVED' || r.state === 'CHANGES_REQUESTED',
    )

  gh.on('/user', json(200, viewerJson()))
  gh.on('/user/teams', json(200, teamsJson([TEAM_CORE])))
  gh.on(
    '/notifications?all=true&per_page=1',
    json(200, [], { etag: 'W/"v1"', 'x-poll-interval': '60' }),
  )
  gh.on('/notifications?all=true&since=', json(200, []))
  gh.on('/search/issues', json(200, searchJson([])))
  gh.on('/repos/acme/api$', json(200, { default_branch: 'main' }))
  // nothing happened on the pull request: nobody was taken off the requested reviewers
  gh.on('/repos/acme/api/issues/1/timeline', json(200, []))
  gh.on('/repos/acme/api/pulls/1', (p) => {
    if (p.includes('/commits')) return json(200, [{ commit: { message: 'a change' } }])
    const single = /\/reviews\/(\d+)/.exec(p)
    if (single !== null) {
      const found = reviews.find((r) => r.id === Number(single[1]))
      return found === undefined ? json(404, { message: 'Not Found' }) : json(200, found)
    }
    if (p.includes('/reviews')) {
      return json(
        200,
        reviews.map((r) => ({
          ...r,
          submitted_at: r.state === 'PENDING' ? null : new Date(T0).toISOString(),
        })),
      )
    }
    return json(200, {
      ...(pullJson({
        number: 1,
        head: state.head,
        users: ownerSpoke() || state.author !== undefined ? [] : [OWNER],
        ...(state.author === undefined ? {} : { author: state.author }),
      }) as object),
      mergeable: !state.conflict,
      mergeable_state: state.conflict ? 'dirty' : 'clean',
    })
  })
  gh.on('/repos/acme/api/rules/branches/main', json(200, []))
  gh.on('/repos/acme/api/branches/main/protection', json(404, { message: 'Branch not protected' }))
  gh.on('/repos/acme/api/commits/', (p) =>
    p.includes('/check-runs')
      ? json(200, { total_count: 0, check_runs: [] })
      : json(200, { state: 'pending', statuses: [], total_count: 0 }),
  )
  gh.on('/repos/acme/api/compare/', json(200, { behind_by: 0, ahead_by: 1, status: 'ahead' }))

  const http: GithubHttp = {
    get(path: string, options?: GetOptions): Promise<HttpResponse> {
      if (state.armed === 'next-get') {
        state.armed = 'after-claim'
        hit('after-claim')
        return hang()
      }
      if (path.includes('/pulls/1/commits') && hit('before-publish')) return hang()
      return gh.get(path, options)
    },
  }

  const add = (input: CreatePendingReview, kind: Review['state']): number => {
    const id = state.nextId++
    reviews.push({
      id,
      state: kind,
      user: { login: OWNER },
      body: input.body,
      commit_id: input.commitId,
    })
    return id
  }
  const writer: ReviewWriter = {
    async createPendingReview(input) {
      writes.createPendingReview++
      if (reviews.some((r) => r.state === 'PENDING')) {
        return {
          ok: false,
          kind: 'pending_review_exists',
          message: 'a pending review exists',
          status: 422,
        }
      }
      const id = add(input, 'PENDING')
      if (hit('after-draft')) return hang()
      return { ok: true, reviewId: id }
    },
    async createCommentReview(input) {
      writes.createCommentReview++
      const id = add(input, 'COMMENTED')
      if (hit('after-comment')) return hang()
      return { ok: true, reviewId: id }
    },
    async createApprovalReview(input) {
      if (hit('before-approval-write')) return hang()
      writes.createApprovalReview++
      const id = add(input, 'APPROVED')
      if (hit('after-approval')) return hang()
      return { ok: true, reviewId: id }
    },
    async createChangesReview(input) {
      if (hit('before-request-write')) return hang()
      writes.createChangesReview++
      const id = add(input, 'CHANGES_REQUESTED')
      if (hit('after-request')) return hang()
      return { ok: true, reviewId: id }
    },
    async dismissReview(input) {
      writes.dismissReview++
      const review = reviews.find((r) => r.id === input.reviewId)
      if (review !== undefined) review.state = 'DISMISSED'
      if (hit('after-dismiss')) return hang()
      return { ok: true, reviewId: input.reviewId, state: review?.state ?? 'DISMISSED' }
    },
    deletePendingReview: () => Promise.resolve({ ok: true }),
    submitPendingReview: () => Promise.reject(new Error('the crash rig never posts a draft')),
  }
  const count = (state2: Review['state']): number =>
    reviews.filter((r) => r.state === state2).length
  return {
    folder,
    opened,
    clock,
    gh,
    http,
    reviews,
    writes,
    sent,
    state,
    writer,
    arm,
    hit,
    hang,
    count,
  }
}

export type World = ReturnType<typeof world>

export type Boot = {
  store: WatchStore
  /** Every sleep this process asked for, in milliseconds. */
  sleeps: number[]
  /** `prowlet start`, stopped by SIGTERM on its `stopOn`-th sleep; never settles if the process is killed. */
  start(config: string, stopOn?: number, args?: string[]): Promise<{ code: number; out: string }>
  /** config.toml as the running process reads it from now on. */
  configure(config: string): void
  /** A stop request, as a service manager or Ctrl-C sends it. */
  signal(name: StopSignal): void
  /** `prowlet review acme/api#1`: the owner's ask, through the command, on the same files. */
  ask(config: string): Promise<{ code: number; out: string }>
}

/** An earlier finding the follow-up check is asked about. */
export type EarlierAsked = { key: string; title: string; path: string; severity: string }

export type BootOptions = {
  /** The review the fake reviewer hands back; it is told which earlier findings PRowlet asked it about. */
  reviewer?: (given: {
    earlier: EarlierAsked[]
    number: number
    /** What a big review keeps its finished passes with. */
    keptPasses?: PanelOptions['keptPasses']
    /** The hook a big review is given to let ordinary ones pass. */
    standAside: (() => Promise<void>) | undefined
    signal: AbortSignal | undefined
    /** Whether the reviewer was told the repository approves, so that a second reading may be worth paying for. */
    approvingRepository: boolean | undefined
    /** The turn's answer to which findings the second check is to judge. */
    wouldRequest: PanelOptions['wouldRequest']
  }) => PanelReviewResult | Promise<PanelReviewResult>
  /** How far the clock moves when the process sleeps `ms`; default exactly `ms`. A jump is any other number. */
  advance?: (call: number, ms: number) => number
  /** What the start's cleanup of a killed service's leftovers does and reports; by default it finds nothing. */
  reclaim?: () => ReclaimReport | Promise<ReclaimReport>
}

/** A process: a fresh store connection to the file on disk, fresh ports, the shared world. */
export async function boot(w: World, over: BootOptions = {}): Promise<Boot> {
  const store = await openWatchStore(join(w.folder, 'state.db'))
  w.opened.push(store)
  const bornAt = w.state.kills
  /** True once a kill point has fired since this boot started: this process is gone. */
  const dead = (): boolean => w.state.kills > bornAt
  const subscribers = new Set<(signal: StopSignal) => void>()
  const http: GithubHttp = {
    get: (path, options) => (dead() ? w.hang() : w.http.get(path, options)),
  }
  const writer = Object.fromEntries(
    Object.entries(w.writer).map(([name, fn]) => [
      name,
      (...args: unknown[]) => (dead() ? w.hang() : (fn as (...a: unknown[]) => unknown)(...args)),
    ]),
  ) as unknown as ReviewWriter
  // A dead process's store calls are synchronous, so they cannot hang: they throw, and nothing is written.
  const mortal = (target: WatchStore): WatchStore =>
    new Proxy(target, {
      get(from, name) {
        const value = Reflect.get(from, name) as unknown
        if (typeof value !== 'function') return value
        return (...args: unknown[]) => {
          if (dead() && name !== 'close') throw new Error('the process was killed')
          return (value as (...a: unknown[]) => unknown).apply(from, args)
        }
      },
    })
  const sleeps: number[] = []
  let config = BASE
  const app: AppPorts = {
    history: noHistory,
    profile: emptyProfile,
    askIo: () => Promise.reject(new Error('no question may be answered in this test')),
    clearCheck: () => () => {
      w.state.clearChecks++
      return Promise.resolve({ kind: 'answered' })
    },
    paths: {
      folder: w.folder,
      log: join(w.folder, 'prowlet.log'),
      config: join(w.folder, 'config.toml'),
      state: join(w.folder, 'state.db'),
      lock: join(w.folder, 'prowlet.lock'),
      clones: join(w.folder, 'clones'),
    },
    readConfig: () => Promise.resolve({ kind: 'text' as const, text: config }),
    boundLog: () => Promise.resolve('missing' as const),
    tightenStateFolder: () => Promise.resolve(false),
    systemTimeZone: () => 'America/Los_Angeles',
    openStore: () => {
      const live = mortal(store)
      return Promise.resolve({
        ...live,
        claimNext: (now: number, skip?: readonly number[]) => {
          const job = live.claimNext(now, skip)
          if (job !== undefined && w.state.armed === 'after-claim') w.state.armed = 'next-get'
          return job
        },
        close: () => undefined,
      })
    },
    openStateReadOnly: () => Promise.resolve({ ...mortal(store), close: () => undefined }),
    lock: {
      inspect: () => Promise.resolve({ held: false as const }),
      acquire: () => Promise.resolve({ ok: true as const, release: () => Promise.resolve() }),
    },
    tokens: () => ({ get: () => Promise.resolve('x'), invalidate: () => undefined }),
    pinAccount: () => undefined,
    forgetToken: () => undefined,
    github: () => http,
    approvalWriter: () => writer,
    requestWriter: () => writer,
    submitWriter: () => writer,
    sessions: () => ({ detect: () => Promise.resolve('closed' as const) }),
    workspaceLeftovers: () => Promise.resolve({ count: 0, bytes: 0 }),
    reclaimKilledPasses: async () => (await over.reclaim?.()) ?? NOTHING_RECLAIMED,
    passNotes: () => Promise.resolve(0),
    cloneStoreBytes: () => Promise.resolve(0),
    reviewer: () => async (job, options, signal) => {
      if (dead()) return w.hang()
      w.state.reviewerRuns++
      if (w.hit('review')) return w.hang()
      if (w.state.reviewGate !== null) {
        w.state.enteredReview()
        await w.state.reviewGate
      }
      const earlier = (options as { earlier?: readonly EarlierAsked[] }).earlier ?? []
      return atHead(
        job.headSha,
        await (over.reviewer ?? (() => panelReview({})))({
          earlier: [...earlier],
          number: job.number,
          standAside: options.standAside,
          approvingRepository: options.approvingRepository,
          wouldRequest: options.wouldRequest,
          keptPasses: options.keptPasses,
          signal,
        }),
      )
    },
  }
  let stopOn = 1
  const ports: Ports = {
    clock: w.clock,
    sleeper: {
      async sleep(ms) {
        if (dead()) return w.hang()
        sleeps.push(ms)
        w.clock.set(w.clock.now() + (over.advance?.(sleeps.length, ms) ?? ms))
        // let the background sender and any queued work finish before the stop lands
        for (let i = 0; i < 5; i++) await nextTurn()
        if (sleeps.length >= stopOn) subscribers.forEach((handler) => handler('SIGTERM'))
      },
    },
    rng: scriptedRng(0.5),
    deadlines: idleDeadlines,
    notifier: (_settings: NotifySettings) => ({
      send: async (event) => {
        if (dead()) return w.hang()
        w.sent.push(event)
        if (w.hit('send')) return w.hang()
        return [{ channel: 'webhook', status: 'sent' }]
      },
    }),
    fingerprint: sha256,
    processes: { run: () => Promise.reject(new Error('no program may be started')) },
    screen: noScreen,
    window: fakeWindow(),
    windowClient: fakeWindowClient(),
    browser: fakeBrowser(),
    links: fakeLinks(),
    appletFiles: noAppletFiles,
    signals: {
      subscribe: (handler) => {
        subscribers.add(handler)
        return () => void subscribers.delete(handler)
      },
    },
    app,
    setup: fakeSetup(),
  }
  return {
    store,
    sleeps,
    signal: (name) => subscribers.forEach((handler) => handler(name)),
    configure: (text) => void (config = text),
    async start(text, stopAt = 1, args = ['start']) {
      config = text
      stopOn = stopAt
      const out: string[] = []
      const code = await main(args, { out: (t) => out.push(t), err: (t) => out.push(t) }, ports, {
        version: '0',
      })
      return { code, out: out.join('') }
    },
    async ask(text) {
      config = text
      const out: string[] = []
      const code = await main(
        ['review', 'acme/api#1'],
        { out: (t) => out.push(t), err: (t) => out.push(t) },
        ports,
        { version: '0' },
      )
      return { code, out: out.join('') }
    },
  }
}

export const enqueue = (store: WatchStore, n = 1, head = sha(0xa0 + n)): void => {
  store.saveCheck(
    {
      repo: 'acme/api',
      number: n,
      seenUpdatedAt: null,
      verdict: 'accepted',
      reason: null,
      baseline: false,
      checkedAt: T0 - 5 * MIN,
      fingerprint: null,
      detail: null,
    },
    {
      repo: 'acme/api',
      number: n,
      headSha: head,
      baseSha: sha(0xb1),
      baseRef: 'main',
      title: 'a title',
      author: 'sam',
      via: 'user',
      state: 'queued',
      source: 'notification',
    },
  )
}

/** Starts the first process, waits until it reaches the kill point, and abandons it there. */
export async function killAt(
  w: World,
  point: CrashPoint,
  config: string,
  stopOn = 1,
  reviewer: () => ReturnType<typeof panelReview> = () => panelReview({ kept: [finding('f1')] }),
): Promise<Boot> {
  const first = await boot(w, { reviewer })
  const reached = w.arm(point)
  void first.start(config, stopOn)
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<void>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`never reached ${point}`)), 5000)
  })
  try {
    await Promise.race([reached, late])
  } finally {
    clearTimeout(timer)
  }
  return first
}
