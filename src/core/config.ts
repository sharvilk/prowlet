// `config.toml` as typed settings: the watcher's allow-list, the scheduler's settings, the notifier's
// two switches, the size limit of PRowlet's own clone store and the `[limits]` table.
//
//   text ──parseToml──► table tree ──resolveConfig──► { watch, schedule, notify, clones, limits }
//                                            │
//                                            └─ every problem is an issue: the key, its line, a fixed sentence
//
//   [watch]      allow, safety_net_search_minutes, own_pull_requests (also per repository)   (watch-scope.ts)
//   [repos."o/n"] teams, approve, accept_stale_approval, hold_for_others, approve_requires_full_read, publish, topup, read_docs_and_tests, lowered_holds_approval, note_aside_holds_approval, refuted_holds_approval, approval_mode, sensitive_files, unusual_files,
//                request_changes, request_changes_security, request_changes_intent, request_changes_other   (watch-scope.ts; request_changes = true needs publish = "post" in the same exact entry)
//   [skip]       labels, authors                      (watch-scope.ts)
//   [schedule]   max_reviews_per_day, quiet_hours, time_zone, wait_for_interactive,
//                interactive_unknown, reviews_at_once, review_budget_usd, review_model, ask_stream, ask_model,
//                ask_budget_usd   (scheduler.ts)
//   [notify]     macos (true or false), webhook ("" or an address), headline ("reason_first", the default, "needs_you" or
//                "reason_only": what a pull request left for you to review says first)
//   [github]     account (the GitHub login PRowlet is pinned to, as `init` wrote it; required)
//   open_links_with  where a pull request's link opens: a top-level key (openLinks.ts)
//   [window]     enabled (true unless false: false starts no local API), port (the local API the window and the menu bar read; 127.0.0.1 only)
//   [clones]     max_gib (whole GiB the clone store may reach before a new clone is refused; 0 or absent is no limit)
//   [limits]     what holds back a review or a pass, and what bounds a chat question (asks_per_day, ask_*); every key is off until set, except the four with a default there (limits.ts)
//   [timeouts]   how long a pass, a git step or one chat answer (ask_minutes) may take; [retries] how many tries before giving up (giveUp.ts)
//   [review]     trace, trace_model, tiebreak_model: the trace pass and the tie-break pass; effort, trace_effort,
//                tiebreak_effort: how hard each pass works (reviewSettings.ts)
//   [needs_you]  lenses_disagree: a tie-break pass, or none, when the lenses split on the nit line; a split never stops the review (reviewSettings.ts)
//   [publishing] fold_duplicates (post findings the examiner called the same problem as one entry; true) (publishingSettings.ts)
//   [publishing] fold_nits (a posted review lists every nit in one closed section at the end, never inline; true) (publishingSettings.ts)
//   [publishing] nit_detail ("title": place and title; "short": place, title and first sentence; "full": the body; default "title") (publishingSettings.ts)
//   [publishing] footer_style ("full": each pass and why it ran; "names": the names alone; "one_line": the footer's first
//                line only; default "full") (publishingSettings.ts)
//   [publishing] diagrams (a posted finding carries its diagram, when it has one; true) (publishingSettings.ts)
//   [rereview]   keep_review_days (days a closed pull request's review record is kept; 7, or 0 for ever) (retention.ts)
//   [rereview]   on_new_commits (a push to a reviewed pull request brings it back for a follow-up review; true),
//                quiet_minutes (how long the new head must stay the head first; 10, 0 to 1440) (retention.ts)
//
// A string where a switch belongs (`macos = "true"`), a key nobody reads, a table in the wrong place:
// all errors. Nothing here repeats a value in a message. `[github] account` is required: a file without
// it (an empty one included) is refused with one fixed sentence; only `init` reads such a file, to pin it.

