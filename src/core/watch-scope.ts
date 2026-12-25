// Which repositories PRowlet watches, and the per-repository settings. The default watches
// nothing: a person turns repositories on by listing them, or chooses "every repository where my
// review is requested" on purpose. Settings are a typed shape so later features (approval) add a
// field rather than a new mechanism.

import { DEFAULT_REQUEST_LEVELS, REQUEST_LEVEL_VALUES } from './changeRequest.js'
import type { RequestLevel, RequestLevels } from './changeRequest.js'
import type { RepoKey } from './watch-types.js'

/** How long a new pull request's head must stand still before its first review starts, unless `first_review_wait_minutes` says otherwise. */
export const DEFAULT_FIRST_REVIEW_WAIT_MINUTES = 5
/** The longest `first_review_wait_minutes`: also the ceiling on any first review's wait, counted from when PRowlet first saw the pull request. */
export const MAX_FIRST_REVIEW_WAIT_MINUTES = 30

/** What PRowlet does with a finished review: leave a private draft, or post a Comment review. */
export type PublishMode = 'post' | 'draft'

/** What PRowlet does with the owner's own pull requests: nothing, a review only the owner sees, or a posted Comment. */
export type OwnPullRequests = 'off' | 'private' | 'post'

const OWN_PULL_REQUESTS: readonly OwnPullRequests[] = ['off', 'private', 'post']

/** Which refuted findings hold an approval: only those a lens reported (the default), or every one. */
export type RefutedHolds = 'lens' | 'all'

/**
 * How much a review may still carry and be approved: `strict` approves only when nothing above a nit survives,
 * `balanced` (the default) also approves with comments when only minors that can follow the merge remain, `lenient` with any number of them.
 */
export type ApprovalMode = 'strict' | 'balanced' | 'lenient'

/** What a pull request that changes sensitive files, or files that are neither source nor docs, gets: a posted review (the default) or a hand-over to the owner. */
export type FilesHandling = 'post' | 'hold'

/** When the one top-up pass (which opens the changed files the lenses left unread) runs. */
export type TopupMode = 'for_approval' | 'always' | 'never'

/** Per-repository settings. Approval stays off until a repository's own entry turns it on; posting too. */
export type RepoSettings = {
  /** Review requests made to one of the owner's teams count (the owner's own requests always do). */
  teams: boolean
  approve: boolean
  /**
   * The owner accepts an approval on a base branch that does not dismiss approvals on new commits (or whose
   * rule could not be read). Without it, such a repository never gets an approval.
   */
  acceptStaleApproval: boolean
  /** Another reviewer's standing request for changes keeps PRowlet from approving. On unless turned off. */
  holdForOthers: boolean
  /** `post` submits a Comment review under the owner's name; `draft` (the default) leaves a private draft. */
  publish: PublishMode
  /**
   * An approval needs every required changed file read in full. When false, a review that could approve does so
   * whatever it opened. The default is true.
   */
  approveRequiresFullRead: boolean
  /**
   * A finding the verifier or the tie-break lowered to a nit is one more nit: it is listed and the review may approve.
   * When true it holds an approval back instead. The default is false.
   */
  loweredHoldsApproval: boolean
  /**
   * A review in which one of the owner's notes set a finding aside never approves while this is true (the default):
   * when nothing else stands between it and an approval, the owner is told the pull request needs him and nothing is
   * posted; anything else decides as it would without notes. When false, such a review may approve when every other
   * gate passes, and what is written to GitHub says how many findings a note set aside.
   */
  noteAsideHoldsApproval: boolean
  /**
   * Which findings the verifier refuted keep an approval back: `lens` (the default) only those a lens reported,
   * `all` also the trace pass's candidates. A finding the verifier was unsure of always holds.
   */
  refutedHoldsApproval: RefutedHolds
  /**
   * What an approval allows beside the review's findings: `strict` only nits, `balanced` (the default) any number of
   * minors that need not be fixed before merging (and nothing more serious), `lenient` any number of minors.
   */
  approvalMode: ApprovalMode
  /**
   * A pull request that changes sensitive files (workflows, dependencies, ownership and settings, review
   * instructions, migrations, secrets, infrastructure, files that run code by themselves): `post` (the default) reviews and posts it like any other but
   * never approves it, `hold` hands it to the owner instead.
   */
  sensitiveFiles: FilesHandling
  /**
   * A pull request that changes a file that is neither source nor docs: `post` (the default) reviews and posts it like
   * any other, `hold` always hands it to the owner (with a draft when the review has findings).
   */
  unusualFiles: FilesHandling
  /**
   * `for_approval` runs the top-up pass only when the review could otherwise approve; `always` runs it whenever
   * a file is unread; `never` skips it.
   */
  topup: TopupMode
  /**
   * Whether a review whose only unread files are ordinary documentation or test files may run one small pass that opens
   * them before the full-read guard decides (default true). Moot while `approveRequiresFullRead` is false.
   */
  readDocsAndTests: boolean
  /**
   * Whole minutes (0 to 30) the head of a pull request must have stood still before its first review starts; 0 starts
   * at once. A review the owner asks for and a follow-up never use it.
   */
  firstReviewWaitMinutes: number
  /**
   * The repository may ask for changes on a pull request it finds a serious confirmed problem in. Off unless the
   * repository's own entry turns it on, and then only with `publish = "post"` in the same entry.
   */
  requestChanges: boolean
  /** The lowest severity of each kind of finding that may ask for changes, or `never`. Read only when `requestChanges` is true. */
  requestLevels: RequestLevels
  /** This entry's `own_pull_requests`; absent means what `[watch]` says. Read it through `ownPullRequestsFor`. */
  ownPullRequests?: OwnPullRequests
}

