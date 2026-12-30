// The local API, read-only apart from twelve actions: what the PRowlet window and the menu-bar icon read from the
// running service, and the window's pause, resume, review-again, dismiss, dismiss-finding (which can also keep the
// reason as a note), undismiss-finding, post-draft, add-a-note, remove-a-note, ask-a-question and cancel-a-question.
// The functions here are pure; the HTTP server that carries them is ports/window.ts.
//
//   request (method, target, peer, port, Host, Sec-Fetch-*, Origin, Cookie, Authorization, body) ──► handle
//        │ 1 peer is the loopback address                        else 403 (peer)
//        │ 2 Host is 127.0.0.1:<port>                            else 403 (host)       DNS rebinding
//        │ 3 Sec-Fetch-Site is absent, same-origin or none       else 403 (site)       other sites and other ports
//        │   (except the page itself, `GET /`, as a top-level navigation: that is how the browser arrives after the
//        │    redirect that follows a redeem from the launcher file, and it is cross-site)
//        │ 4 a POST's Origin is this page's own origin           else 403 (origin)     other pages
//        │   (the two command-line paths instead refuse any Origin or Sec-Fetch-* header at all; `/open` has its own rule)
//        ▼
//   GET  / and the page files        the fixed list in PAGE_ROUTES, no session needed (they hold no data)
//   POST /api/proof  { nonce }       HMAC of the nonce keyed by the token: only this service can answer      (CLI only)
//   POST /api/code   Bearer <token>  a one-time code, 60 s, at most 4 waiting                                (CLI only)
//   POST /open       code=<code>     the code, once ─► 303 to / with a signed session cookie in Set-Cookie  else 403 page
//                                    only as a top-level form navigation (Sec-Fetch-Mode navigate, Sec-Fetch-Dest
//                                    document, Origin `null`, from the launcher file or from this page's own form)
//   GET  /api/*        the cookie must be a signed session that is not expired ─► the view as JSON  else 403 (cookie)
//                      (`v1.<issued ms>[.<signed in ms>].<HMAC-SHA256 of the times keyed by the token>`: nothing is
//                      kept in memory, so a restart of the service does not end a session, and the answer to a
//                      request older than 10 minutes carries a fresh cookie. A session lasts 400 days (the longest a
//                      browser keeps a cookie) after it was issued, so a window left unused stays signed in. A fresh
//                      cookie keeps the time its window signed in, which tells one window from another)
//   POST /api/pause, /api/resume, /api/review-again/:o/:r/:n, /api/dismiss/:o/:r/:n, /api/post-draft/:o/:r/:n
//                      a signed session, and also Sec-Fetch-Site same-origin (a missing header is refused), a JSON
//                      content type and a body of exactly `{}`; the pull request comes from the path and must
//                      be in the store (else 404). Each runs a fixed command, through `WindowActions` (the terminal's
//                      own; post-draft is what the P key of `prowlet tui` runs), and answers with its sentence.
//   POST /api/findings/dismiss    { repository, number, id, head, ref, reason, includeSameTitle?, remember? }   the same guards; the pull request must
//   POST /api/findings/undismiss  { repository, number, id, head, ref }           be in the store (else 404); a field of
//                      another shape or any other field is a 400. `head` is the head of the review record the finding was
//                      read from and `ref` the finding's own code in the findings list; the command refuses when either no
//                      longer matches. They run `prowlet dismiss-finding` (with `--remember` when `remember` is true) and
//                      `undismiss-finding`.
//   POST /api/memory/remember  { repository, text }   the same guards, and exactly these two keys; the repository must be a
//                      plain `owner/name` that the store knows or that already has notes (else 404), and the allow-list is
//                      checked by the command (else 422). Runs `prowlet remember`.
//   POST /api/memory/remove    { id }                 exactly this key, a note id `m-` and 8 hex digits. Runs `prowlet memory remove`.
//   POST /api/ask/:o/:r/:n  { question }     the same guards, and only then a body of up to 16 KiB with exactly this key, a text
//                                    of 1 to 4,000 characters; the pull request must be in the store (else 404). One
//                                    question at a time for each pull request and each window (else 409), and at most
//                                    `[limits] asks_per_day` a local day when set (else 429). It stores the
//                                    question and wakes the service's worker: `202 { turn }`, never the answer.
//   POST /api/ask/:o/:r/:n/cancel    the same guards and a body of `{}` or `{ turn }`; cancels the pull request's pending
//                                    question, only that turn when one is named (404 when it is not pending)
//   GET  /api/ask/:o/:r/:n?before=<id>   the pull request's newest 12 questions, the newest last
//   GET  /api/memory                 the repositories that have notes, and each one's count
//   GET  /api/memory/:o/:r           that repository's notes with the figures `prowlet memory` prints, the entries set aside,
//                                    and what the repository's own files gave the newest review (names and reasons only)
//   anything else      404 or 405
//
// The handler holds a read-only slice of the store (`ApiStore`: no method that writes) and of the owner's notes (`ApiNotes`:
// list and repos, nothing that adds or removes), so no endpoint can change a
// setting, the approvals switch or a repository's publish or approve. The twelve actions (pause, resume, review again,
// dismiss, dismiss a finding, undo a dismissal, post the draft, keep a note, remove a note, the finding dismissal
// that also keeps its reason as a note, ask a question and cancel a question) are the only writes a session can ask for
// (post-draft is the only one that writes to GitHub: it submits PRowlet's own pending review as a Comment), and they are
// carried out by `WindowActions`, which the shell builds from the terminal's own commands;
// nothing from a body or a query is ever a command or a path. The finding and note actions name their repository in the
// body, checked against the store. A question's text is data only: it is stored and put in the prompt, and never names a
// repository, a number, a path or a setting. The one query read, `before`, is a turn id of digits, used only as a row
// id. Every refusal by a guard is a fixed 403 body, each kind logged as one fixed line at most once a minute.

import { reviewPlaces } from './scheduler.js'
import { isOwnPullOf } from './ownQueue.js'
import { ownModeOf, ownPostsOf } from './ownMode.js'
import { NOT_REVIEWED } from './askEnqueue.js'
import { apiTurn } from './askView.js'
import { ASK_TURNS_SHOWN } from './chatTurns.js'
import type { CancelResult } from './chatTurns.js'
import type { ProwletConfig } from './config.js'
import { attemptsOf } from './usageReport.js'
import { courseOf, figuresFrom } from './rowFigures.js'
import { findingsViewOf, holdSettingsOf, isFindingId, shownFindings } from './findingDismissals.js'
import { firstReviewWaits } from './firstReviewWait.js'
import type { LockPort } from './lockfile.js'
import { NOTE_ID_PATTERN, repoKey } from './memory.js'
import type { ApiNotes, RepoListing } from './memoryStore.js'
import {
  NOTES_FOLDER_UNREADABLE,
  memoryDocument,
  repoFilesDocument,
  setAsideTotal,
  unreadableMemoryDocument,
  usedMap,
} from './memoryView.js'
import type { RepoListDocument, Used } from './memoryView.js'
import type { Clock, TokenRead } from './ports.js'
import type { WatchStore } from './watch-ports.js'
import { resolveRepo } from './watch-scope.js'
import type { WatchState } from './watch-types.js'
import {
  BOT_ROWS,
  botsDocument,
  botsSince,
  peopleDocument,
  backlogDocument,
  FINISHED_LISTS,
  FINISHED_ROWS,
  finishedDocument,
  groupPageDocument,
  heldFrom,
  isFinishedName,
  isGroupKey,
  needsYouDocument,
  requestStateOf,
} from './listsView.js'
import { sinceOf as sinceNow } from './sinceNow.js'
import type { Since, SinceRow } from './sinceNow.js'
import type { ListDeps } from './listsView.js'
import {
  DAY_MS,
  HOME_WINDOW_MS,
  cleanText,
  activityDocument,
  activityView,
  healthDocument,
  inboxDocument,
  isPlainRepo,
  pullDocument,
  pullView,
  readHealth,
  readInbox,
  reviewHold,
  reviewNow,
  settingsDocument,
  INBOX_CANDIDATE_LIMIT,
  PULL_EVENT_ROWS,
  PULL_NOTIFICATION_ROWS,
  newestWithCut,
  usageAttemptDocument,
  usageExtras,
  usageChartStart,
  attemptsStartingFrom,
  usageView,
  standingApprovals,
  shownTitle,
} from './views.js'
import type { InboxView, ReviewNow } from './views.js'
import type { UsageAttempt } from './usageReport.js'
import { pullDetail, waitingDraft } from './pullDetail.js'
import { pullStory, seenOf } from './pullStory.js'

