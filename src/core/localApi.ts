// The read-only local API: what the PRowlet window and the menu-bar icon read from the running service. The
// functions here are pure; the HTTP server that carries them is ports/window.ts.
//
//   request (method, target, peer, port, Host, Origin, Cookie, body) ──► handle
//        │ 1 peer is the loopback address            else 403 (peer)
//        │ 2 Host is 127.0.0.1:<port> or localhost:<port>   else 403 (host)       DNS rebinding
//        │ 3 a POST's Origin is this page's own origin      else 403 (origin)     other sites
//        ▼
//   POST /api/session  { "token": … } ─ the install's token ─► a new session id in Set-Cookie            else 403 (token)
//   GET  /api/*        the cookie must carry a live session id ─► the view as JSON                        else 403 (cookie)
//   anything else      404 or 405
//
// The handler holds a read-only slice of the store (`ApiStore`: no method that writes), so no endpoint can change a
// setting, the approvals switch or a repository's publish or approve; the one write it makes is the cookie it hands
// back, and the session ids it keeps in memory. Every refusal is a fixed 403 body, and each kind is logged as one fixed line at most once a minute.

import type { ProwletConfig } from './config.js'
import type { LockPort } from './lockfile.js'
import type { Clock } from './ports.js'
import type { WatchStore } from './watch-ports.js'
import type { WatchState } from './watch-types.js'
import {
  DAY_MS,
  activityDocument,
  activityView,
  healthDocument,
  inboxDocument,
  isPlainRepo,
  pullDocument,
  pullView,
  readHealth,
  readInbox,
  usageAttemptDocument,
  usageView,
} from './views.js'

/** The name of the session cookie. */
export const SESSION_COOKIE = 'prowlet_session'
/** The largest body `POST /api/session` reads: the token is 43 characters. */
export const MAX_SESSION_BODY_BYTES = 1024
/** The longest a request may take, from its arrival to its answer. */
export const REQUEST_TIMEOUT_MS = 5000
/** How long a session lasts; a restart of the service ends every session sooner. */
export const SESSION_TTL_MS = 12 * 60 * 60 * 1000
/** The most sessions alive at once; minting one more drops the oldest. */
export const MAX_SESSIONS = 16
/** `/api/inbox` is read again at most this often unless the store changed. */
export const INBOX_CACHE_MS = 1500
/** The most connections open at once; one more is dropped without an answer. */
export const MAX_CONNECTIONS = 32
/** The longest response body, in characters of JSON; a larger one is an error, never sent. */
export const MAX_RESPONSE_CHARS = 1_000_000
/** `/api/usage` reads the pass rows of this many days. */
export const USAGE_WINDOW_DAYS = 30
/** The most attempts `/api/usage` lists, newest first. */
export const USAGE_ATTEMPTS_SHOWN = 100
/** The newest history rows `/api/activity` reads. */
export const ACTIVITY_ROWS = 200
/** What `/api/pull` reads of one pull request: its newest jobs, the newest notification rows and the newest history rows. */
export const PULL_JOBS = 100
export const PULL_NOTIFICATION_ROWS = 500
export const PULL_EVENT_ROWS = 500

export type LocalApiRequest = {
  method: string
  /** The request target as sent: the path and any query. */
  target: string
  /** The address the connection came from. */
  peer: string | undefined
  /** The port the connection arrived on. */
  port: number
  host: string | undefined
  origin: string | undefined
  cookie: string | undefined
  /** The body as text, read only when asked for; null when it is larger than `MAX_SESSION_BODY_BYTES`. */
  body(): Promise<string | null>
}

export type LocalApiResponse = {
  status: number
  /** The JSON text. */
  body: string
  /** The whole `Set-Cookie` value, only for a session. */
  setCookie?: string
}

export type LocalApiHandle = (request: LocalApiRequest) => Promise<LocalApiResponse>

export type RefusalKind = 'peer' | 'host' | 'origin' | 'cookie' | 'token'

/** The one line the service logs for each kind of refusal; never the request's own text. */
export const REFUSAL_LINES: Record<RefusalKind, string> = {
  peer: 'window: refused a request that did not come from this machine',
  host: 'window: refused a request addressed to another host name',
  origin: 'window: refused a write from another page',
  cookie: 'window: refused a request without a valid session',
  token: 'window: refused a session request with the wrong token',
}

/** Each kind is logged at most once in this long. */
export const REFUSAL_LOG_EVERY_MS = 60_000