/** What `config.toml` says now about one repository, for the last look before a write and for the head-move pass. */
export type PostSettings = {
  publish: PublishMode
  /** The repository's `approve = true`. */
  approve: boolean
  /** The repository's `accept_stale_approval = true`. */
  acceptStaleApproval: boolean
  /** The repository's `hold_for_others` (true unless turned off). */
  holdForOthers: boolean
  /** The repository's `approve_requires_full_read` (default true). */
  approveRequiresFullRead: boolean
  /** The repository's `lowered_holds_approval`: default false: a finding lowered to a nit is one more nit; true makes it hold an approval (read again for a held approval). */
  loweredHoldsApproval: boolean
  /** The repository's `note_aside_holds_approval` (default true): a held approval whose review set a finding aside by a note ends while it is true. */
  noteAsideHoldsApproval: boolean
  /** The repository's `refuted_holds_approval`. */
  refutedHoldsApproval: RefutedHolds
  /** The repository's `approval_mode` (default `balanced`): what a held approval that lists minors is decided on again. */
  approvalMode: ApprovalMode
  /** The repository's `request_changes` (default false). */
  requestChanges: boolean
  /** The repository's three request levels (see `RepoSettings`). */
  requestLevels: RequestLevels
  skipLabels: readonly string[]
  skipAuthors: readonly string[]
  /** `own_pull_requests` for the repository (`ownPullRequestsFor`); absent counts as not `post`. */
  ownPullRequests?: OwnPullRequests
}

export const DEFAULT_REPO_SETTINGS: RepoSettings = {
  teams: true,
  approve: false,
  acceptStaleApproval: false,
  holdForOthers: true,
  publish: 'draft',
  approveRequiresFullRead: true,
  loweredHoldsApproval: false,
  noteAsideHoldsApproval: true,
  refutedHoldsApproval: 'lens',
  approvalMode: 'balanced',
  sensitiveFiles: 'post',
  unusualFiles: 'post',
  topup: 'for_approval',
  readDocsAndTests: true,
  firstReviewWaitMinutes: DEFAULT_FIRST_REVIEW_WAIT_MINUTES,
  requestChanges: false,
  requestLevels: DEFAULT_REQUEST_LEVELS,
}

export const NO_AI_REVIEW_LABEL = 'no-ai-review'

export type WatchConfig = {
  /** `list`: only the repositories named in `repos`. `all`: every repository where review is requested. */
  allow: 'list' | 'all'
  /** Lower-case patterns, `owner/name` or `owner/*`, with the settings they override. */
  repos: readonly { pattern: string; settings: Partial<RepoSettings> }[]
  skipLabels: readonly string[]
  skipAuthors: readonly string[]
  safetyNetMinutes: number
  /** `[watch] own_pull_requests`; absent means `off`. */
  ownPullRequests?: OwnPullRequests
}

export const DEFAULT_WATCH_CONFIG: WatchConfig = {
  allow: 'list',
  repos: [],
  skipLabels: [NO_AI_REVIEW_LABEL],
  skipAuthors: [],
  safetyNetMinutes: 5,
}