import { NO_ACCOUNT_SENTENCE } from './account.js'
import { USER_LOGIN } from './github-parse.js'
import { parseToml } from './toml.js'
import type { TomlTable, TomlValue } from './toml.js'
import {
  RETRY_KEYS,
  TIMEOUT_KEYS,
  describeGiveUp,
  resolveRetries,
  resolveTimeouts,
} from './giveUp.js'
import type { Retries, Timeouts } from './giveUp.js'
import {
  LIMIT_KEYS,
  describeLimits,
  readCount,
  rejectUnknownKeys,
  resolveLimits,
} from './limits.js'
import type { Say } from './limits.js'
import type { Limits } from './limits.js'
import {
  COMMAND_IN_OPEN_FILE,
  DEFAULT_OPEN_LINKS_WITH,
  describeOpenLinksWith,
  parseOpenLinksWith,
} from './openLinks.js'
import type { OpenLinksWith } from './openLinks.js'
import {
  NEEDS_YOU_KEYS,
  REVIEW_KEYS,
  describeReview,
  resolveNeedsYou,
  resolveReview,
} from './reviewSettings.js'
import type { ReviewSettings } from './reviewSettings.js'
import { PUBLISHING_KEYS, describePublishing, resolvePublishing } from './publishingSettings.js'
import type { PublishingSettings } from './publishingSettings.js'
import { REREVIEW_KEYS, describeRereview, resolveRereview } from './retention.js'
import type { RereviewSettings } from './retention.js'
import { describeAskSchedule, resolveScheduleConfig } from './scheduler.js'
import type { ScheduleConfig } from './scheduler.js'
import { checkWebhookUrl } from './webhookPayload.js'
import { DEFAULT_HEADLINE_STYLE, HEADLINE_STYLES } from './notifyEvent.js'
import type { HeadlineStyle } from './notifyEvent.js'
import { DEFAULT_WATCH_CONFIG, parseWatchConfig } from './watch-scope.js'
import type { WatchConfig } from './watch-scope.js'

/** The notifier's settings (the same shape `createNotifier` takes). */
export type NotifySettings = { macos: boolean; webhook: string; headline: HeadlineStyle }

export type ProwletConfig = {
  watch: WatchConfig
  schedule: ScheduleConfig
  notify: NotifySettings
  github: GithubSettings
  clones: CloneSettings
  window: WindowSettings
  /** Where a pull request's link opens (`open_links_with`). */
  openLinksWith: OpenLinksWith
  limits: Limits
  timeouts: Timeouts
  retries: Retries
  review: ReviewSettings
  /** What a posted review lists (`[publishing]`). */
  publishing: PublishingSettings
  /** How long a closed pull request's review record is kept, and whether and when a push brings it back (`[rereview]`). */
  rereview: RereviewSettings
}

/** The GitHub account PRowlet is pinned to. */
export type GithubSettings = { account: string }

/** PRowlet's own clone store: a new clone is refused once the store is this large; null for no limit. */
export type CloneSettings = { maxGib: number | null }

/** The local API's port on 127.0.0.1. */
export type WindowSettings = { enabled: boolean; port: number }

/** The port when `[window] port` is not set: above the well-known ports, below macOS's dynamic range (49152 and up), and not a usual development-server port. */
export const DEFAULT_WINDOW_PORT = 47615
const MIN_WINDOW_PORT = 1024
const MAX_WINDOW_PORT = 65535

export type ConfigIssue = {
  /** The dotted key; null for a problem with the file as a whole. */
  key: string | null
  /** 1-based; absent when the key has no line (a default, or the whole file). */
  line?: number
  message: string
}

export type ConfigResult =
  { ok: true; config: ProwletConfig } | { ok: false; issues: ConfigIssue[] }

/** The settings of a file that may not name an account yet: only `init` reads one, to pin it. */
export type UnpinnedConfig = Omit<ProwletConfig, 'github'> & { github: { account: string | null } }
export type UnpinnedConfigResult =
  { ok: true; config: UnpinnedConfig } | { ok: false; issues: ConfigIssue[] }

