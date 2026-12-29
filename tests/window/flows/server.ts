// The real local API on a real loopback port, over an in-memory state database seeded with synthetic items, with the
// page served from `src/window` and the window's own actions (the very command handlers the service runs) given a fake
// GitHub and a fake review writer. No request ever leaves the machine.
//
//   Chrome ──HTTP──► nodeWindow listener ──► createLocalApi ──► store (seeded)
//                                                  │
//                                   actions ─► windowActions(ports with FakeGithub + fake writer)

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { windowActions } from '../../../src/core/command-window.js'
import { resolveConfig } from '../../../src/core/config.js'
import { SESSION_LABEL, createLocalApi } from '../../../src/core/localApi.js'
import type {
  LocalApiHandle,
  LocalApiRequest,
  LocalApiResponse,
} from '../../../src/core/localApi.js'
import { markerFor } from '../../../src/core/marker.js'
import type { Ports, ProfilePort } from '../../../src/core/ports.js'
import type { WatchStore } from '../../../src/core/watch-ports.js'
import { readOnlyNotes } from '../../../src/core/memoryStore.js'
import { nodeFiles } from '../../../src/ports/files.js'
import { nodeProfile } from '../../../src/ports/profile.js'
import { openWatchStore } from '../../../src/ports/watch-store.js'
import { nodeWindow } from '../../../src/ports/window.js'
import { FakeGithub, json } from '../../fake-github.js'
import { fakePorts } from '../../fakes.js'
import { fakeWriter } from '../../fakeWriter.js'
import type { FakeWriter } from '../../fakeWriter.js'
import { pullJson } from '../../fixtures/github.js'
import { startAsks } from './asks.js'
import { seedNotes } from './notes.js'
import { ME, NUMBERS, OWN_PULLS, draftIdOf, harnessZone, headOf, seed } from './seed.js'

/** The page's own folder: the same files the build copies into the package. */
// PROWLET_WINDOW_FOLDER serves another copy of the window's files (to compare two versions of the page).
const PAGE_FOLDER =
  process.env['PROWLET_WINDOW_FOLDER'] ??
  fileURLToPath(new URL('../../../../src/window/', import.meta.url))

export type Server = {
  url: string
  port: number
  store: WatchStore
  writer: FakeWriter
  github: FakeGithub
  /** The owner's notes folder, written the way the terminal's commands write it. */
  profile: ProfilePort
  token: string
  /** `[limits] asks_per_day` as the next question finds it; null takes the limit away. */
  askLimit(perDay: number | null): void
  /** `reviews_at_once` as the running service has it; 1 takes it back. */
  atOnce(places: number): void
  /** Makes the API answer every `/api/*` read with this status until `null`. */
  failWith(status: number | null): void
  /** Makes the service's lock read as free: the service stopped, and the page is still answered by a server that says so. */
  stopService(stopped: boolean): void
  /** A session cookie as this service would have signed it `age` ms ago. */
  agedSession(age: number): string
  /** Makes every pulse name a version it never named before, as an upgraded service would. */
  upgrade(): void
  /** Stops listening and starts again on the same port (the connection was lost, then came back). */
  stopListening(): Promise<void>
  startListening(): Promise<void>
  /** Replaces the token file, which ends every session within a second. */
  signOut(): Promise<void>
  /** What GitHub says the head of a pull request is, from now on. */
  moveHead(n: number, sha: string): void
  /** Mints a one-time code the way `prowlet open --print` does. */
  mintCode(): Promise<string>
  close(): Promise<void>
}

export type ServerOptions = {
  /** Leaves the state database with nothing in it, as on the first day. */
  empty?: boolean
  /** Another day than the flows': what to seed, the pending drafts the fake GitHub knows, and the review budget. */
  day?: {
    seed(store: WatchStore, profile: ProfilePort, now: number): Promise<void>
    drafts: { repo: string; number: number }[]
    budgetUsd: number
  }
}

/** Starts the server over a fresh state folder; the folder is removed if the start fails part way. */
export async function startServer(options: ServerOptions = {}): Promise<Server> {
  const folder = await mkdtemp(join(tmpdir(), 'prowlet-flows-state-'))
  try {
    return await startIn(folder, options)
  } catch (error) {
    await rm(folder, { recursive: true, force: true })
    throw error
  }
}