/** The name of the session cookie. */
export const SESSION_COOKIE = 'prowlet_session'
/** The token file's name in the state folder. */
export const WINDOW_TOKEN_NAME = 'window-token'
/** The largest body a POST reads unless its route says more: a code, a nonce or an action's `{}` is under 200 characters. */
export const MAX_SESSION_BODY_BYTES = 1024
/** The largest body of a finding dismissal or undo: room for ordinary text of `MAX_REASON_CHARS` characters in UTF-8 (up to 3 bytes each) and the other fields. Text full of control characters, which JSON writes as six bytes each, can exceed it and gets 413. */
export const MAX_FINDING_BODY_BYTES = 8 * 1024
/** The largest body of a question: 4,000 characters of UTF-8 are at most 16,000 bytes. Read by the ask route only, after its guards. */
export const MAX_ASK_BODY_BYTES = 16 * 1024
/** The longest question a request may carry, in characters (code points). */
export const MAX_QUESTION_CHARS = 4_000
/** How long a one-time code works after it is made. */
export const CODE_TTL_MS = 60_000
/** The most codes waiting at once; another request is refused until one is used or has expired. */
export const MAX_CODES = 4
/** What the server proof is computed over, in front of the caller's nonce. */
export const PROOF_LABEL = 'prowlet-window-proof:'
/** The path the launcher file and the page post a one-time code to. */
export const OPEN_PATH = '/open'
/** The shape of a window token as the service makes it (32 random bytes as base64url); a file holding anything else is not read. */
export const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/
/** The shape of a nonce the proof endpoint accepts. */
const NONCE = /^[A-Za-z0-9_-]{16,128}$/
/** The longest a request may take, from its arrival to its answer. */
export const REQUEST_TIMEOUT_MS = 5000
/**
 * How long a session lasts without a request that renews it: 400 days, the longest a browser keeps a cookie, so a
 * window left unused does not sign itself out. `window sign-out` or a new token ends it.
 */
export const SESSION_TTL_MS = 400 * 24 * 60 * 60 * 1000
/** A signed-in answer carries a fresh cookie once the one it came with is older than this. */
export const SESSION_SLIDE_MS = 10 * 60 * 1000
/** How far ahead of the clock a cookie's issue time may be (clock skew) before it is refused. */
export const SESSION_SKEW_MS = 60_000
/** One line about the token file is said at most this often. */
const NOTICE_EVERY_MS = 60_000
const NOTICE_FILE =
  'window: the token file was missing or not private; issued a new one, so every window must be opened again'
const NOTICE_FOLDER =
  'window: the state folder ~/.prowlet must belong to you and not be writable by others; no window session is kept until it is'
const NOTICE_UNREADABLE =
  'window: the token file could not be read just now; keeping the current token and trying again'
/** The service looks in the token file again at most this often, so a token replaced by `prowlet window sign-out` is picked up. */
export const TOKEN_RECHECK_MS = 1000
/** What the session MAC is computed over, in front of the cookie's times. */
export const SESSION_LABEL = 'prowlet-session:v1:'
/**
 * A session cookie's value: the version, the issue time in milliseconds, in a renewed cookie the time its window signed
 * in, and a 32-byte MAC of those times as base64url. A time has no leading zero, so it has one spelling.
 */
const SESSION_VALUE = /^v1\.(([1-9][0-9]{0,14})(?:\.([1-9][0-9]{0,14}))?)\.([A-Za-z0-9_-]{43})$/
/** `/api/inbox`, `/api/pulse`, each list document and each pull request document are read again at most this often unless the store changed. */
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
/** `/api/pulse` is read again at most this often unless the store changed: its health block only moves with the clock at a limit's end or a day's turn. */
export const PULSE_CACHE_MS = 5000
/** The most pull request documents kept at once; a window shows a few at a time. */
export const PULL_CACHE_ENTRIES = 32
/** The reviews "The last ten took" counts, and how far back it looks for them. */
const RECENT_TOOK_ROWS = 10
const RECENT_TOOK_DAYS = 7
/** The longest author name a list row carries. */
const LIST_AUTHOR_MAX = 100

/** The bundled fonts (woff2) and their licences, by their path under the page's folder. */
export const FONT_FILES = [
  'fonts/inter-latin-400-normal.woff2',
  'fonts/inter-latin-500-normal.woff2',
  'fonts/inter-latin-600-normal.woff2',
  'fonts/inter-latin-700-normal.woff2',
  'fonts/JetBrainsMono-Regular.woff2',
  'fonts/JetBrainsMono-Medium.woff2',
  'fonts/JetBrainsMono-Bold.woff2',
] as const
/** The two font licences that travel with the fonts. */
export const FONT_LICENCES = ['fonts/LICENSE-Inter.txt', 'fonts/LICENSE-JetBrainsMono.txt'] as const

/** The page's files by name; the shell reads them once. Nothing in a request ever names a file. */
export const PAGE_FILES = [
  'index.html',
  'window.css',
  'owl.css',
  'home.css',
  'lists.css',
  'pull.css',
  'screens.css',
  'parts.js',
  'pullStatus.js',
  'icons.js',
  'owl.js',
  'app.js',
  'render.js',
  'home.js',
  'lists.js',
  'pull.js',
  'ask.js',
  'screens.js',
  'memory.js',
  'favicon.svg',
  ...FONT_FILES,
  ...FONT_LICENCES,
] as const
export type PageFile = (typeof PAGE_FILES)[number]
export type PageFiles = Readonly<Record<PageFile, string>>

/** Whether a page file is binary: it is held as a latin1 string (one character per byte) and sent as its bytes. */
export const isBinaryPageFile = (file: PageFile): boolean => file.endsWith('.woff2')

const HTML = 'text/html; charset=utf-8'
const CSS = 'text/css; charset=utf-8'
const JS = 'text/javascript; charset=utf-8'
const SVG = 'image/svg+xml'
const WOFF2 = 'font/woff2'
const TEXT = 'text/plain; charset=utf-8'

/** The only paths that serve a page file: each maps to one file and its content type. */
type PageRoute = { file: PageFile; type: string }
const fileRoute = (file: PageFile, type: string): [string, PageRoute] => [
  `/${file}`,
  { file, type },
]
export const PAGE_ROUTES: ReadonlyMap<string, PageRoute> = new Map<string, PageRoute>([
  ['/', { file: 'index.html', type: HTML }],
  ['/window.css', { file: 'window.css', type: CSS }],
  ['/owl.css', { file: 'owl.css', type: CSS }],
  ['/home.css', { file: 'home.css', type: CSS }],
  ['/lists.css', { file: 'lists.css', type: CSS }],
  ['/pull.css', { file: 'pull.css', type: CSS }],
  ['/screens.css', { file: 'screens.css', type: CSS }],
  ['/parts.js', { file: 'parts.js', type: JS }],
  ['/pullStatus.js', { file: 'pullStatus.js', type: JS }],
  ['/icons.js', { file: 'icons.js', type: JS }],
  ['/owl.js', { file: 'owl.js', type: JS }],
  ['/app.js', { file: 'app.js', type: JS }],
  ['/render.js', { file: 'render.js', type: JS }],
  ['/home.js', { file: 'home.js', type: JS }],
  ['/lists.js', { file: 'lists.js', type: JS }],
  ['/pull.js', { file: 'pull.js', type: JS }],
  ['/ask.js', { file: 'ask.js', type: JS }],
  ['/screens.js', { file: 'screens.js', type: JS }],
  ['/memory.js', { file: 'memory.js', type: JS }],
  ['/favicon.svg', { file: 'favicon.svg', type: SVG }],
  ...FONT_FILES.map((file) => fileRoute(file, WOFF2)),
  ...FONT_LICENCES.map((file) => fileRoute(file, TEXT)),
])

/** The headers a page file carries beyond the ones every answer has: no inline script or style, no framing, only this origin (fonts included). */
export const PAGE_HEADERS: Readonly<Record<string, string>> = {
  'Content-Security-Policy':
    "default-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'Referrer-Policy': 'no-referrer',
}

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
  /** The `Sec-Fetch-Site` header; browsers send it, other clients do not. */
  secFetchSite: string | undefined
  /** The `Sec-Fetch-Mode` header: `navigate` for a page load or a form submit, `cors` or `no-cors` for a script's request. */
  secFetchMode?: string | undefined
  /** The `Sec-Fetch-Dest` header: `document` for a top-level navigation, `iframe` for a frame, `empty` for fetch. */
  secFetchDest?: string | undefined
  /** The `Content-Type` header. */
  contentType?: string | undefined
  /** The `Accept` header. */
  accept?: string | undefined
  /** Whether the request carries any `Sec-Fetch-*` header. */
  fetchMetadata: boolean
  authorization: string | undefined
  /** The body as text, read only when asked for; null when it is larger than `limit` (`MAX_SESSION_BODY_BYTES` when no limit is given). */
  body(limit?: number): Promise<string | null>
}

export type LocalApiResponse = {
  status: number
  /** The JSON text (or the page file's text; for a binary page file, one character per byte). */
  body: string
  /** The body's characters are bytes (latin1), sent as they are. */
  binary?: boolean
  /** The whole `Set-Cookie` value, only for a session. */
  setCookie?: string
  /** The content type; JSON when absent. */
  contentType?: string
  /** Headers added to the ones every answer has. */
  headers?: Readonly<Record<string, string>>
}

export type LocalApiHandle = (request: LocalApiRequest) => Promise<LocalApiResponse>

export type RefusalKind = 'peer' | 'host' | 'site' | 'origin' | 'cookie' | 'token' | 'code' | 'type'