export const PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?:\*|[A-Za-z0-9._-]{1,100})$/
const KNOWN = {
  top: ['watch', 'repos', 'skip'],
  watch: ['allow', 'safety_net_search_minutes', 'own_pull_requests'],
  repo: [
    'teams',
    'approve',
    'accept_stale_approval',
    'hold_for_others',
    'approve_requires_full_read',
    'lowered_holds_approval',
    'note_aside_holds_approval',
    'refuted_holds_approval',
    'approval_mode',
    'sensitive_files',
    'unusual_files',
    'publish',
    'topup',
    'read_docs_and_tests',
    'first_review_wait_minutes',
    'request_changes',
    'request_changes_security',
    'request_changes_intent',
    'request_changes_other',
    'own_pull_requests',
  ],
  skip: ['labels', 'authors'],
}

export type ConfigResult = { ok: true; config: WatchConfig } | { ok: false; error: string }

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function unknownKey(o: Record<string, unknown>, known: readonly string[]): string | undefined {
  return Object.keys(o).find((k) => !known.includes(k))
}

function stringList(v: unknown): string[] | null {
  return Array.isArray(v) && v.every((x) => typeof x === 'string' && x.trim() !== '')
    ? (v as string[])
    : null
}

const asOwnPullRequests = (value: unknown): OwnPullRequests | undefined =>
  OWN_PULL_REQUESTS.find((known) => known === value)

const ownPullRequestsError = (key: string): string => `'${key}' must be "off", "private" or "post"`

const REQUEST_LEVEL_KEYS = [
  ['request_changes_security', 'security'],
  ['request_changes_intent', 'intent'],
  ['request_changes_other', 'other'],
] as const

/**
 * The request-changes settings of one repository entry, or the sentence that refuses them. Requesting is a choice for
 * one named repository that posts, so an owner/* entry may only say `request_changes = false`; a level below major
 * is never allowed (`never` is how a kind is switched off). Level keys with `request_changes` off are accepted and
 * unused, so the owner can switch off and keep the levels.
 */
function readRequestSettings(
  pattern: string,
  value: Record<string, unknown>,
  posts: boolean,
): Partial<RepoSettings> | string {
  const wildcard = pattern.endsWith('/*')
  const out: Partial<RepoSettings> = {}
  const flag = value['request_changes']
  if (flag !== undefined) {
    if (wildcard && flag === true) {
      return `'repos.${pattern}.request_changes' is not allowed on an owner/* entry: requesting changes is a choice for one named repository`
    }
    if (typeof flag !== 'boolean') return `'repos.${pattern}.request_changes' must be true or false`
    if (flag && !posts) {
      return `'repos.${pattern}.request_changes' = true needs publish = "post" in the same entry`
    }
    out.requestChanges = flag
  }
  const levels: RequestLevels = { ...DEFAULT_REQUEST_LEVELS }
  let any = false
  for (const [key, kind] of REQUEST_LEVEL_KEYS) {
    const level = value[key]
    if (level === undefined) continue
    if (wildcard) {
      return `'repos.${pattern}.${key}' is not allowed on an owner/* entry: requesting changes is a choice for one named repository`
    }
    const known = REQUEST_LEVEL_VALUES.find((candidate) => candidate === level)
    if (known === undefined) {
      return `'repos.${pattern}.${key}' must be "major", "blocker" or "never": a level below major is not allowed`
    }
    levels[kind] = known satisfies RequestLevel
    any = true
  }
  if (any) out.requestLevels = levels
  return out
}

/**
 * Reads the watching part of the parsed configuration file:
 *
 *   { watch: { allow: 'all', safety_net_search_minutes: 5 },
 *     repos: { 'acme/api': { teams: false }, 'acme/*': {} },
 *     skip: { labels: ['wip'], authors: ['renovate[bot]'] } }
 *
 * Anything it does not understand is an error, never a guess: an allow-list that is read wrongly
 * could watch repositories nobody chose.
 */