const TOP_LEVEL = [
  'open_links_with',
  'watch',
  'repos',
  'skip',
  'schedule',
  'notify',
  'github',
  'clones',
  'window',
  'limits',
  'timeouts',
  'retries',
  'review',
  'needs_you',
  'publishing',
  'rereview',
]
/** The keys a syntax error may name: text from the file is never put in a message otherwise. */
const KNOWN_KEYS = new Set([
  ...TOP_LEVEL,
  'watch.allow',
  'watch.safety_net_search_minutes',
  'watch.own_pull_requests',
  'schedule.max_reviews_per_day',
  'schedule.quiet_hours',
  'schedule.time_zone',
  'schedule.wait_for_interactive',
  'schedule.interactive_unknown',
  'schedule.reviews_at_once',
  'schedule.review_budget_usd',
  'schedule.review_model',
  'schedule.ask_stream',
  'schedule.ask_model',
  'schedule.ask_budget_usd',
  'limits.ask_scope',
  'notify.macos',
  'notify.webhook',
  'notify.headline',
  'github.account',
  'clones.max_gib',
  'window.enabled',
  'window.port',
  ...Object.values(LIMIT_KEYS).map((key) => `limits.${key}`),
  ...Object.values(TIMEOUT_KEYS).map((key) => `timeouts.${key}`),
  ...Object.values(RETRY_KEYS).map((key) => `retries.${key}`),
  ...REVIEW_KEYS.map((key) => `review.${key}`),
  ...NEEDS_YOU_KEYS.map((key) => `needs_you.${key}`),
  ...Object.values(PUBLISHING_KEYS).map((key) => `publishing.${key}`),
  ...Object.values(REREVIEW_KEYS).map((key) => `rereview.${key}`),
])
const NOTIFY_KEYS = ['macos', 'webhook', 'headline']
export const REPO_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/

/**
 * One of the tables whose keys are all settings (`limits`, `timeouts`, `retries`): its resolved value, or
 * the defaults after saying so when the name holds something that is not a table.
 */
function resolveTable<T>(
  root: TomlTable,
  name: string,
  resolve: (table: TomlTable | undefined, say: Say) => T,
  say: Say,
): T {
  const table = root[name]
  if (table !== undefined && !isTable(table)) {
    say(name, `'${name}' must be a table`)
    return resolve(undefined, say)
  }
  return resolve(table, say)
}

function isTable(value: TomlValue | undefined): value is TomlTable {
  return typeof value === 'object' && !Array.isArray(value)
}

/** Plain objects for the readers that expect `unknown` (a table is already one). */
function asPlain(value: TomlValue | undefined): unknown {
  return value
}

/** The settings, or the issues; a file with no `[github] account` is one (PRowlet never runs unpinned). */
export function resolveConfig(
  text: string,
  systemTimeZone: string,
  file: { writableByOthers?: boolean } = {},
): ConfigResult {
  const resolved = resolveUnpinnedConfig(text, systemTimeZone, file)
  if (!resolved.ok) return resolved
  const { account } = resolved.config.github
  if (account === null) return { ok: false, issues: [{ key: null, message: NO_ACCOUNT_SENTENCE }] }
  return { ok: true, config: { ...resolved.config, github: { account } } }
}