/** The one line the service logs for each kind of refusal; never the request's own text. */
export const REFUSAL_LINES: Record<RefusalKind, string> = {
  peer: 'window: refused a request that did not come from this machine',
  host: 'window: refused a request addressed to another host name',
  site: 'window: refused a request from another site',
  origin: 'window: refused a write from another page',
  cookie: 'window: refused a request without a valid session',
  token: 'window: refused a code request with the wrong token',
  code: 'window: refused a session request with a wrong, used or expired code',
  type: 'window: refused a write with the wrong content type',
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
  | 'pullFirstSeenAt'
  | 'reviewsOn'
  | 'listUsage'
  | 'listJobUsage'
  | 'listRecent'
  | 'listInboxCandidates'
  | 'listSupersedingNotifications'
  | 'listEvents'
  | 'listPullNotifications'
  | 'listPullEvents'
  | 'listOutcomes'
  | 'listOwnReviews'
  | 'listPullJobs'
  | 'pullSince'
  | 'listArrivals'
  | 'listFinishedReviews'
  | 'countNotificationsSince'
  | 'countReviewsEndedSince'
  | 'countFinishedByRepoSince'
  | 'listNotificationsOfKindSince'
  | 'newestChangeRequest'
  | 'liveChangeRequest'
  | 'getLatestRecordFindings'
  | 'getLatestReviewRecord'
  | 'changeMark'
  | 'listDismissals'
  | 'listNoteUse'
  | 'getLatestRepoMemory'
  | 'knowsRepo'
  | 'listKnownRepos'
  | 'listTurns'
  | 'listPendingTurns'
  | 'listReviewRuns'
  | 'isApprovalSettled'
  | 'listPullAuthors'
  | 'listSkippedRequests'
>

/** What a command said: its exit code and its last line, cleaned for the page. */
export type ActionResult = { exit: number; message: string }

/** What came of a question: the turn it was stored as, or why none was. */
export type AskActionResult =
  | { kind: 'asked'; turn: number }
  | { kind: 'busy' | 'day_limit' | 'not_allowed' | 'not_reviewed' | 'empty' | 'failed' }

/** What a cancel did; `failed` when the state database could not be used. */
export type CancelAskResult = CancelResult | 'failed'

/** The head of the review record and the finding's `ref` an action was chosen from. */
export type FindingSeen = { head: string; ref: string }

/**
 * The things a session may ask for: all but one are the very command the terminal runs (`prowlet pause`, `resume`,
 * `review`, `dismiss`, `dismiss-finding`, `undismiss-finding`, `remember`, `memory remove`) with the same checks, and
 * post-draft, which has no command, runs `postDraft.ts` as the P key of `prowlet tui` does; `ask` and `cancelAsk` are the storing half of
 * `prowlet ask` and its cancel. `repo` is the lower-case `owner/name` the path named.
 */
export type WindowActions = {
  pause(): Promise<ActionResult>
  resume(): Promise<ActionResult>
  reviewAgain(repo: string, number: number): Promise<ActionResult>
  dismiss(repo: string, number: number): Promise<ActionResult>
  /** `prowlet dismiss-finding`: one finding of the pull request stops holding its approval, and a review of it is queued (none for the owner's own). `seen` is what the owner was looking at; the command refuses when it no longer matches. */
  dismissFinding(
    repo: string,
    number: number,
    id: string,
    reason: string,
    seen: FindingSeen,
    includeSameTitle: boolean,
    /** Also keep the reason as a note for the repository (`--remember`). */
    remember?: boolean,
  ): Promise<ActionResult>
  /** `prowlet undismiss-finding`. */
  undismissFinding(
    repo: string,
    number: number,
    id: string,
    seen: FindingSeen,
  ): Promise<ActionResult>
  /** Posts PRowlet's private draft on the pull request as a Comment review, after every check in `postDraft.ts`. */
  postDraft(repo: string, number: number): Promise<ActionResult>
  /** `prowlet remember`: keeps one note for the repository, after the command's own checks of the repository and the text. */
  rememberNote(repo: string, text: string): Promise<ActionResult>
  /** `prowlet memory remove`: takes the note with this id out of its file. */
  removeNote(id: string): Promise<ActionResult>
  /** Stores the question as `prowlet ask` does and wakes the service's worker; never waits for the answer. */
  ask(repo: string, number: number, question: string): Promise<AskActionResult>
  /** Cancels the pull request's waiting or running question, as Ctrl-C on `prowlet ask` cancels its own; with `turn`, only that one. */
  cancelAsk(repo: string, number: number, turn?: number): Promise<CancelAskResult>
}

export type LocalApiDeps = {
  /** The install's token. */
  token: string
  /** The version of the PRowlet that is running; `/api/pulse` carries it so an open window can tell an upgrade. */
  version: string
  /** Constant-time equality of two texts. */
  safeEqual(a: string, b: string): boolean
  /** HMAC-SHA256 of `text` keyed by `key`, as base64url (the session cookie's MAC). */
  sessionMac(key: string, text: string): string
  /**
   * The token file as it is now. Read again at most once a second, so `prowlet window sign-out` reaches a running
   * service. An invalid file or folder ends every session: the service issues a new token (`issueToken`) and from then
   * on refuses every earlier cookie, code and proof; an unreadable file leaves the token in force. Rejects never.
   */
  readToken?(): Promise<TokenRead>
  /** Writes a new private token to the file and returns it. */
  issueToken?(): Promise<string>
  /** Told, at most once a minute for each kind, what the service did about the token file. */
  notice?(line: string): void
  /** A new random one-time code (32 random bytes as base64url). */
  randomId(): string
  /** HMAC-SHA256 of `text` keyed by `key`, as hex. */
  hmac(key: string, text: string): string
  /** The page's files; null when they could not be read, and then no page is served. */
  pages: PageFiles | null
  /** What this request reads: the settings and the store in force now. */
  read(): { config: ProwletConfig; store: ApiStore }
  /** The owner's notes, read only. */
  notes: ApiNotes
  lock: LockPort
  /** Carries out the actions the window may ask for. */
  actions: WindowActions
  clock: Clock
  /** Told of each refusal; the service logs it. */
  refused(kind: RefusalKind): void
  /** Told of each code the moment it is spent or found expired (never of an unknown code), with the token in force; the service removes that code's launcher file. Must not throw. */
  codeSpent?(code: string, token: string): void
}

const FORBIDDEN = '{"error":"forbidden"}'
const NOT_FOUND = '{"error":"not found"}'
const NOT_ALLOWED = '{"error":"method not allowed"}'
const BAD_REQUEST = '{"error":"bad request"}'
const TOO_MANY_CODES = '{"error":"too many codes waiting"}'
const TOO_LARGE = '{"error":"request too large"}'
const FAILED = '{"error":"the service could not answer"}'
const ASK_BUSY = '{"error":"an ask is already running"}'
const ASK_DAY_LIMIT = '{"error":"the daily question limit is reached"}'
const ASK_NOT_ALLOWED = '{"error":"this repository is not on the allow-list"}'
const ASK_NOT_REVIEWED = JSON.stringify({ error: NOT_REVIEWED })
const CANCELLED = '{"ok":true}'
const RESPONSE_TOO_LARGE = '{"error":"response too large"}'

const LOOPBACK_PEERS = ['127.0.0.1', '::ffff:127.0.0.1']
const PAUSE_PATH = '/api/pause'
const RESUME_PATH = '/api/resume'
const LISTS_PATH =
  /^\/api\/lists\/(needs-you|changes|requested|approved|no-findings|failed|backlog|people|bots)(?:\/([a-z_]{1,20}))?$/
const MEMORY_PATH = /^\/api\/memory(?:\/([^/]+)\/([^/]+))?$/
const PULL_PATH = /^\/api\/pull\/([^/]+)\/([^/]+)\/([^/]+)$/
const FINDING_PATHS: ReadonlySet<string> = new Set([
  '/api/findings/dismiss',
  '/api/findings/undismiss',
])
const MEMORY_REMEMBER_PATH = '/api/memory/remember'
const MEMORY_REMOVE_PATH = '/api/memory/remove'
const MEMORY_WRITE_PATHS: ReadonlySet<string> = new Set([MEMORY_REMEMBER_PATH, MEMORY_REMOVE_PATH])
const ASK_PATH = /^\/api\/ask\/([^/]+)\/([^/]+)\/([^/]+)$/
const ASK_CANCEL_PATH = /^\/api\/ask\/([^/]+)\/([^/]+)\/([^/]+)\/cancel$/
/** A turn id as `before` carries it. */
const TURN_ID = /^[1-9][0-9]{0,15}$/
const HEAD_TEXT = /^[0-9a-f]{40}$/
const REF_TEXT = /^[0-9a-f]{8}$/
/** The longest reason a request may carry; the command keeps far fewer characters of it. */
const MAX_REASON_CHARS = 2_000
/** The longest note text a request may carry; the command keeps far fewer characters and refuses longer text in its own words. */
const MAX_NOTE_TEXT_CHARS = 2_000
const ACTION_PATH = /^\/api\/(review-again|dismiss|post-draft)\/([^/]+)\/([^/]+)\/([^/]+)$/
const JSON_TYPE = /^application\/json\s*(;.*)?$/i
const FORM = 'application/x-www-form-urlencoded'
const PULL_NUMBER = /^[1-9][0-9]{0,8}$/

const SIGNED_OUT_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="dark"><title>PRowlet</title><link rel="stylesheet" href="/window.css"></head>
<body><main><h1>Open PRowlet again</h1><p class="big">This window needs a new link. Choose "Open PRowlet" in the owl's menu, or run "prowlet open" in a terminal.</p></main></body></html>
`

/** What a person who typed `localhost` reads: the refusal stands, with no stylesheet, script or link (all would be refused too). */
const LOCALHOST_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="dark"><title>PRowlet</title></head>
<body><main><h1>Open PRowlet from the terminal</h1><p>This window does not answer at localhost. Run "prowlet open" in a terminal.</p></main></body></html>
`

/** A person's browser asking for a page at `localhost`, not a script and not one of the API's paths. */
function isLocalhostPage(request: LocalApiRequest): boolean {
  if (request.method !== 'GET' || request.host !== `localhost:${request.port}`) return false
  if (pathOf(request.target).startsWith('/api/')) return false
  if (request.secFetchDest !== undefined) return request.secFetchDest === 'document'
  return (request.accept ?? '').toLowerCase().includes('text/html')
}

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

/** The proof a server gives for a nonce: what `prowlet open` expects before it sends the token anywhere. */
export function windowProof(
  hmac: (key: string, text: string) => string,
  token: string,
  nonce: string,
): string {
  return hmac(token, PROOF_LABEL + nonce)
}

/** The two paths only the command line may call: a page never can, so a request with an Origin or any Sec-Fetch-* header is refused there. */
const CLI_PATHS = ['/api/proof', '/api/code']
const pathOf = (target: string): string => target.split('?')[0] ?? ''

/**
 * The page itself, fetched as a top-level navigation: after the launcher file's form is redeemed the browser follows
 * the 303 to `/`, and Chrome marks that request cross-site because the chain began on a file. The page holds no data,
 * and it cannot be framed (`frame-ancestors 'none'`).
 */
function isPageNavigation(request: LocalApiRequest): boolean {
  return (
    request.method === 'GET' &&
    request.secFetchSite === 'cross-site' &&
    pathOf(request.target) === '/' &&
    request.secFetchMode === 'navigate' &&
    request.secFetchDest === 'document'
  )
}

/**
 * The one request that may carry a code from a page: a top-level form navigation, not a script's fetch. Measured in
 * Chrome: the launcher file's form sends Origin `null` with Sec-Fetch-Site cross-site; the page's own form also sends
 * Origin `null`, with Sec-Fetch-Site same-origin. A sandboxed iframe on another site can send the launcher's headers,
 * so the headers do not prove who is asking: the gate is the one-time code, which only the token's holder can mint.
 */
function openRefusal(request: LocalApiRequest): RefusalKind | null {
  const site = request.secFetchSite
  if (site !== 'cross-site' && site !== 'same-origin') return 'site'
  if (request.secFetchMode !== 'navigate' || request.secFetchDest !== 'document') return 'origin'
  if (request.origin !== 'null' && request.origin !== `http://${request.host}`) return 'origin'
  return null
}

/** Which of the guards before any route the request fails (peer, Host, Sec-Fetch-Site, a write's Origin); null when it passes them. */
export function guardRefusal(request: LocalApiRequest): RefusalKind | null {
  const { peer, host, port, secFetchSite } = request
  if (peer === undefined || !LOOPBACK_PEERS.includes(peer)) return 'peer'
  if (host !== `127.0.0.1:${port}`) return 'host'
  if (request.method === 'POST' && pathOf(request.target) === OPEN_PATH) return openRefusal(request)
  // A page on another port of this machine is same-site, so its requests carry the cookie; the header says so.
  if (
    secFetchSite !== undefined &&
    secFetchSite !== 'same-origin' &&
    secFetchSite !== 'none' &&
    !isPageNavigation(request)
  ) {
    return 'site'
  }
  if (CLI_PATHS.includes(pathOf(request.target))) {
    return request.origin !== undefined || request.fetchMetadata ? 'origin' : null
  }
  if (request.method === 'POST' && request.origin !== `http://${host}`) return 'origin'
  return null
}

/** The repositories the settings name one by one (`owner/name`); a pattern for a whole owner names none. */
const watchedRepos = (config: ProwletConfig): string[] =>
  config.watch.repos.map((r) => r.pattern).filter((pattern) => !pattern.endsWith('/*'))

export function createLocalApi(deps: LocalApiDeps): LocalApiHandle {
  let token = deps.token
  let tokenLoadedAt = deps.clock.now()
  const codes = new Map<string, number>()
  let inboxCache: {
    store: ApiStore
    zone: string
    mark: string
    at: number
    body: LocalApiResponse
    view: InboxView
  } | null = null

  /** The list documents by address, each valid under the same rule as the inbox; at most one per address, and there are fewer than 20 addresses. */
  const listCache = new Map<
    string,
    { store: ApiStore; zone: string; mark: string; at: number; body: LocalApiResponse }
  >()

  /** The pull request documents by address, valid under the same rule; the oldest is dropped past `PULL_CACHE_ENTRIES`. */
  const pullCache = new Map<
    string,
    { store: ApiStore; zone: string; mark: string; at: number; body: LocalApiResponse }
  >()
  let pulseCache: {
    store: ApiStore
    zone: string
    mark: string
    at: number
    body: LocalApiResponse
  } | null = null

  const noticed = new Map<string, number>()
  const notice = (kind: string, line: string): void => {
    const now = deps.clock.now()
    const last = noticed.get(kind)
    if (last !== undefined && now >= last && now - last < NOTICE_EVERY_MS) return
    noticed.set(kind, now)
    deps.notice?.(line)
  }
  // Set while the state folder was not private: a token file found in it afterwards is not trusted, a new one is made.
  let folderWasOpen = false

  /** A new token in the file; when that cannot be written, a token only this process knows, so nothing earlier is honoured. */
  const reissue = async (): Promise<string> => {
    const made = await deps.issueToken?.().catch(() => undefined)
    if (made === undefined) return deps.randomId()
    folderWasOpen = false
    return made
  }

  /**
   * The token in force. The file is looked at again when the last look was a second ago. A missing or exposed file (or
   * folder) ends every session: a new token replaces whatever was in force. A read that fails in passing changes nothing.
   */
  const currentToken = async (): Promise<string> => {
    const now = deps.clock.now()
    if (
      deps.readToken !== undefined &&
      (now - tokenLoadedAt >= TOKEN_RECHECK_MS || now < tokenLoadedAt)
    ) {
      tokenLoadedAt = now
      const before = token
      const read = await deps.readToken().catch((): TokenRead => ({ state: 'unreadable' }))
      if (read.state === 'ok') {
        token = folderWasOpen ? await reissue() : read.token
      } else if (read.state === 'unreadable') {
        notice('unreadable', NOTICE_UNREADABLE)
      } else if (read.cause === 'folder') {
        folderWasOpen = true
        token = deps.randomId()
        notice('folder', NOTICE_FOLDER)
      } else {
        notice('file', NOTICE_FILE)
        token = await reissue()
      }
      // A code made with another token is not honoured under this one.
      if (token !== before) codes.clear()
      tokenLoadedAt = deps.clock.now()
    }
    return token
  }

  const signedSession = (key: string, times: string): string =>
    `v1.${times}.${deps.sessionMac(key, `${SESSION_LABEL}${times}`)}`

  /**
   * When the window of a cookie signed in: the one thing every renewal of its cookie keeps, so it is what tells one
   * window from another. The cookie has passed `sessionIssuedAt`.
   */
  const signedInAt = (cookie: string): number => {
    const [, , issuedAt, signedIn] = SESSION_VALUE.exec(cookie) as RegExpExecArray
    return Number(signedIn ?? issuedAt)
  }

  /** The cookie's `Set-Cookie` value. */
  const sessionHeader = (value: string): string =>
    `${SESSION_COOKIE}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_MS / 1000}`

  /**
   * When the cookie was issued, if it is a session this token signed and it has not expired; null otherwise. The shape
   * is checked first, the MAC lengths are equal by then, and the MAC is compared in constant time.
   */
  const sessionIssuedAt = (cookie: string, key: string, now: number): number | null => {
    const parts = SESSION_VALUE.exec(cookie)
    if (parts === null) return null
    const issuedAt = Number(parts[2])
    const given = parts[4] as string
    const expected = deps.sessionMac(key, `${SESSION_LABEL}${parts[1]}`)
    if (given.length !== expected.length || !deps.safeEqual(given, expected)) return null
    if (!Number.isSafeInteger(issuedAt)) return null
    if (issuedAt - now > SESSION_SKEW_MS) return null
    if (now - issuedAt >= SESSION_TTL_MS) return null
    return issuedAt
  }

  const refuse = (kind: RefusalKind): LocalApiResponse => {
    deps.refused(kind)
    return answer(403, FORBIDDEN)
  }

  const pruneCodes = (now: number): void => {
    for (const [code, expires] of codes) if (expires <= now) codes.delete(code)
  }

  /** Spends the code if it is one of the live ones; every code is compared, so the time does not say which matched. */
  const spendCode = (code: string, now: number): boolean => {
    let found: string | undefined
    for (const known of codes.keys()) if (deps.safeEqual(code, known)) found = known
    if (found === undefined) return false
    const expires = codes.get(found) ?? 0
    codes.delete(found)
    deps.codeSpent?.(found, token)
    return expires > now
  }

  const BODY_TOO_LARGE = answer(413, TOO_LARGE)
  const BODY_NOT_AN_OBJECT = answer(400, BAD_REQUEST)
  const readJson = async (
    request: LocalApiRequest,
    limit: number = MAX_SESSION_BODY_BYTES,
  ): Promise<Record<string, unknown> | LocalApiResponse> => {
    const text = await request.body(limit)
    if (text === null) return BODY_TOO_LARGE
    try {
      const value = JSON.parse(text) as unknown
      if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
        return value as Record<string, unknown>
      }
    } catch {
      // falls through to the same answer as a body that is not an object
    }
    return BODY_NOT_AN_OBJECT
  }
  const isAnswer = (value: Record<string, unknown> | LocalApiResponse): value is LocalApiResponse =>
    value === BODY_TOO_LARGE || value === BODY_NOT_AN_OBJECT

  /** The code from the form of a navigation, or null when the body is not a form holding exactly one `code`. */
  const formCode = async (request: LocalApiRequest): Promise<string | LocalApiResponse> => {
    if (!(request.contentType ?? '').toLowerCase().startsWith(FORM)) return answer(400, BAD_REQUEST)
    const text = await request.body()
    if (text === null) return answer(413, TOO_LARGE)
    const form = new URLSearchParams(text)
    const code = form.get('code')
    if (code === null || [...form.keys()].length !== 1) return answer(400, BAD_REQUEST)
    return code
  }

  /** Spends the code and sends the browser on to the page with its session cookie; a bad code gets a page that says so. */
  const open = async (request: LocalApiRequest): Promise<LocalApiResponse> => {
    const code = await formCode(request)
    if (typeof code !== 'string') return code
    // the token in force is read afresh before the code is spent: a code made before a sign-out is refused
    tokenLoadedAt = Number.NEGATIVE_INFINITY
    const key = await currentToken()
    const now = deps.clock.now()
    if (!spendCode(code, now)) {
      deps.refused('code')
      return {
        status: 403,
        body: SIGNED_OUT_PAGE,
        contentType: HTML,
        headers: PAGE_HEADERS,
      }
    }
    const value = signedSession(key, `${now}`)
    return {
      status: 303,
      body: '',
      contentType: 'text/plain; charset=utf-8',
      headers: { Location: '/' },
      setCookie: sessionHeader(value),
    }
  }

  const proof = async (request: LocalApiRequest): Promise<LocalApiResponse> => {
    const body = await readJson(request)
    if (isAnswer(body)) return body
    const nonce = body['nonce']
    if (typeof nonce !== 'string' || !NONCE.test(nonce)) return answer(400, BAD_REQUEST)
    return json({ proof: windowProof(deps.hmac, await currentToken(), nonce) })
  }

  const mintCode = async (request: LocalApiRequest): Promise<LocalApiResponse> => {
    const given = /^Bearer (\S+)$/.exec(request.authorization ?? '')?.[1]
    if (given === undefined || !deps.safeEqual(given, await currentToken())) return refuse('token')
    const now = deps.clock.now()
    pruneCodes(now)
    if (codes.size >= MAX_CODES) return answer(429, TOO_MANY_CODES)
    const code = deps.randomId()
    codes.set(code, now + CODE_TTL_MS)
    return json({ code, expiresInSeconds: CODE_TTL_MS / 1000 })
  }

  const page = (path: string): LocalApiResponse => {
    const route = PAGE_ROUTES.get(path)
    if (route === undefined || deps.pages === null) return answer(404, NOT_FOUND)
    return {
      status: 200,
      body: deps.pages[route.file],
      ...(isBinaryPageFile(route.file) ? { binary: true } : {}),
      contentType: route.type,
      headers: PAGE_HEADERS,
    }
  }

  /** The inbox as the view and as its JSON answer, reused for 1.5 s while the store's `changeMark()` is unchanged, so a polling window, a menu bar or several tabs cost one read. */
  const inbox = async (
    store: ApiStore,
    zone: string,
    now: number,
    config: ProwletConfig,
  ): Promise<{ body: LocalApiResponse; view: InboxView }> => {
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
      return cached
    }
    const view = readInbox(
      store,
      await deps.lock.inspect(),
      zone,
      now,
      config.schedule.dailyCap,
      undefined,
      watchedRepos(config),
      firstReviewWaits(store, config.watch, now).until,
      config.schedule.quietHours,
      config.notify.headline,
      ownPostsOf(config.watch),
      config.schedule.reviewsAtOnce,
    )
    const approvals = standingApprovals(view, (jobId) => store.isApprovalSettled(jobId))
    const body = json(inboxDocument(view, approvals))
    inboxCache = body.status === 200 ? { store, zone, mark, at: now, body, view } : null
    return { body, view }
  }

  /**
   * The window's cheap poll: the store's change mark and the health block. The window reads the heavy documents again
   * only when the mark differs from the one it last saw. Kept for `PULSE_CACHE_MS` while the mark is unchanged.
   */
  const pulse = async (
    store: ApiStore,
    zone: string,
    now: number,
    schedule: ProwletConfig['schedule'],
  ): Promise<LocalApiResponse> => {
    const mark = store.changeMark()
    const cached = pulseCache
    if (
      cached !== null &&
      cached.store === store &&
      cached.zone === zone &&
      cached.mark === mark &&
      now - cached.at < PULSE_CACHE_MS &&
      now >= cached.at
    ) {
      return cached.body
    }
    const health = healthDocument(readHealth(store, await deps.lock.inspect(), zone, now, schedule))
    const body = json({ mark, generatedAt: new Date(now).toISOString(), app: deps.version, health })
    pulseCache = body.status === 200 ? { store, zone, mark, at: now, body } : null
    return body
  }

  /** What a list reads about its pull requests, with the authors and the figures of all its rows read at once. */
  const listDepsFor = (
    store: ApiStore,
    rows: readonly { repo: string | null; number: number | null }[],
    now: number,
  ): ListDeps => {
    const pulls = rows.flatMap((r) =>
      r.repo === null || r.number === null ? [] : [{ repo: r.repo, number: r.number }],
    )
    const authors = new Map(
      store
        .listPullAuthors(pulls)
        .map((p) => [`${p.repo}#${p.number}`, cleanText(p.author, LIST_AUTHOR_MAX)]),
    )
    return {
      authorOf: (repo, number) => authors.get(`${repo}#${number}`) ?? null,
      recordOf: (repo, number) => store.getLatestRecordFindings(repo, number),
      figuresFor: (listed) =>
        figuresFrom(
          store.listReviewRuns(listed.flatMap((r) => (r.jobId === null ? [] : [r.jobId]))),
          now,
        ),
    }
  }

  /** The list screens' answers: Needs you, one group of it, or one list of what ended in the last day. */
  const listAnswer = async (
    match: RegExpExecArray,
    store: ApiStore,
    zone: string,
    now: number,
    config: ProwletConfig,
  ): Promise<LocalApiResponse> => {
    const [, name, group] = match as unknown as [string, string, string | undefined]
    if (name === 'needs-you') {
      if (group !== undefined && !isGroupKey(group)) return answer(404, NOT_FOUND)
      const { view } = await inbox(store, zone, now, config)
      const listDeps = listDepsFor(store, view.needsYou, now)
      return json(
        group === undefined
          ? needsYouDocument(view.needsYou, view.truncated, listDeps, now)
          : groupPageDocument(group, view.needsYou, view.truncated, listDeps, now),
      )
    }
    if (name === 'backlog') {
      if (group !== undefined) return answer(404, NOT_FOUND)
      return json(backlogDocument(store.listJobs(['backlog']), now))
    }
    if (name === 'people') {
      if (group !== undefined) return answer(404, NOT_FOUND)
      const { view } = await inbox(store, zone, now, config)
      const listDeps = listDepsFor(store, view.needsYou, now)
      return json(peopleDocument(view.needsYou, view.truncated, listDeps, now))
    }
    if (name === 'bots') {
      if (group !== undefined) return answer(404, NOT_FOUND)
      const skipped = store.listSkippedRequests('bot_author', botsSince(now), BOT_ROWS)
      return json(botsDocument(skipped, now))
    }
    if (group !== undefined || !isFinishedName(name)) return answer(404, NOT_FOUND)
    const since = now - HOME_WINDOW_MS
    const counts = store.countNotificationsSince(since)
    const { kind } = FINISHED_LISTS[name]
    const rows = store.listNotificationsOfKindSince(kind, since, FINISHED_ROWS)
    let held
    if (name === 'approved') {
      const posted = store.listNotificationsOfKindSince('posted', since, FINISHED_ROWS)
      held = heldFrom(posted, counts.posted)
    }
    const sinceOf = (row: SinceRow & { repo: string; number: number }): Since | null =>
      sinceNow(row, store.pullSince(row.repo, row.number, row.jobId))
    const jobs = store.listJobs(['queued', 'reviewing'])
    const hold = reviewHold(store.getState(), now)
    const firstWaits = firstReviewWaits(store, config.watch, now).until
    const reviewOf = (repo: string, number: number): ReviewNow | null =>
      reviewNow(
        jobs,
        repo,
        number,
        hold,
        { until: firstWaits, now },
        {
          ...store.getState(),
          places: reviewPlaces(config.schedule),
        },
      )
    const listDeps = listDepsFor(store, rows, now)
    return json(
      finishedDocument(
        name,
        rows,
        counts,
        listDeps.authorOf,
        listDeps.figuresFor(rows),
        now,
        held,
        sinceOf,
        reviewOf,
        (repo, number) => store.newestChangeRequest(repo, number),
      ),
    )
  }

  /** A list document, reused for `INBOX_CACHE_MS` while the store's `changeMark()` is unchanged: a window polls every 10 seconds and each document reads a record and an author per row. */
  const lists = async (
    match: RegExpExecArray,
    store: ApiStore,
    zone: string,
    now: number,
    config: ProwletConfig,
  ): Promise<LocalApiResponse> => {
    const key = match[0]
    const mark = store.changeMark()
    const cached = listCache.get(key)
    if (
      cached !== undefined &&
      cached.store === store &&
      cached.zone === zone &&
      cached.mark === mark &&
      now - cached.at < INBOX_CACHE_MS &&
      now >= cached.at
    ) {
      return cached.body
    }
    const body = await listAnswer(match, store, zone, now, config)
    if (body.status === 200) listCache.set(key, { store, zone, mark, at: now, body })
    else listCache.delete(key)
    return body
  }

  /** How long the newest ten finished reviews of the last week took, oldest first; those with no known end are left out. */
  const recentTook = (store: ApiStore, now: number): number[] => {
    const since = now - RECENT_TOOK_DAYS * DAY_MS
    const newest = attemptsOf(attemptsStartingFrom(store.listUsage(since - DAY_MS), since))
      .filter((a) => a.outcome === 'done')
      .sort((a, b) => b.at - a.at)
      .slice(0, RECENT_TOOK_ROWS)
    const figuresOf = figuresFrom(store.listReviewRuns(newest.map((a) => a.jobId)), now)
    return newest
      .reverse()
      .map((a) => figuresOf(a.jobId, a.at).tookMs)
      .filter((ms) => ms !== null)
  }

  /** The attempts as the page lists them, each with the clock time it took. */
  const attemptRows = (store: ApiStore, attempts: readonly UsageAttempt[], now: number) => {
    const runs = store.listReviewRuns(attempts.map((a) => a.jobId))
    const figuresOf = figuresFrom(runs, now)
    const titles = new Map(runs.jobs.map((job) => [job.id, job.title]))
    return attempts.map((attempt) => {
      const title = titles.get(attempt.jobId)
      return {
        ...usageAttemptDocument(attempt),
        ...(title === undefined ? {} : { title: shownTitle(title) }),
        tookMs: figuresOf(attempt.jobId, attempt.at).tookMs,
      }
    })
  }

  const read = async (path: string): Promise<LocalApiResponse> => {
    const { config, store } = deps.read()
    const now = deps.clock.now()
    const zone = config.schedule.timeZone
    switch (path) {
      case '/api/inbox':
        return (await inbox(store, zone, now, config)).body
      case '/api/health':
        return json(
          healthDocument(readHealth(store, await deps.lock.inspect(), zone, now, config.schedule)),
        )
      case '/api/pulse':
        return pulse(store, zone, now, config.schedule)
      case '/api/usage': {
        const since = usageChartStart(now, zone)
        const rows = attemptsStartingFrom(store.listUsage(since - DAY_MS), since)
        const view = usageView(rows, zone, now)
        const extras = usageExtras(rows, zone, now)
        return json({
          windowDays: USAGE_WINDOW_DAYS,
          zone,
          reviews: extras.reviews,
          daily: extras.daily,
          passes: extras.passes,
          reviewBudgetUsd: config.schedule.reviewBudgetUsd,
          truncated: view.attempts.length > USAGE_ATTEMPTS_SHOWN,
          attempts: attemptRows(store, view.attempts.slice(0, USAGE_ATTEMPTS_SHOWN), now),
          totals: {
            today: view.totals.today,
            last7Days: view.totals.last7Days,
            last30Days: view.totals.allTime,
          },
        })
      }
      case '/api/settings':
        return json(settingsDocument(config))
      case '/api/activity': {
        // One row past the cap tells whether older rows were left out.
        const events = store.listEvents(ACTIVITY_ROWS + 1)
        return json({
          zone,
          activity: activityDocument(activityView(events, ACTIVITY_ROWS)),
          truncated: events.length > ACTIVITY_ROWS,
        })
      }
    }
    const list = LISTS_PATH.exec(path)
    if (list !== null) return lists(list, store, zone, now, config)
    const memory = MEMORY_PATH.exec(path)
    if (memory !== null) return memoryAnswer(memory, store, config)
    const pull = PULL_PATH.exec(path)
    if (pull === null) return answer(404, NOT_FOUND)
    const [, owner, name, digits] = pull as unknown as [string, string, string, string]
    const repo = `${owner}/${name}`
    if (!isPlainRepo(repo) || !PULL_NUMBER.test(digits)) return answer(404, NOT_FOUND)
    return pulls(repo.toLowerCase(), Number(digits), store, config, zone, now)
  }

  /** When each note was last given to a review, from the store; null when the store cannot say. */
  const noteUse = (store: ApiStore): Used => {
    try {
      return usedMap(store.listNoteUse())
    } catch {
      return null
    }
  }

  /**
   * The repositories with a notes file, then each repository PRowlet has held a job or pin for that the allow-list
   * accepts and that has no file yet (no notes), by name: the places a first note can be kept from the window.
   */
  const withKnownRepos = (
    withNotes: RepoListing[],
    store: ApiStore,
    config: ProwletConfig,
    used: Used,
  ): RepoListDocument['repositories'] => {
    const listed = new Map(
      withNotes.map((r) => [
        r.repo,
        { notes: r.notes, setAside: r.notes === null ? null : setAsideTotal(r.ids, used) },
      ]),
    )
    let known: string[] = []
    try {
      known = store.listKnownRepos()
    } catch {
      // the notes are still listed
    }
    for (const repo of known) {
      if (!listed.has(repo) && resolveRepo(config.watch, repo).allowed) {
        listed.set(repo, { notes: 0, setAside: used === null ? null : 0 })
      }
    }
    return [...listed]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([repository, figures]) => ({ repository, ...figures }))
  }

  /**
   * The Memory screen's answers: the repositories that have notes, or one repository's notes with the figures
   * `prowlet memory` prints. A notes file or folder that cannot be read is a sentence in the answer, never an error
   * of the page and never a path or an error's text.
   */
  const memoryAnswer = async (
    match: RegExpExecArray,
    store: ApiStore,
    config: ProwletConfig,
  ): Promise<LocalApiResponse> => {
    const [, owner, name] = match as unknown as [string, string | undefined, string | undefined]
    if (owner === undefined || name === undefined) {
      let listed: RepoListDocument
      try {
        listed = {
          repositories: withKnownRepos(await deps.notes.repos(), store, config, noteUse(store)),
          problem: null,
        }
      } catch {
        listed = { repositories: [], problem: NOTES_FOLDER_UNREADABLE }
      }
      return json(listed)
    }
    const text = `${owner}/${name}`
    const repo = isPlainRepo(text) ? repoKey(text) : null
    if (repo === null) return answer(404, NOT_FOUND)
    let opened: Awaited<ReturnType<ApiNotes['list']>>
    try {
      opened = await deps.notes.list(repo)
    } catch {
      return json(unreadableMemoryDocument(repo))
    }
    if (!opened.ok) return json(unreadableMemoryDocument(repo))
    let newest: ReturnType<ApiStore['getLatestRepoMemory']> = null
    try {
      newest = store.getLatestRepoMemory(repo)
    } catch {
      // the files a review read are a courtesy; the notes still show
    }
    return json(memoryDocument(repo, opened.file, noteUse(store), repoFilesDocument(newest)))
  }

  /** One pull request's document, reused for `INBOX_CACHE_MS` while the store's `changeMark()` is unchanged, like the lists. */
  const pulls = async (
    key: string,
    number: number,
    store: ApiStore,
    config: ProwletConfig,
    zone: string,
    now: number,
  ): Promise<LocalApiResponse> => {
    const address = `${key}#${number}`
    const mark = store.changeMark()
    const cached = pullCache.get(address)
    if (
      cached !== undefined &&
      cached.store === store &&
      cached.zone === zone &&
      cached.mark === mark &&
      now - cached.at < INBOX_CACHE_MS &&
      now >= cached.at
    ) {
      return cached.body
    }
    const body = pullAnswer(key, number, store, config, now)
    pullCache.delete(address)
    if (body.status === 200) {
      pullCache.set(address, { store, zone, mark, at: now, body })
      while (pullCache.size > PULL_CACHE_ENTRIES) {
        const oldest = pullCache.keys().next().value
        if (oldest === undefined) break
        pullCache.delete(oldest)
      }
    }
    return body
  }

  const pullAnswer = (
    key: string,
    number: number,
    store: ApiStore,
    config: ProwletConfig,
    now: number,
  ): LocalApiResponse => {
    // This pull request's own rows, one past each cap to tell whether older ones were left out; oldest first.
    const notifications = newestWithCut(
      store.listPullNotifications(key, number, PULL_NOTIFICATION_ROWS + 1),
      PULL_NOTIFICATION_ROWS,
    )
    const events = newestWithCut(
      store.listPullEvents(key, number, PULL_EVENT_ROWS + 1),
      PULL_EVENT_ROWS,
    )
    const jobs = store.listPullJobs(key, number, PULL_JOBS + 1)
    const runs = store.listReviewRuns(jobs.slice(0, PULL_JOBS).map((j) => j.id))
    const view = pullView({
      repo: key,
      number,
      notifications: notifications.rows,
      jobs: jobs.slice(0, PULL_JOBS),
      queue: store.listJobs(['queued', 'reviewing']),
      firstWaits: firstReviewWaits(store, config.watch, now).until,
      outcomes: store.listOutcomes(key, number),
      events: events.rows,
      state: store.getState(),
      now,
      headline: config.notify.headline,
      own: ownModeOf(store, config.watch, key, number),
      places: reviewPlaces(config.schedule),
      figuresOf: figuresFrom(runs, now),
      findings: shownFindings(
        findingsViewOf(
          store.getLatestReviewRecord(key, number),
          holdSettingsOf(config, key),
          store.listDismissals(key, number),
          config.publishing.foldDuplicates,
          store.liveChangeRequest(key, number)?.findingKeys ?? [],
          isOwnPullOf(store, key, number),
        ),
      ),
    })
    const record = store.getLatestReviewRecord(key, number)
    const newestJob = view.jobs[0]
    const author = jobs.find((j) => j.id === newestJob?.id)?.author ?? null
    const outcomes = store.listOutcomes(key, number)
    const newestOutcome = outcomes[outcomes.length - 1]
    const waiting = waitingDraft(outcomes)
    const detail = pullDetail({
      record,
      usage: record === null ? [] : store.listJobUsage(record.jobId),
      holding: (view.findings?.holding ?? []).map((f) => ({
        id: f.id,
        key: f.key,
        storedIds: f.storedIds,
        dismissed: f.dismissed !== null,
      })),
      foldDuplicates: config.publishing.foldDuplicates,
      dismissals: store.listDismissals(key, number),
    })
    const story = pullStory(
      view,
      detail,
      seenOf(
        view,
        store.pullSince(key, number, record?.jobId ?? null),
        newestOutcome,
        config.rereview.onNewCommits,
        record !== null && store.isApprovalSettled(record.jobId),
      ),
    )
    // a newer review dropped because the pull request ended leaves the kept one to speak, so the times are its own;
    // one that still runs speaks for itself
    const keptSpeaks =
      view.review === null &&
      newestJob?.state === 'dropped' &&
      story.ended !== null &&
      record !== null
    return json({
      ...pullDocument(view),
      author: author === null ? null : cleanText(author, LIST_AUTHOR_MAX),
      request: requestStateOf(store.newestChangeRequest(key, number)),
      detail,
      course: courseOf(runs, keptSpeaks ? record.jobId : newestJob?.id),
      // only the page of a running review shows how long the others took, so only it reads them
      ...(newestJob?.state === 'reviewing' ? { recentTookMs: recentTook(store, now) } : {}),
      story,
      draft:
        waiting === null
          ? null
          : { reviewId: waiting.reviewId, headSha: waiting.headSha, jobId: waiting.jobId },
      truncated: notifications.cut || events.cut || jobs.length > PULL_JOBS,
    })
  }

  /** Whether the store knows this pull request: a job, an outcome or an item waiting on the owner. */
  const knownPull = (store: ApiStore, repo: string, number: number): boolean =>
    store.listPullJobs(repo, number, 1).length > 0 ||
    store.listOutcomes(repo, number).length > 0 ||
    store
      .listInboxCandidates(INBOX_CANDIDATE_LIMIT)
      .some((n) => n.repo === repo && n.number === number)

  // One action at a time, so two clicks never run a command on top of each other.
  let actionQueue: Promise<unknown> = Promise.resolve()
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const turn = actionQueue.then(work, work)
    actionQueue = turn.catch(() => undefined)
    return turn
  }

  // Each window's question that has not ended, by when the window signed in: its turn id, or null while it is being
  // stored. Kept in memory: a restart forgets it, and the store's rule of one question for each pull request still holds.
  const pendingAsks = new Map<number, number | null>()
  const forgetEndedAsks = (store: ApiStore): void => {
    if (pendingAsks.size === 0) return
    const live = new Set(store.listPendingTurns().map((turn) => turn.id))
    for (const [window, turn] of pendingAsks) {
      if (turn !== null && !live.has(turn)) pendingAsks.delete(window)
    }
  }

  /** The pull request a path names, as the store keys it; null when the path is not a plain one. */
  const pullOf = (match: RegExpExecArray): { repo: string; number: number } | null => {
    const [, owner, name, digits] = match as unknown as [string, string, string, string]
    const repo = `${owner}/${name}`
    if (!isPlainRepo(repo) || !PULL_NUMBER.test(digits)) return null
    return { repo: repo.toLowerCase(), number: Number(digits) }
  }

  /**
   * Stores a question. The guards have passed before the body is read, at this route's own larger size. A window with a
   * question pending is refused here; the store's unique index refuses a second one for a pull request. It does not wait
   * in the actions' queue: storing a question is one row, and a long command must not hold it.
   */
  const askAction = async (
    request: LocalApiRequest,
    match: RegExpExecArray,
  ): Promise<LocalApiResponse> => {
    const pull = pullOf(match)
    if (pull === null) return answer(404, NOT_FOUND)
    const body = await readJson(request, MAX_ASK_BODY_BYTES)
    if (isAnswer(body)) return body
    const { question } = body
    if (
      Object.keys(body).length !== 1 ||
      typeof question !== 'string' ||
      question === '' ||
      [...question].length > MAX_QUESTION_CHARS
    ) {
      return answer(400, BAD_REQUEST)
    }
    const { store } = deps.read()
    if (!knownPull(store, pull.repo, pull.number)) return answer(404, NOT_FOUND)
    const window = signedInAt(sessionCookie(request.cookie) as string)
    forgetEndedAsks(store)
    if (pendingAsks.has(window)) return answer(409, ASK_BUSY)
    // Held before the first wait, so two requests of one window cannot both pass.
    pendingAsks.set(window, null)
    let result: AskActionResult
    try {
      result = await deps.actions.ask(pull.repo, pull.number, question)
    } catch (error) {
      pendingAsks.delete(window)
      throw error
    }
    if (result.kind === 'asked') {
      pendingAsks.set(window, result.turn)
      return answer(202, JSON.stringify({ turn: result.turn }))
    }
    pendingAsks.delete(window)
    switch (result.kind) {
      case 'busy':
        return answer(409, ASK_BUSY)
      case 'day_limit':
        return answer(429, ASK_DAY_LIMIT)
      case 'not_allowed':
        return answer(422, ASK_NOT_ALLOWED)
      case 'not_reviewed':
        return answer(422, ASK_NOT_REVIEWED)
      case 'empty':
        return answer(400, BAD_REQUEST)
      case 'failed':
        return answer(500, FAILED)
    }
  }

  /** Cancels the pull request's pending question; outside the actions' queue, like the question itself. */
  const cancelAction = async (
    request: LocalApiRequest,
    match: RegExpExecArray,
  ): Promise<LocalApiResponse> => {
    const pull = pullOf(match)
    if (pull === null) return answer(404, NOT_FOUND)
    const body = await readJson(request)
    if (isAnswer(body)) return body
    const { turn, ...rest } = body
    if (
      Object.keys(rest).length > 0 ||
      (turn !== undefined && !(Number.isSafeInteger(turn) && (turn as number) > 0))
    ) {
      return answer(400, BAD_REQUEST)
    }
    if (!knownPull(deps.read().store, pull.repo, pull.number)) return answer(404, NOT_FOUND)
    const result = await deps.actions.cancelAsk(pull.repo, pull.number, turn as number | undefined)
    if (result === 'failed') return answer(500, FAILED)
    return result === 'nothing_pending' ? answer(404, NOT_FOUND) : answer(200, CANCELLED)
  }

  /** A page of a pull request's questions, the newest last. The store keeps a page under the response cap. */
  const askRead = (match: RegExpExecArray, target: string): LocalApiResponse => {
    const pull = pullOf(match)
    if (pull === null) return answer(404, NOT_FOUND)
    const given = new URLSearchParams(target.slice(pathOf(target).length)).getAll('before')
    const [text] = given
    if (given.length > 1 || (text !== undefined && !TURN_ID.test(text))) {
      return answer(400, BAD_REQUEST)
    }
    const before = text === undefined ? null : Number(text)
    if (before !== null && !Number.isSafeInteger(before)) return answer(400, BAD_REQUEST)
    const { config, store } = deps.read()
    const shown = {
      zone: config.schedule.timeZone,
      now: deps.clock.now(),
      askMs: config.timeouts.askMs,
    }
    const page = store.listTurns(pull.repo, pull.number, before, ASK_TURNS_SHOWN)
    return json({
      turns: [...page.turns].reverse().map((turn) => apiTurn(turn, shown)),
      running: store
        .listPendingTurns()
        .some((turn) => turn.repo === pull.repo && turn.number === pull.number),
      truncated: page.truncated,
      before: page.before,
    })
  }

  /** An action: the guards the session check leaves, then the command. The path says which; only a question, a finding and a note carry anything in the body. */
  const act = async (request: LocalApiRequest, path: string): Promise<LocalApiResponse> => {
    if (request.method !== 'POST') return answer(405, NOT_ALLOWED)
    // A program sends no Sec-Fetch-Site; a page always does, and an action is only ever the page's own request.
    if (request.secFetchSite !== 'same-origin') return refuse('site')
    if (!JSON_TYPE.test(request.contentType ?? '')) return refuse('type')
    const asking = ASK_PATH.exec(path)
    if (asking !== null) return askAction(request, asking)
    const cancelling = ASK_CANCEL_PATH.exec(path)
    if (cancelling !== null) return cancelAction(request, cancelling)
    if (FINDING_PATHS.has(path)) return findingAction(request, path)
    if (MEMORY_WRITE_PATHS.has(path)) return memoryAction(request, path)
    let run: () => Promise<ActionResult>
    let pull: { repo: string; number: number } | null = null
    if (path === PAUSE_PATH) run = () => deps.actions.pause()
    else if (path === RESUME_PATH) run = () => deps.actions.resume()
    else {
      const match = ACTION_PATH.exec(path)
      if (match === null) return answer(404, NOT_FOUND)
      const [, which, owner, name, digits] = match as unknown as [
        string,
        string,
        string,
        string,
        string,
      ]
      const repo = `${owner}/${name}`
      if (!isPlainRepo(repo) || !PULL_NUMBER.test(digits)) return answer(404, NOT_FOUND)
      const found = { repo: repo.toLowerCase(), number: Number(digits) }
      pull = found
      run =
        which === 'dismiss'
          ? () => deps.actions.dismiss(found.repo, found.number)
          : which === 'post-draft'
            ? () => deps.actions.postDraft(found.repo, found.number)
            : () => deps.actions.reviewAgain(found.repo, found.number)
    }
    const body = await readJson(request)
    if (isAnswer(body)) return body
    if (Object.keys(body).length > 0) return answer(400, BAD_REQUEST)
    if (pull !== null && !knownPull(deps.read().store, pull.repo, pull.number)) {
      return answer(404, NOT_FOUND)
    }
    return carryOut(run)
  }

  /** Runs an action in its turn and answers with its own sentence; a command that failed is a 422. */
  const carryOut = async (run: () => Promise<ActionResult>): Promise<LocalApiResponse> => {
    const result = await inTurn(run)
    inboxCache = null
    pulseCache = null
    listCache.clear()
    pullCache.clear()
    const ok = result.exit === 0
    const reply = json({ ok, result: ok ? 'done' : 'failed', message: result.message })
    return ok ? reply : { ...reply, status: reply.status === 200 ? 422 : reply.status }
  }

  /**
   * Dismisses a finding or undoes it. The body names the pull request, the finding and, to dismiss, the reason; each
   * field is checked here and nothing else may be in it. The pull request must be one the store knows.
   */
  const findingAction = async (
    request: LocalApiRequest,
    path: string,
  ): Promise<LocalApiResponse> => {
    const body = await readJson(request, MAX_FINDING_BODY_BYTES)
    if (isAnswer(body)) return body
    const dismiss = path === '/api/findings/dismiss'
    const allowed = dismiss
      ? ['repository', 'number', 'id', 'head', 'ref', 'reason', 'includeSameTitle', 'remember']
      : ['repository', 'number', 'id', 'head', 'ref']
    if (Object.keys(body).some((key) => !allowed.includes(key))) return answer(400, BAD_REQUEST)
    const { repository, number, id, head, ref, reason, includeSameTitle, remember } = body
    if (typeof repository !== 'string' || !isPlainRepo(repository)) return answer(400, BAD_REQUEST)
    if (typeof number !== 'number' || !PULL_NUMBER.test(String(number))) {
      return answer(400, BAD_REQUEST)
    }
    if (typeof id !== 'string' || !isFindingId(id)) return answer(400, BAD_REQUEST)
    if (typeof head !== 'string' || !HEAD_TEXT.test(head)) return answer(400, BAD_REQUEST)
    if (typeof ref !== 'string' || !REF_TEXT.test(ref)) return answer(400, BAD_REQUEST)
    if (dismiss && (typeof reason !== 'string' || reason.length > MAX_REASON_CHARS)) {
      return answer(400, BAD_REQUEST)
    }
    if (includeSameTitle !== undefined && typeof includeSameTitle !== 'boolean') {
      return answer(400, BAD_REQUEST)
    }
    if (remember !== undefined && typeof remember !== 'boolean') return answer(400, BAD_REQUEST)
    const repo = repository.toLowerCase()
    if (!knownPull(deps.read().store, repo, number)) return answer(404, NOT_FOUND)
    return carryOut(() =>
      dismiss
        ? deps.actions.dismissFinding(
            repo,
            number,
            id,
            reason as string,
            { head, ref },
            includeSameTitle === true,
            remember === true,
          )
        : deps.actions.undismissFinding(repo, number, id, { head, ref }),
    )
  }

  /** Whether a note may be kept for this repository from the window: the notes folder has a file for it, or the store knows it. */
  const repoKnownForNotes = async (repo: string): Promise<boolean> => {
    if (deps.read().store.knowsRepo(repo)) return true
    try {
      return (await deps.notes.repos()).some((r) => r.repo === repo)
    } catch {
      return false
    }
  }

  /**
   * Keeps a note or removes one. The add names the repository and the text, the removal the note's id; each key is
   * required and nothing else may be in the body. Whether the repository is on the allow-list, and everything about the
   * text, is the command's to decide, and its sentence comes back whole.
   */
  const memoryAction = async (
    request: LocalApiRequest,
    path: string,
  ): Promise<LocalApiResponse> => {
    const adding = path === MEMORY_REMEMBER_PATH
    const body = await readJson(request, adding ? MAX_FINDING_BODY_BYTES : MAX_SESSION_BODY_BYTES)
    if (isAnswer(body)) return body
    const keys = adding ? ['repository', 'text'] : ['id']
    const given = Object.keys(body)
    if (given.length !== keys.length || given.some((key) => !keys.includes(key))) {
      return answer(400, BAD_REQUEST)
    }
    if (!adding) {
      const { id } = body
      if (typeof id !== 'string' || !NOTE_ID_PATTERN.test(id)) return answer(400, BAD_REQUEST)
      return carryOut(() => deps.actions.removeNote(id))
    }
    const { repository, text } = body
    if (typeof repository !== 'string' || !isPlainRepo(repository)) return answer(400, BAD_REQUEST)
    if (typeof text !== 'string' || text.length > MAX_NOTE_TEXT_CHARS)
      return answer(400, BAD_REQUEST)
    const repo = repoKey(repository)
    if (repo === null) return answer(400, BAD_REQUEST)
    if (!(await repoKnownForNotes(repo))) return answer(404, NOT_FOUND)
    return carryOut(() => deps.actions.rememberNote(repo, text))
  }

  return async (request) => {
    try {
      const kind = guardRefusal(request)
      if (kind !== null) {
        const refused = refuse(kind)
        // still refused, with the same status: only what the person reads differs
        return kind === 'host' && isLocalhostPage(request)
          ? { ...refused, body: LOCALHOST_PAGE, contentType: HTML, headers: PAGE_HEADERS }
          : refused
      }
      const path = pathOf(request.target)
      if (path === OPEN_PATH || path === '/api/proof' || path === '/api/code') {
        if (request.method !== 'POST') return answer(405, NOT_ALLOWED)
        if (path === OPEN_PATH) return await open(request)
        return path === '/api/proof' ? await proof(request) : await mintCode(request)
      }
      if (!path.startsWith('/api/')) {
        return request.method === 'GET'
          ? page(path)
          : PAGE_ROUTES.has(path)
            ? answer(405, NOT_ALLOWED)
            : answer(404, NOT_FOUND)
      }
      const cookie = sessionCookie(request.cookie)
      const key = await currentToken()
      const now = deps.clock.now()
      const issuedAt = cookie === undefined ? null : sessionIssuedAt(cookie, key, now)
      if (issuedAt === null) return refuse('cookie')
      const asked = request.method === 'GET' ? ASK_PATH.exec(path) : null
      const result =
        asked !== null
          ? askRead(asked, request.target)
          : path === PAUSE_PATH ||
              path === RESUME_PATH ||
              ACTION_PATH.test(path) ||
              FINDING_PATHS.has(path) ||
              MEMORY_WRITE_PATHS.has(path) ||
              ASK_PATH.test(path) ||
              ASK_CANCEL_PATH.test(path)
            ? await act(request, path)
            : request.method !== 'GET'
              ? answer(405, NOT_ALLOWED)
              : await read(path)
      // A window in use renews its cookie; the browser stores it without any script.
      if (now - issuedAt <= SESSION_SLIDE_MS) return result
      const renewed = signedSession(key, `${now}.${signedInAt(cookie as string)}`)
      return { ...result, setCookie: sessionHeader(renewed) }
    } catch {
      return answer(500, FAILED)
    }
  }
}