/** Says a refusal's line at most once a minute for each kind. */
export function createRefusalLog(deps: {
  clock: Clock
  say(line: string): void
}): (kind: RefusalKind) => void {
  const last = new Map<RefusalKind, number>()
  return (kind) => {
    const now = deps.clock.now()
    const before = last.get(kind)
    if (before !== undefined && now - before < REFUSAL_LOG_EVERY_MS) return
    last.set(kind, now)
    deps.say(REFUSAL_LINES[kind])
  }
}

/** The reads the API makes: a slice of the store with no method that writes. */
export type ApiStore = Pick<
  WatchStore,
  | 'getState'
  | 'listJobs'
  | 'reviewsOn'
  | 'listUsage'
  | 'listRecent'
  | 'listInboxCandidates'
  | 'listSupersedingNotifications'
  | 'listEvents'
  | 'listOutcomes'
  | 'listPullJobs'
  | 'changeMark'
>

export type LocalApiDeps = {
  /** The install's token. */
  token: string
  /** Constant-time equality of two texts. */
  safeEqual(a: string, b: string): boolean
  /** A new random session id (32 random bytes as base64url). */
  newSessionId(): string
  /** What this request reads: the settings and the store in force now. */
  read(): { config: ProwletConfig; store: ApiStore }
  lock: LockPort
  clock: Clock
  /** Told of each refusal; the service logs it. */
  refused(kind: RefusalKind): void
}

const FORBIDDEN = '{"error":"forbidden"}'
const NOT_FOUND = '{"error":"not found"}'
const NOT_ALLOWED = '{"error":"method not allowed"}'
const BAD_REQUEST = '{"error":"bad request"}'
const TOO_LARGE = '{"error":"request too large"}'
const FAILED = '{"error":"the service could not answer"}'
const RESPONSE_TOO_LARGE = '{"error":"response too large"}'

const LOOPBACK_PEERS = ['127.0.0.1', '::ffff:127.0.0.1']
const PULL_PATH = /^\/api\/pull\/([^/]+)\/([^/]+)\/([^/]+)$/
const PULL_NUMBER = /^[1-9][0-9]{0,8}$/

const answer = (status: number, body: string): LocalApiResponse => ({ status, body })
const json = (value: unknown): LocalApiResponse => {
  const body = JSON.stringify(value)
  return body.length > MAX_RESPONSE_CHARS ? answer(500, RESPONSE_TOO_LARGE) : answer(200, body)
}

/** The value of the session cookie in a `Cookie` header; undefined when it is not there. */
function sessionCookie(header: string | undefined): string | undefined {
  if (header === undefined) return undefined
  for (const part of header.split(';')) {
    const at = part.indexOf('=')
    if (at > 0 && part.slice(0, at).trim() === SESSION_COOKIE) return part.slice(at + 1).trim()
  }
  return undefined
}

/** Which of the first three guards the request fails (peer, Host, a write's Origin); null when it passes them. */
export function guardRefusal(request: LocalApiRequest): RefusalKind | null {
  const { peer, host, port } = request
  if (peer === undefined || !LOOPBACK_PEERS.includes(peer)) return 'peer'
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return 'host'
  if (request.method === 'POST' && request.origin !== `http://${host}`) return 'origin'
  return null
}