/** Like `resolveConfig`, but a file with no `[github] account` is read, with a null account. */
export function resolveUnpinnedConfig(
  text: string,
  systemTimeZone: string,
  file: { writableByOthers?: boolean } = {},
): UnpinnedConfigResult {
  const read = parseToml(text)
  if (!read.ok) {
    const { line, key, message } = read.error
    return {
      ok: false,
      issues: [{ key: key !== null && KNOWN_KEYS.has(key) ? key : null, line, message }],
    }
  }
  const { value: root, lines } = read.parsed
  const issues: ConfigIssue[] = []
  const lineOf = (key: string): number | undefined => lines.get(key)
  const add = (key: string | null, message: string): void => {
    const line = key === null ? undefined : (lineOf(key) ?? lineOf(`repos.${key}`))
    issues.push({ key, ...(line === undefined ? {} : { line }), message })
  }

  for (const key of Object.keys(root)) {
    if (!TOP_LEVEL.includes(key)) add(key, 'unknown setting')
  }

  // The watcher's part is read by its own parser, which names the key inside its sentence.
  const watchInput: Record<string, unknown> = {}
  for (const name of ['watch', 'repos', 'skip']) {
    if (root[name] !== undefined) watchInput[name] = asPlain(root[name])
  }
  let watch = DEFAULT_WATCH_CONFIG
  const watched = parseWatchConfig(Object.keys(watchInput).length === 0 ? undefined : watchInput)
  if (watched.ok) watch = watched.config
  else {
    const named = /'([^']+)'/.exec(watched.error)
    add(named?.[1] ?? null, watched.error)
  }

  let schedule: ScheduleConfig | undefined
  const scheduleTable = root['schedule']
  if (scheduleTable !== undefined && !isTable(scheduleTable))
    add('schedule', "'schedule' must be a table")
  else {
    const resolved = resolveScheduleConfig(scheduleTable ?? {}, systemTimeZone)
    const known = [
      'max_reviews_per_day',
      'quiet_hours',
      'time_zone',
      'wait_for_interactive',
      'interactive_unknown',
      'reviews_at_once',
      'review_budget_usd',
      'review_model',
      'ask_stream',
      'ask_model',
      'ask_budget_usd',
    ]
    for (const key of Object.keys(scheduleTable ?? {})) {
      if (!known.includes(key)) add(`schedule.${key}`, 'unknown setting')
    }
    if (resolved.ok) schedule = resolved.value
    else for (const issue of resolved.issues) add(`schedule.${issue.key}`, issue.message)
  }

  let notify: NotifySettings = { macos: false, webhook: '', headline: DEFAULT_HEADLINE_STYLE }
  const notifyTable = root['notify']
  if (notifyTable !== undefined && !isTable(notifyTable)) add('notify', "'notify' must be a table")
  else if (notifyTable !== undefined) {
    for (const key of Object.keys(notifyTable)) {
      if (!NOTIFY_KEYS.includes(key)) add(`notify.${key}`, 'unknown setting')
    }
    const macos = notifyTable['macos']
    if (macos !== undefined) {
      if (typeof macos === 'boolean') notify = { ...notify, macos }
      else add('notify.macos', 'must be true or false (without quotes)')
    }
    const webhook = notifyTable['webhook']
    if (webhook !== undefined) {
      if (typeof webhook !== 'string')
        add('notify.webhook', 'must be text: an address, or "" for none')
      else if (webhook.trim() !== '') {
        const checked = checkWebhookUrl(webhook)
        if (checked.ok) notify = { ...notify, webhook: checked.url }
        else add('notify.webhook', checked.message.replace(/^notify\.webhook /, ''))
      }
    }
    const headline = notifyTable['headline']
    if (headline !== undefined) {
      if ((HEADLINE_STYLES as readonly unknown[]).includes(headline))
        notify = { ...notify, headline: headline as HeadlineStyle }
      else add('notify.headline', 'must be "reason_first", "needs_you" or "reason_only"')
    }
  }

  let github: UnpinnedConfig['github'] = { account: null }
  const githubTable = root['github']
  if (githubTable !== undefined && !isTable(githubTable)) add('github', "'github' must be a table")
  else {
    const table = githubTable ?? {}
    rejectUnknownKeys(table, ['account'], 'github', add)
    const account = table['account']
    if (account !== undefined) {
      if (typeof account === 'string' && USER_LOGIN.test(account)) github = { account }
      else
        add(
          'github.account',
          'must be a GitHub login in quotes: 1 to 39 letters, digits, hyphens or underscores, not starting with a hyphen or underscore',
        )
    }
  }

  let clones: CloneSettings = { maxGib: null }
  const clonesTable = root['clones']
  if (clonesTable !== undefined && !isTable(clonesTable)) add('clones', "'clones' must be a table")
  else if (clonesTable !== undefined) {
    rejectUnknownKeys(clonesTable, ['max_gib'], 'clones', add)
    const maxGib = readCount(clonesTable, 'max_gib', add, 'clones')
    if (maxGib !== undefined) clones = { maxGib }
  }

  let windowSettings: WindowSettings = { enabled: true, port: DEFAULT_WINDOW_PORT }
  const windowTable = root['window']
  if (windowTable !== undefined && !isTable(windowTable)) add('window', "'window' must be a table")
  else if (windowTable !== undefined) {
    rejectUnknownKeys(windowTable, ['enabled', 'port'], 'window', add)
    const enabled = windowTable['enabled']
    if (enabled !== undefined) {
      if (typeof enabled === 'boolean') windowSettings = { ...windowSettings, enabled }
      else add('window.enabled', 'must be true or false')
    }
    const port = windowTable['port']
    if (port !== undefined) {
      if (
        typeof port === 'number' &&
        Number.isSafeInteger(port) &&
        port >= MIN_WINDOW_PORT &&
        port <= MAX_WINDOW_PORT
      )
        windowSettings = { ...windowSettings, port }
      else
        add('window.port', `must be a whole number from ${MIN_WINDOW_PORT} to ${MAX_WINDOW_PORT}`)
    }
  }

  let openLinksWith = DEFAULT_OPEN_LINKS_WITH
  const openLinks = root['open_links_with']
  if (openLinks !== undefined) {
    const parsed = parseOpenLinksWith(openLinks)
    if (parsed.ok && parsed.value.kind === 'command' && file.writableByOthers === true)
      add('open_links_with', COMMAND_IN_OPEN_FILE)
    else if (parsed.ok) openLinksWith = parsed.value
    else add('open_links_with', parsed.message)
  }

  const limits = resolveTable(root, 'limits', resolveLimits, add)
  const timeouts = resolveTable(root, 'timeouts', resolveTimeouts, add)
  const retries = resolveTable(root, 'retries', resolveRetries, add)
  const lensesDisagree = resolveTable(root, 'needs_you', resolveNeedsYou, add)
  const review = { ...resolveTable(root, 'review', resolveReview, add), lensesDisagree }
  const publishing = resolveTable(root, 'publishing', resolvePublishing, add)
  const rereview = resolveTable(root, 'rereview', resolveRereview, add)

  if (issues.length > 0 || schedule === undefined) {
    issues.sort((a, b) => (a.line ?? Infinity) - (b.line ?? Infinity))
    return { ok: false, issues }
  }
  return {
    ok: true,
    config: {
      watch,
      schedule,
      notify,
      github,
      clones,
      window: windowSettings,
      openLinksWith,
      limits,
      timeouts,
      retries,
      review,
      publishing,
      rereview,
    },
  }
}