/** What to run to make a changed `[window] enabled` take effect: the service reads that setting only when it starts. */
export const WINDOW_RESTART = 'restart with `prowlet restart` to apply'

/** What the window says about a state folder that is not the owner's alone: the one rule, with the fix for that folder. */
export const privateFolderSentence = (folder: string): string =>
  `the state folder ${folder} must belong to you with no access for others; run \`chmod 700 ${folder}\``

/**
 * What `status` and `doctor` say of the window; null when there is nothing to report or the status is not the lock
 * holder's. `enabled` is `[window] enabled` as config.toml says now, which may differ from what the running service
 * started with.
 */
export function windowSentence(
  status: WatchState['windowStatus'],
  holderPid: number | null,
  enabled = true,
): string | null {
  // Only the process that holds the lock now can be serving; a status left by a killed service is not shown.
  if (status === null || status === undefined || holderPid === null || status.pid !== holderPid) {
    return null
  }
  if (status.error === 'off') {
    return enabled
      ? `window off (switched off when the service started); ${WINDOW_RESTART}`
      : 'window off ([window] enabled = false)'
  }
  // The service reads the setting only at start: a window that is up, or failed, while config.toml now says off
  // is told how to apply it.
  const restart = enabled ? '' : `; config.toml now has [window] enabled = false: ${WINDOW_RESTART}`
  if (status.error === null) return `local API on 127.0.0.1:${status.port}${restart}`
  if (status.error === 'no_page') return `window unavailable: page files missing${restart}`
  return status.error === 'in_use'
    ? `window unavailable: port ${status.port} in use; set window.port${restart}`
    : `window unavailable: could not start on port ${status.port}; the service log says why${restart}`
}