async function startIn(folder: string, options: ServerOptions): Promise<Server> {
  const { empty = false, day } = options
  const window = nodeWindow({ folder, files: nodeFiles, pageFolder: PAGE_FOLDER })
  const token = await window.token()
  const pages = await window.pages()
  const store = await openWatchStore(':memory:')
  const now = Date.now()
  const profile = nodeProfile(folder, nodeFiles)
  if (day !== undefined) await day.seed(store, profile, now)
  else if (!empty) {
    await seed(store, now)
    await seedNotes(profile, store, now)
  }

  const configText =
    `[github]\naccount = "${ME}"\n[watch]\nallow = "all"\n` +
    `[schedule]\nmax_reviews_per_day = 40\nreview_budget_usd = ${day?.budgetUsd ?? 3}\n`
  // what a flow adds to config.toml, read by the actions each time
  let limits = ''
  const resolved = resolveConfig(configText, harnessZone(now))
  if (!resolved.ok) throw new Error('the harness config did not resolve')

  // GitHub as it answers while every seeded draft is still pending at its head.
  const github = new FakeGithub()
  const pending =
    day?.drafts ??
    [...NUMBERS.drafts, ...Object.values(OWN_PULLS)].flatMap((number) => [
      { repo: 'acme/api', number },
      { repo: 'acme/web', number },
    ])
  const heads = new Map<number, string>(pending.map(({ number }) => [number, headOf(number)]))
  const writer = fakeWriter()
  // Any other pull request: open, no pending review of ours.
  github.on('/repos/', json(200, []))
  for (const { repo, number: n } of pending) {
    github.on(`/repos/${repo}/pulls/${n}$`, () =>
      json(200, pullJson({ repo, number: n, head: heads.get(n) ?? headOf(n) })),
    )
    github.on(`/repos/${repo}/pulls/${n}/reviews`, () =>
      json(200, [
        {
          id: draftIdOf(n),
          user: { login: ME },
          state: 'PENDING',
          body: `Findings.\n\n${markerFor(headOf(n))}`,
        },
      ]),
    )
  }

  const base = fakePorts({ clock: { now: () => Date.now() }, rng: { next: () => Math.random() } })
  let stopped = false
  // the service's own lock, for the API's routes and for the commands its actions run
  const lock = {
    inspect: () =>
      Promise.resolve(stopped ? { held: false as const } : { held: true as const, pid: 4123 }),
    acquire: () => Promise.reject(new Error('the API never takes the lock')),
  }
  const ports: Ports = {
    ...base,
    app: {
      ...base.app,
      lock,
      readConfig: () => Promise.resolve({ kind: 'text' as const, text: configText + limits }),
      profile,
      openStore: () => Promise.resolve({ ...store, close: () => undefined }),
      github: () => github,
      submitWriter: () => writer.writer,
      tokens: () => ({ get: () => Promise.resolve('ghp_fake'), invalidate: () => undefined }),
    },
  }
  const asks = startAsks(store, github, resolved.config.schedule.timeZone)
  const actions = windowActions(
    { args: [], io: { out: () => undefined, err: () => undefined }, ports },
    () => asks.kick(),
  )

  let failing: number | null = null
  const raw: LocalApiHandle = createLocalApi({
    version: '1.0.0',
    notes: readOnlyNotes(profile),
    token,
    safeEqual: window.safeEqual,
    sessionMac: window.sessionMac,
    readToken: window.readToken,
    issueToken: window.issueToken,
    randomId: window.randomId,
    hmac: window.hmac,
    pages,
    read: () => ({ config: resolved.config, store }),
    lock,
    actions,
    clock: { now: () => Date.now() },
    refused: () => undefined,
  })
  let upgrades = 0
  const handle: LocalApiHandle = async (request: LocalApiRequest): Promise<LocalApiResponse> => {
    if (failing !== null && request.target.startsWith('/api/') && request.method === 'GET')
      return { status: failing, body: '{"error":"synthetic failure"}' }
    const response = await raw(request)
    if (upgrades === 0 || request.target !== '/api/pulse' || response.status !== 200)
      return response
    const pulse = JSON.parse(response.body as string) as Record<string, unknown>
    return { ...response, body: JSON.stringify({ ...pulse, app: `99.0.${upgrades}` }) }
  }

  let listening: { port: number; close(): Promise<void> } | null = null
  let port = 0
  const start = async (): Promise<void> => {
    const result = await window.listen({ port, handle })
    if (!result.ok) throw new Error(`could not listen: ${result.reason}`)
    listening = result.server
    port = result.server.port
  }
  await start()

  const mintCode = async (): Promise<string> => {
    const answer = await raw({
      method: 'POST',
      target: '/api/code',
      peer: '127.0.0.1',
      port,
      host: `127.0.0.1:${port}`,
      origin: undefined,
      cookie: undefined,
      secFetchSite: undefined,
      fetchMetadata: false,
      authorization: `Bearer ${await currentToken()}`,
      body: () => Promise.resolve(null),
    })
    return (JSON.parse(answer.body) as { code: string }).code
  }
  let tokenNow = token
  const currentToken = (): Promise<string> => Promise.resolve(tokenNow)

  return {
    url: `http://127.0.0.1:${port}`,
    get port() {
      return port
    },
    store,
    writer,
    github,
    profile,
    token,
    atOnce: (places) => {
      resolved.config.schedule.reviewsAtOnce = places
    },
    askLimit: (perDay) => {
      limits = perDay === null ? '' : `[limits]\nasks_per_day = ${perDay}\n`
    },
    failWith: (status) => {
      failing = status
    },
    stopService: (value) => {
      stopped = value
    },
    upgrade: () => {
      upgrades++
    },
    stopListening: async () => {
      await listening?.close()
      listening = null
    },
    startListening: start,
    agedSession: (age) => {
      const issued = `${Date.now() - age}`
      return `v1.${issued}.${window.sessionMac(tokenNow, `${SESSION_LABEL}${issued}`)}`
    },
    signOut: async () => {
      tokenNow = await window.issueToken()
      await new Promise((done) => setTimeout(done, 1300))
    },
    moveHead: (n, head) => {
      heads.set(n, head)
    },
    mintCode,
    close: async () => {
      try {
        await listening?.close()
        await asks.stop()
        store.close()
      } finally {
        await rm(folder, { recursive: true, force: true })
      }
    },
  }
}