export function createLocalApi(deps: LocalApiDeps): LocalApiHandle {
  const sessions = new Map<string, number>()
  let inboxCache: {
    store: ApiStore
    zone: string
    mark: string
    at: number
    body: LocalApiResponse
  } | null = null

  const mintSession = (now: number): string => {
    while (sessions.size >= MAX_SESSIONS) {
      const oldest = sessions.keys().next().value
      if (oldest === undefined) break
      sessions.delete(oldest)
    }
    const id = deps.newSessionId()
    sessions.set(id, now + SESSION_TTL_MS)
    return id
  }

  /** Whether the cookie holds a live session id; every id is compared, so the time does not say which matched. */
  const liveSession = (cookie: string, now: number): boolean => {
    let live = false
    for (const [id, expires] of sessions) {
      if (deps.safeEqual(cookie, id) && expires > now) live = true
    }
    return live
  }

  const refuse = (kind: RefusalKind): LocalApiResponse => {
    deps.refused(kind)
    return answer(403, FORBIDDEN)
  }

  const session = async (request: LocalApiRequest): Promise<LocalApiResponse> => {
    const text = await request.body()
    if (text === null) return answer(413, TOO_LARGE)
    let token: unknown
    try {
      token = (JSON.parse(text) as { token?: unknown } | null)?.token
    } catch {
      return answer(400, BAD_REQUEST)
    }
    if (typeof token !== 'string') return answer(400, BAD_REQUEST)
    if (!deps.safeEqual(token, deps.token)) return refuse('token')
    const id = mintSession(deps.clock.now())
    return {
      status: 200,
      body: '{"ok":true}',
      setCookie: `${SESSION_COOKIE}=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_MS / 1000}`,
    }
  }

  const read = async (path: string): Promise<LocalApiResponse> => {
    const { config, store } = deps.read()
    const now = deps.clock.now()
    const zone = config.schedule.timeZone
    switch (path) {
      case '/api/inbox': {
        const mark = store.changeMark()
        const cached = inboxCache
        if (
          cached !== null &&
          cached.store === store &&
          cached.zone === zone &&
          cached.mark === mark &&
          now - cached.at < INBOX_CACHE_MS &&
          now >= cached.at
        ) {
          return cached.body
        }
        const body = json(inboxDocument(readInbox(store, await deps.lock.inspect(), zone, now)))
        inboxCache = body.status === 200 ? { store, zone, mark, at: now, body } : null
        return body
      }
      case '/api/health':
        return json(healthDocument(readHealth(store, await deps.lock.inspect(), zone, now)))
      case '/api/usage': {
        const view = usageView(store.listUsage(now - USAGE_WINDOW_DAYS * DAY_MS), zone, now)
        return json({
          windowDays: USAGE_WINDOW_DAYS,
          attempts: view.attempts.slice(0, USAGE_ATTEMPTS_SHOWN).map(usageAttemptDocument),
          totals: {
            today: view.totals.today,
            last7Days: view.totals.last7Days,
            last30Days: view.totals.allTime,
          },
        })
      }
      case '/api/activity':
        return json({
          activity: activityDocument(activityView(store.listEvents(ACTIVITY_ROWS), ACTIVITY_ROWS)),
        })
    }
    const pull = PULL_PATH.exec(path)
    if (pull === null) return answer(404, NOT_FOUND)
    const [, owner, name, digits] = pull as unknown as [string, string, string, string]
    const repo = `${owner}/${name}`
    if (!isPlainRepo(repo) || !PULL_NUMBER.test(digits)) return answer(404, NOT_FOUND)
    const number = Number(digits)
    const key = repo.toLowerCase()
    // One row past each cap tells whether older rows were left out; the store lists oldest first.
    const notifications = store.listRecent(PULL_NOTIFICATION_ROWS + 1)
    const events = store.listEvents(PULL_EVENT_ROWS + 1)
    const view = pullView({
      repo: key,
      number,
      notifications: notifications.slice(-PULL_NOTIFICATION_ROWS),
      jobs: store.listPullJobs(key, number, PULL_JOBS),
      outcomes: store.listOutcomes(key, number),
      events: events.slice(-PULL_EVENT_ROWS),
      state: store.getState(),
      now,
    })
    return json({
      ...pullDocument(view),
      truncated: notifications.length > PULL_NOTIFICATION_ROWS || events.length > PULL_EVENT_ROWS,
    })
  }

  return async (request) => {
    try {
      const kind = guardRefusal(request)
      if (kind !== null) return refuse(kind)
      const path = request.target.split('?')[0] ?? ''
      if (path === '/api/session') {
        return request.method === 'POST' ? await session(request) : answer(405, NOT_ALLOWED)
      }
      if (!path.startsWith('/api/')) return answer(404, NOT_FOUND)
      const cookie = sessionCookie(request.cookie)
      if (cookie === undefined || !liveSession(cookie, deps.clock.now())) return refuse('cookie')
      if (request.method !== 'GET') return answer(405, NOT_ALLOWED)
      return await read(path)
    } catch {
      return answer(500, FAILED)
    }
  }
}

/** What `status` and `doctor` say of the window; null when there is nothing to report or the status is not the lock holder's. */
export function windowSentence(
  status: WatchState['windowStatus'],
  holderPid: number | null,
): string | null {
  // Only the process that holds the lock now can be serving; a status left by a killed service is not shown.
  if (status === null || status === undefined || holderPid === null || status.pid !== holderPid) {
    return null
  }
  if (status.error === null) return `local API on 127.0.0.1:${status.port}`
  return status.error === 'in_use'
    ? `window unavailable: port ${status.port} in use; set window.port`
    : `window unavailable: could not start on port ${status.port}; the service log says why`
}