export function parseWatchConfig(raw: unknown): ConfigResult {
  const fail = (error: string): ConfigResult => ({ ok: false, error })
  if (raw === undefined) return { ok: true, config: DEFAULT_WATCH_CONFIG }
  if (!isObject(raw)) return fail('the configuration must be a table')
  const extra = unknownKey(raw, KNOWN.top)
  if (extra !== undefined) return fail(`unknown setting '${extra}'`)

  let allow: WatchConfig['allow'] = 'list'
  let safetyNetMinutes = DEFAULT_WATCH_CONFIG.safetyNetMinutes
  let ownPullRequests: OwnPullRequests | undefined
  const watch = raw['watch']
  if (watch !== undefined) {
    if (!isObject(watch)) return fail("'watch' must be a table")
    const bad = unknownKey(watch, KNOWN.watch)
    if (bad !== undefined) return fail(`unknown setting 'watch.${bad}'`)
    const a = watch['allow']
    if (a !== undefined) {
      if (a !== 'list' && a !== 'all') return fail('\'watch.allow\' must be "list" or "all"')
      allow = a
    }
    const m = watch['safety_net_search_minutes']
    if (m !== undefined) {
      if (typeof m !== 'number' || !Number.isInteger(m) || m < 1) {
        return fail(
          "'watch.safety_net_search_minutes' must be a whole number of minutes, 1 or more",
        )
      }
      safetyNetMinutes = m
    }
    const own = watch['own_pull_requests']
    if (own !== undefined) {
      ownPullRequests = asOwnPullRequests(own)
      if (ownPullRequests === undefined) {
        return fail(ownPullRequestsError('watch.own_pull_requests'))
      }
    }
  }

  const repos: WatchConfig['repos'][number][] = []
  const rawRepos = raw['repos']
  if (rawRepos !== undefined) {
    if (!isObject(rawRepos)) return fail("'repos' must be a table")
    const seen = new Set<string>()
    for (const [pattern, value] of Object.entries(rawRepos)) {
      if (!PATTERN.test(pattern)) {
        return fail(`'${pattern}' is not a repository: write owner/name or owner/*`)
      }
      // Repository names ignore case, so two entries that differ only in case would name one repository twice.
      if (seen.has(pattern.toLowerCase())) {
        return fail(`'${pattern}' is listed twice: repository names ignore case`)
      }
      seen.add(pattern.toLowerCase())
      if (!isObject(value)) return fail(`'repos.${pattern}' must be a table`)
      const bad = unknownKey(value, KNOWN.repo)
      if (bad !== undefined) return fail(`unknown setting 'repos.${pattern}.${bad}'`)
      const settings: Partial<RepoSettings> = {}
      const switches = [
        ['teams', 'teams'],
        ['approve', 'approve'],
        ['accept_stale_approval', 'acceptStaleApproval'],
        ['hold_for_others', 'holdForOthers'],
        ['approve_requires_full_read', 'approveRequiresFullRead'],
        ['lowered_holds_approval', 'loweredHoldsApproval'],
        ['note_aside_holds_approval', 'noteAsideHoldsApproval'],
        ['read_docs_and_tests', 'readDocsAndTests'],
      ] as const
      for (const [key, field] of switches) {
        const v = value[key]
        if (v === undefined) continue
        // Approval is an explicit choice for one repository, never for everything an owner has. Only a looser
        // value is refused on a pattern: a value looser than the default. note_aside_holds_approval = true is its default
        // and is allowed, and so is either value of lowered_holds_approval: true is stricter than its default.
        if (
          pattern.endsWith('/*') &&
          (key === 'accept_stale_approval' ||
            (key === 'approve' && v === true) ||
            (key === 'hold_for_others' && v === false) ||
            (key === 'approve_requires_full_read' && v === false) ||
            (key === 'note_aside_holds_approval' && v === false))
        ) {
          return fail(
            `'repos.${pattern}.${key}' is not allowed on an owner/* entry: approval is a choice for one named repository`,
          )
        }
        if (typeof v !== 'boolean') return fail(`'repos.${pattern}.${key}' must be true or false`)
        settings[field] = v
      }
      const publish = value['publish']
      if (publish !== undefined) {
        if (publish !== 'post' && publish !== 'draft') {
          return fail(`'repos.${pattern}.publish' must be "post" or "draft"`)
        }
        settings.publish = publish
      }
      const requestChanges = readRequestSettings(pattern, value, settings.publish === 'post')
      if (typeof requestChanges === 'string') return fail(requestChanges)
      Object.assign(settings, requestChanges)
      const refuted = value['refuted_holds_approval']
      if (refuted !== undefined) {
        // "lens" is the default and "all" the stricter value, so both are allowed on a pattern.
        if (refuted !== 'lens' && refuted !== 'all') {
          return fail(`'repos.${pattern}.refuted_holds_approval' must be "lens" or "all"`)
        }
        settings.refutedHoldsApproval = refuted
      }
      const mode = value['approval_mode']
      if (mode !== undefined) {
        if (mode !== 'strict' && mode !== 'balanced' && mode !== 'lenient') {
          return fail(`'repos.${pattern}.approval_mode' must be "strict", "balanced" or "lenient"`)
        }
        // Like the other approval settings, only the stricter value is allowed on a pattern.
        if (pattern.endsWith('/*') && mode !== 'strict') {
          return fail(
            `'repos.${pattern}.approval_mode' can only be "strict" on an owner/* entry: a looser mode is a choice for one named repository`,
          )
        }
        settings.approvalMode = mode
      }
      for (const [key, field] of [
        ['sensitive_files', 'sensitiveFiles'],
        ['unusual_files', 'unusualFiles'],
      ] as const) {
        const handling = value[key]
        if (handling === undefined) continue
        // "hold" is the stricter value, so both are allowed on a pattern.
        if (handling !== 'post' && handling !== 'hold') {
          return fail(`'repos.${pattern}.${key}' must be "post" or "hold"`)
        }
        settings[field] = handling
      }
      const firstWait = value['first_review_wait_minutes']
      if (firstWait !== undefined) {
        // Waiting longer only delays a review and never widens what PRowlet does, so a pattern may set it.
        if (
          typeof firstWait !== 'number' ||
          !Number.isSafeInteger(firstWait) ||
          firstWait < 0 ||
          firstWait > MAX_FIRST_REVIEW_WAIT_MINUTES
        ) {
          return fail(
            `'repos.${pattern}.first_review_wait_minutes' must be a whole number of minutes from 0 to ${MAX_FIRST_REVIEW_WAIT_MINUTES}`,
          )
        }
        settings.firstReviewWaitMinutes = firstWait
      }
      const topup = value['topup']
      if (topup !== undefined) {
        if (topup !== 'for_approval' && topup !== 'always' && topup !== 'never') {
          return fail(`'repos.${pattern}.topup' must be "for_approval", "always" or "never"`)
        }
        settings.topup = topup
      }
      const own = value['own_pull_requests']
      if (own !== undefined) {
        const known = asOwnPullRequests(own)
        if (known === undefined) {
          return fail(ownPullRequestsError(`repos.${pattern}.own_pull_requests`))
        }
        settings.ownPullRequests = known
      }
      repos.push({ pattern: pattern.toLowerCase(), settings })
    }
  }

  let skipLabels = [...DEFAULT_WATCH_CONFIG.skipLabels]
  let skipAuthors: string[] = []
  const skip = raw['skip']
  if (skip !== undefined) {
    if (!isObject(skip)) return fail("'skip' must be a table")
    const bad = unknownKey(skip, KNOWN.skip)
    if (bad !== undefined) return fail(`unknown setting 'skip.${bad}'`)
    if (skip['labels'] !== undefined) {
      const labels = stringList(skip['labels'])
      if (labels === null) return fail("'skip.labels' must be a list of names")
      skipLabels = [...new Set([...skipLabels, ...labels.map((l) => l.toLowerCase())])]
    }
    if (skip['authors'] !== undefined) {
      const authors = stringList(skip['authors'])
      if (authors === null) return fail("'skip.authors' must be a list of logins")
      skipAuthors = [...new Set(authors.map((a) => a.toLowerCase()))]
    }
  }

  return {
    ok: true,
    config: {
      allow,
      repos,
      skipLabels,
      skipAuthors,
      safetyNetMinutes,
      ...(ownPullRequests === undefined ? {} : { ownPullRequests }),
    },
  }
}