/**
 * The limits, timeouts and tries the owner has set, as `key = value` text (a timeout or a try count
 * only when it differs from the built-in one). Empty when nothing is set: `status` and `doctor` show it.
 */
export function describeSettings(config: ProwletConfig): string[] {
  const clones = config.clones.maxGib === null ? [] : [`clones.max_gib = ${config.clones.maxGib}`]
  const headline =
    config.notify.headline === DEFAULT_HEADLINE_STYLE
      ? []
      : [`notify.headline = "${config.notify.headline}"`]
  return [
    ...headline,
    ...clones,
    ...describeLimits(config.limits),
    ...describeAskSchedule(config.schedule),
    ...describeGiveUp(config.timeouts, config.retries),
    ...describeReview(config.review),
    ...describePublishing(config.publishing),
    ...describeRereview(config.rereview),
  ]
}

/** The `links` line of `status` and `doctor` (`open_links_with = "chrome-incognito"`); null while the setting is the default. */
export function describeLinks(config: ProwletConfig): string | null {
  return config.openLinksWith.kind === 'default'
    ? null
    : describeOpenLinksWith(config.openLinksWith)
}

/** One line per issue, in fixed wording: `line 12: 'notify.macos': must be true or false`. */
export function describeIssue(issue: ConfigIssue): string {
  const where = issue.line === undefined ? '' : `line ${issue.line}: `
  const what = issue.key === null ? '' : `'${issue.key}': `
  return `${where}${what}${issue.message}`
}