/** True when nothing can ever be watched: no repository is listed and "all" was not chosen. */
export function watchesNothing(config: WatchConfig): boolean {
  return config.allow === 'list' && config.repos.length === 0
}

function matches(pattern: string, repo: RepoKey): boolean {
  if (pattern.endsWith('/*')) return repo.startsWith(pattern.slice(0, -1))
  return pattern === repo
}

/** Whether a repository is watched, and the settings that apply to it (an exact entry beats `owner/*`). */
export function resolveRepo(
  config: WatchConfig,
  repo: RepoKey,
): { allowed: boolean; settings: RepoSettings } {
  const exact = config.repos.find((r) => r.pattern === repo)
  const entry = exact ?? config.repos.find((r) => matches(r.pattern, repo))
  const allowed = config.allow === 'all' || entry !== undefined
  return { allowed, settings: { ...DEFAULT_REPO_SETTINGS, ...(entry?.settings ?? {}) } }
}

/** What applies to the owner's own pull requests in a repository: its entry, then `[watch]`, else `off`; `off` where it is not watched. */
export function ownPullRequestsFor(config: WatchConfig, repo: RepoKey): OwnPullRequests {
  const { allowed, settings } = resolveRepo(config, repo)
  if (!allowed) return 'off'
  return settings.ownPullRequests ?? config.ownPullRequests ?? 'off'
}

/**
 * The place a repository's `own_pull_requests` is counted from: the entry whose settings apply to it, or '*' when it
 * has none; null where the setting is off.
 */
export function ownScopeOf(config: WatchConfig, repo: RepoKey): string | null {
  if (ownPullRequestsFor(config, repo) === 'off') return null
  const entry =
    config.repos.find((r) => r.pattern === repo) ??
    config.repos.find((r) => matches(r.pattern, repo))
  return entry?.pattern ?? '*'
}

/** Every place `own_pull_requests` is on now (see `ownScopeOf`): none means nobody's own pull requests are looked for. */
export function ownScopesOf(config: WatchConfig): string[] {
  const on = (own: OwnPullRequests | undefined): boolean =>
    (own ?? config.ownPullRequests ?? 'off') !== 'off'
  const listed = config.repos.filter((r) => on(r.settings.ownPullRequests)).map((r) => r.pattern)
  return config.allow === 'all' && on(undefined) ? [...listed, '*'] : listed
}

/** Every entry where `own_pull_requests` is off now. */
export function ownOffOf(config: WatchConfig): string[] {
  return config.repos
    .filter((r) => (r.settings.ownPullRequests ?? config.ownPullRequests ?? 'off') === 'off')
    .map((r) => r.pattern)
}

/** At most this many entries that were off are remembered (`ownBackOn`). */
const OWN_BACK_ON_MOST = 100

/**
 * `ownBackOn` after a look at the configuration: an entry that was off and is not any more, changed or removed, turned
 * the key on for its repositories now, whatever older place covers them. A time that no place is older than says
 * nothing and goes. Past the limit the oldest is given to every place instead, which only lists more.
 */
export function ownTimes(
  before: {
    since: Readonly<Record<string, number>>
    off: readonly string[]
    backOn: Readonly<Record<string, number>>
  },
  config: WatchConfig,
  now: number,
): { ownSince: Record<string, number>; ownOff: string[]; ownBackOn: Record<string, number> } {
  const off = ownOffOf(config)
  const scopes = ownScopesOf(config)
  const since = scopes.map((scope): [string, number] => [scope, before.since[scope] ?? now])
  const backOn = { ...before.backOn }
  for (const pattern of before.off) if (!off.includes(pattern)) backOn[pattern] = now
  const kept = Object.entries(backOn)
    .filter(([pattern, at]) => !off.includes(pattern) && since.some(([, from]) => from < at))
    .sort(([, a], [, b]) => b - a)
  const floor = kept[OWN_BACK_ON_MOST]?.[1] ?? 0
  return {
    ownSince: Object.fromEntries(since.map(([scope, from]) => [scope, Math.max(from, floor)])),
    ownOff: off,
    ownBackOn: Object.fromEntries(kept.slice(0, OWN_BACK_ON_MOST)),
  }
}

/**
 * From when the owner's pull requests in a repository queue by themselves: when its place (`ownScopeOf`) turned the key
 * on, or later, when an entry that had it off for this repository stopped doing so. Undefined before the place was seen.
 */
export function ownCountsFrom(
  state: {
    ownSince: Readonly<Record<string, number>>
    ownBackOn: Readonly<Record<string, number>>
  },
  config: WatchConfig,
  repo: RepoKey,
): number | undefined {
  const scope = ownScopeOf(config, repo)
  const since = scope === null ? undefined : state.ownSince[scope]
  if (since === undefined) return undefined
  const named = config.repos.some((r) => r.pattern === repo)
  const again = Object.entries(state.ownBackOn)
    .filter(([pattern]) => pattern === repo || (!named && matches(pattern, repo)))
    .map(([, at]) => at)
  return Math.max(since, ...again)
}

/** The allow-list entry that covers a repository: '*' when everything is watched, null when none does. */
export function scopeOf(config: WatchConfig, repo: RepoKey): string | null {
  if (config.allow === 'all') return '*'
  const entry =
    config.repos.find((r) => r.pattern === repo) ??
    config.repos.find((r) => matches(r.pattern, repo))
  return entry?.pattern ?? null
}

/** Every entry the allow-list has now (see `scopeOf`). */
export function scopesOf(config: WatchConfig): string[] {
  return config.allow === 'all' ? ['*'] : config.repos.map((r) => r.pattern)
}
