// The words PRowlet shows about itself. Every sentence here is fixed text written for it: nothing
// from a pull request, from GitHub's answers or from the model is ever put in one. A reason stored
// with a job is looked up here; a reason this table does not know is shown as a generic sentence,
// never as the stored text.

import type { FailureKind as EngineFailureKind, BigBudget } from './engineTypes.js'
import type { Decision } from './publication-types.js'
import type { NotPostedWhy } from './publisher.js'
import type { WriteFailureKind } from './review-writer-types.js'
import type { PassReport, WatchEvent } from './watcher.js'
import type { FailureKind, HistoryEvent, SkipReason } from './watch-types.js'
import { OWN_CANNOT_PREFIX, ownWording } from './ownWords.js'
import type { WithdrawReason } from './withdraw.js'

const SKIP_SENTENCES: Readonly<Record<SkipReason, string>> = {
  repo_not_allowed: 'the repository is no longer on the allow-list',
  not_open: 'the pull request is closed or merged',
  own_pull_request: 'it is your own pull request',
  bot_author: 'a bot opened it',
  author_skipped: 'its author is on your skip list',
  draft: 'it is a draft',
  skip_label: 'it carries a label that skips review',
  not_requested: 'your review is no longer requested',
  teams_off: 'it asks one of your teams, and team requests are off for the repository',
  teams_unreadable: 'it asks a team, and the token cannot list your teams',
  not_found: 'the pull request no longer exists',
  unreadable: 'GitHub would not let it be read',
  forbidden: 'GitHub refused access to it',
}

const ENGINE_SENTENCES: Readonly<Record<EngineFailureKind, string>> = {
  timeout: 'the review ran out of time',
  aborted: 'the review was stopped',
  truncated: 'the review printed more than the cap',
  'killed-by-signal': 'Claude was ended by a signal',
  'exit-code': 'Claude exited with an error (is it signed in?)',
  'not-json': 'Claude printed something that is not a review',
  'bad-envelope': 'Claude printed something that is not a review',
  'forbidden-tool': 'Claude used a tool the review sandbox does not allow',
  'engine-error': 'Claude reported an error',
  budget:
    'the review ran past its budget (`review_budget_usd`, shared by its passes): this pull request is too big for it. Raise the budget in config.toml, or review it yourself',
  'usage-limit': 'the Claude usage limit was reached',
  throttle: 'Claude is rate-limiting requests',
  'admin-pause': 'Claude is switched off for this account by an administrator',
  'bad-findings': 'the review answer was not in the expected form',
  'bad-verdicts': 'the second pass answer was not in the expected form',
  'bad-cross': 'the cross-examination answer was not in the expected form',
  'checkout-failed': 'the commit could not be checked out',
  'pull-request-moved': 'the pull request moved since it was claimed',
  'head-moved': 'the pull request moved on during the review, so the review was stopped',
  'pull-request-closed': 'the pull request was closed without merging, so the review was stopped',
  'too-big': 'the pull request is too big for one review; review it yourself',
  'scan-overflow':
    'the safety scan found more matches than it can list in this pull request, so it needs your own review',
  'prompt-too-large':
    'the pull request was too large to send to the model in full, so a review of it would be partial; review it yourself',
  'sanitize-failed': 'the checkout could not be made safe to read; review it yourself',
  'unreadable-tree':
    "the pull request's files cannot be checked out here (for example a file name that is too long); review it yourself",
  'files-too-large':
    'the files of this pull request are too large to check out; review it yourself',
  'low-disk':
    'not enough free disk space to check this out: free some space, then run `prowlet review <owner/repo#N>`',
  'spawn-failed': 'Claude could not be started',
  'pull-unreadable': "the pull request's text could not be read from GitHub for the review",
  'review-md-hit':
    "the repository's REVIEW.md has steering or hidden text, so it needs your own review; fix REVIEW.md, then ask for a review",
  'outside-read':
    'a review pass opened a path outside its checkout, so the review was stopped and it needs your own review; run `prowlet doctor`',
}

const GENERIC = 'it could not be prepared for review (see `prowlet log`)'

/** The prefix a stored review failure carries: `engine:<kind>`. */
export const ENGINE_REASON = 'engine:'

/** The reason stored on a job a restart closed because an approval it may have posted could not be watched. */
export const APPROVAL_UNRECORDED_REASON = 'approval:unrecorded'

/**
 * The reason stored on a job closed for an approval that could not be watched, when the needs-you notice could not be
 * written: the next start writes it and changes the reason to `APPROVAL_UNRECORDED_REASON`, so it is told once.
 */
export const APPROVAL_UNTOLD_REASON = 'approval:unrecorded-untold'

/** The reason stored on a job that GitHub answered with a 5xx at claim, three attempts running. */
export const SERVER_CLAIM_REASON = 'claim:server'

/** How many times in a row a review may end with the process gone before its job is given up. */
export const INTERRUPTED_GIVE_UP = 3

/**
 * The reason on a job whose review ended with the process gone: `interrupted:<times in a row>` while it waits in the
 * queue, and `interrupted` once it is given up.
 */
export const INTERRUPTED_REASON = 'interrupted'

/** How long after such an end reviews run one at a time, at the most. */
export const INTERRUPTED_ALONE_MS = 60 * 60_000

/** Whether the job's last review ended with the process gone, and it waits or runs again. */
export const wasInterrupted = (failure: string | null): boolean =>
  failure?.startsWith(`${INTERRUPTED_REASON}:`) === true

/** The reason stored on a job that a review failed, for `failureSentence` to read back. */
export function engineReason(kind: EngineFailureKind): string {
  return `${ENGINE_REASON}${kind}`
}

/**
 * The reason stored on a job whose review ran past its budget: `engine:budget:<dollars>` with the budget
 * that was set, so the sentence can name it and a changed budget is told from the one that failed. No
 * budget set (or a number that does not print as plain digits) stores `engine:budget`.
 */
export function budgetReason(budgetUsd: number | null): string {
  const text = budgetUsd === null ? '' : String(budgetUsd)
  return BUDGET_DOLLARS.test(text) ? `${engineReason('budget')}:${text}` : engineReason('budget')
}

const BUDGET_DOLLARS = /^\d+(\.\d+)?$/

/**
 * The reason stored on a large pull request whose every part ran out of money:
 * `engine:big-budget:<setting>:<value>:<a part's money>:<what to set it to>`. It is never queued again by itself.
 */
export function bigBudgetReason(big: BigBudget): string {
  return `engine:big-budget:${big.setting}:${big.budgetUsd}:${big.partUsd}:${big.needUsd}`
}

const BIG_BUDGET_REASON =
  /^engine:big-budget:((?:big_)?review_budget_usd):(\d+(?:\.\d+)?):(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/

/** How the sentence of such a failure starts. */
export const BIG_BUDGET_START = 'every part of this large pull request ran out of money'

/** The failures that say no review can be made as things stand, so their words differ on the owner's own pull request. */
const CANNOT_REVIEW =
  /^engine:(?:big-budget|budget|too-big|prompt-too-large|scan-overflow|sanitize-failed|unreadable-tree|files-too-large|review-md-hit|outside-read)(?::|$)/
const SPLIT_IT = /^engine:(?:too-big|prompt-too-large|scan-overflow)$/

/**
 * What `prowlet queue` says for a job's stored reason (a skip reason or an engine failure). `own` is for the owner's
 * own pull request.
 */
export function failureSentence(stored: string | null, own = false): string {
  const sentence = storedSentence(stored)
  if (!own || stored === null || !CANNOT_REVIEW.test(stored)) return sentence
  const split = SPLIT_IT.test(stored) ? '; split it into smaller pull requests' : ''
  return `${OWN_CANNOT_PREFIX}${ownWording(sentence)}${split}`
}

function storedSentence(stored: string | null): string {
  if (stored === null) return GENERIC
  if (Object.hasOwn(SKIP_SENTENCES, stored)) return SKIP_SENTENCES[stored as SkipReason]
  if (stored === APPROVAL_UNRECORDED_REASON || stored === APPROVAL_UNTOLD_REASON) {
    return 'PRowlet stopped while approving this commit, may have approved it, and cannot watch that approval; open the pull request (the needs-you notice says what to do)'
  }
  if (stored === INTERRUPTED_REASON) {
    return 'PRowlet stopped unexpectedly three times in a row while reviewing it, so it gave up on it; run `prowlet review` to try again'
  }
  if (stored === SERVER_CLAIM_REASON) return 'GitHub kept answering with an error when it was read'
  const big = BIG_BUDGET_REASON.exec(stored)
  if (big !== null) {
    const [, setting, now, part, need] = big
    return `${BIG_BUDGET_START} before it finished: each had at most $${part}. Raise \`${setting}\` (now $${now}) to about $${need}, then run \`prowlet review\`, or review it yourself`
  }
  const budget = budgetSentence(stored)
  if (budget !== null) return budget
  if (stored.startsWith(ENGINE_REASON)) {
    const kind = stored.slice(ENGINE_REASON.length)
    if (Object.hasOwn(ENGINE_SENTENCES, kind)) return ENGINE_SENTENCES[kind as EngineFailureKind]
  }
  return GENERIC
}

/** The budget sentence naming the stored budget, or null when the reason is not a budget one carrying a whole number. */
function budgetSentence(stored: string): string | null {
  const prefix = `${engineReason('budget')}:`
  if (!stored.startsWith(prefix)) return null
  const dollars = stored.slice(prefix.length)
  if (!BUDGET_DOLLARS.test(dollars)) return null
  return `the review ran past its budget (\`review_budget_usd\` = $${dollars}, shared by its passes): this pull request is too big for it. Raise the budget in config.toml, or review it yourself`
}

/** The history row of an approval PRowlet took back, by why it did. */
export const WITHDRAWN_LINES: Readonly<Record<WithdrawReason, string>> = {
  head_moved_approval_proven:
    'PRowlet dismissed its approval: new commits arrived after it approved',
  base_moved_approval_proven:
    'PRowlet dismissed its approval: the base branch changed after it approved',
  stopped_approval_proven:
    'PRowlet dismissed its approval: you told it to stop approving this pull request',
  closed_approval_proven:
    'PRowlet dismissed its approval: the pull request was closed without merging',
}

/** The same rows as earlier versions wrote them: the store keeps them, so a reader takes both. */
export const EARLIER_WITHDRAWN_LINES: readonly string[] = [
  'the head moved after PRowlet approved: its approval was dismissed',
  'the base branch changed after PRowlet approved: its approval was dismissed',
  'you told PRowlet to stop approving this pull request: its approval was dismissed',
  'the pull request was closed without merging: PRowlet dismissed its approval',
]

/** Whether a stored history row says that PRowlet took an approval back. */
export const isWithdrawnLine = (detail: string): boolean =>
  Object.values(WITHDRAWN_LINES).includes(detail) || EARLIER_WITHDRAWN_LINES.includes(detail)

/** Why a review ended as it did, in the history's words; one for every reason a decision carries. */
export const DECISION_WORDS: Readonly<Record<Decision['reason'], string>> = {
  own_pull_request: 'it is your own pull request',
  clean_pass_not_approved: 'nothing above a nit, and there is no approval to give',
  gate_revise: 'the review found something to revise',
  dropped_findings: 'some findings did not hold up',
  lowered_findings: 'some findings were rated lower on a second look',
  nits: 'only nits were found',
  hidden_in_code: 'the change adds invisible characters to code',
  scan_signal: 'the safety scan matched text in it',
  findings: 'there are findings to answer',
  no_blocking: 'nothing above a nit',
  clean_pass_opted_in: 'nothing above a nit, and approving is turned on for this repository',
  approved_with_comments: 'only minor findings',
  malformed_facts: 'the pull request details could not be read',
  malformed_verdict: 'the review result could not be read',
  no_lenses: 'no reading ran',
  files_unknown: 'the list of changed files was empty or unknown',
  unknown_gate: 'the review ended with a verdict PRowlet does not know',
  unknown_author: 'its author could not be identified',
  unknown_viewer: 'your own account could not be identified',
  untrusted_author: 'its author is not a member, owner or collaborator of the repository',
  fork: 'it comes from a fork',
  teams_not_listable: 'your teams could not be listed',
  repository_mismatch: 'the repository is not the one approval was turned on for',
  head_moved: 'the pull request changed after the review read it',
  pretrust_hit: 'the safety scan could not clear its text',
  too_big: 'it is too big to review in full',
  gate_reasons: 'the review could not cover everything',
  inconsistent_verdict: 'the review passed but also reported blocking findings',
  gate_stop: 'the review stopped with a serious concern',
  steered_tool_call: 'the review tried a tool call it was not allowed',
  sensitive_files: 'it changes files that always need your own review',
  files_not_ordinary: 'it changes files outside ordinary source, tests and docs',
  note_set_aside: 'one of your notes set a finding aside',
}

/** Why GitHub did not take a write, in the history's words. */
export const WRITE_FAILURE_WORDS: Readonly<Record<WriteFailureKind, string>> = {
  bad_request: 'GitHub refused the request as malformed',
  token_unavailable: 'the GitHub login is not available',
  auth: 'GitHub rejected the login',
  forbidden: 'GitHub refused access',
  rate_limited: 'GitHub is rate-limiting requests',
  not_found: 'GitHub did not find the pull request or the review',
  pending_review_exists: 'a pending review is already on the pull request',
  line_not_in_diff: 'a comment pointed at a line that is not in the change',
  commit_not_in_pull_request: 'the commit is no longer in the pull request',
  rejected: 'GitHub rejected it',
  server: 'GitHub had an error',
  network: 'GitHub could not be reached',
  bad_response: 'GitHub sent an answer PRowlet could not read',
  internal: 'a fault in PRowlet',
  refused_after_stop: 'a stop was asked for before it was sent',
}

/** Why comments were kept as a private draft instead of being posted. */
export const NOT_POSTED_WORDS: Readonly<Record<NotPostedWhy, string>> = {
  paused: 'PRowlet was paused',
  setting_changed: 'the repository no longer posts reviews',
  skipped: 'the pull request or its author is now on a skip list',
  unreadable: 'the check right before posting could not be made',
}

/** The same for the owner's own pull request, which has a setting of its own and no author rule. */
export const OWN_NOT_POSTED_WORDS: Readonly<Record<NotPostedWhy, string>> = {
  ...NOT_POSTED_WORDS,
  setting_changed: '`own_pull_requests` no longer says "post"',
  skipped: 'the pull request has a skip label now',
}

/** The history row for a review the owner asked for that was dropped: a label and the reason's fixed sentence. */
export function droppedSentence(stored: string | null): string {
  return `Dropped: ${failureSentence(stored)}`
}

const WATCH_FAILURE: Readonly<Record<FailureKind, string>> = {
  token_unavailable: 'the GitHub login is not available (is `gh` installed and signed in?)',
  account_unavailable:
    'the GitHub account PRowlet acts as cannot be used (`prowlet doctor` says what to do)',
  account_mismatch:
    'GitHub answered as another account than the one PRowlet acts as, so GitHub work is stopped (`prowlet doctor` says what to do)',
  auth: 'GitHub rejected the login',
  forbidden: 'GitHub refused access',
  rate_limited: 'GitHub is rate-limiting requests',
  network: 'GitHub could not be reached',
  server: 'GitHub had an error',
  bad_response: 'GitHub sent an answer PRowlet could not read',
  bad_request: 'a request to GitHub was refused as malformed',
}

export function watchFailureSentence(kind: FailureKind): string {
  return WATCH_FAILURE[kind]
}

/**
 * The sentence for a failure as it happened: the two account failures carry their own fixed sentence
 * (it names the account and the fix); every other kind has the one sentence of its kind.
 */
export function watchFailureDetail(failure: { kind: FailureKind; message: string }): string {
  const own = failure.kind === 'account_unavailable' || failure.kind === 'account_mismatch'
  return own && failure.message !== '' ? failure.message : WATCH_FAILURE[failure.kind]
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`
}

/** The watcher's notable happenings, one sentence each. */
export function watchEventSentence(event: WatchEvent): string {
  switch (event.type) {
    case 'first_start':
      return 'first start: only requests that arrive from now on are reviewed'
    case 'baseline_listed':
      return `${plural(event.count, 'open request')} seen at the first start; the ones that qualify are kept as backlog, not to be reviewed unless asked`
    case 'notifications_unavailable':
      return 'GitHub notifications are unavailable: searching instead'
    case 'notifications_restored':
      return 'GitHub notifications are available again'
    case 'teams_unreadable':
      return 'the token cannot list your teams: team requests are not seen'
    case 'notification_pages_cut':
      return 'there are more notifications than one check reads: the rest wait for the next one'
    case 'search_incomplete':
      return 'GitHub cut the search short: some requests may be missed until the next one'
    case 'own_search_failed':
      return 'the search for your own pull requests failed: it is asked again in a few minutes'
    case 'confirmation_cap_reached':
      return `${plural(event.left, 'request')} left to read at the next check`
  }
}

/** What a pass found, as counts; null when it found nothing. */
export function passCounts(report: PassReport): string | null {
  const count = (result: PassReport['outcomes'][number]['result']): number =>
    report.outcomes.filter((o) => o.result === result).length
  const parts = [
    [count('queued'), 'queued'],
    [count('backlog'), 'in the backlog'],
    [count('skipped'), 'skipped'],
  ] as const
  const shown = parts.filter(([n]) => n > 0).map(([n, word]) => `${n} ${word}`)
  return shown.length === 0 ? null : `found: ${shown.join(', ')}`
}

/** The log rows a pass earns: its counts, what happened, and why it failed; none for a quiet pass. */
export function passEvents(report: PassReport): HistoryEvent[] {
  const row = (detail: string): HistoryEvent => ({
    kind: 'pass',
    repo: null,
    number: null,
    headSha: null,
    detail,
  })
  const rows: HistoryEvent[] = []
  const counts = passCounts(report)
  if (counts !== null) rows.push(row(`checked GitHub: ${counts.replace(/^found: /, '')}`))
  for (const event of report.events) rows.push(row(watchEventSentence(event)))
  // a refusal by the request reserve has its own row (the reserve's start row), not a failed check
  if (report.failure !== undefined && report.failure.reserved !== true) {
    rows.push(row(`the check failed: ${watchFailureDetail(report.failure)}`))
  }
  return rows
}

/** `40 s`, `12 min`, `3 h`, `2 d`: how long ago, for a person. */
export function formatAge(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 90) return `${s} s`
  const min = Math.round(s / 60)
  if (min < 90) return `${min} min`
  const h = Math.round(min / 60)
  if (h < 48) return `${h} h`
  return `${Math.round(h / 24)} d`
}

export function shortSha(sha: string): string {
  return sha.slice(0, 7)
}

/** 1536 as `1.5 KiB`, 20 GiB as `20 GiB`; whole bytes below 1 KiB. */
export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const units = ['KiB', 'MiB', 'GiB', 'TiB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${value.toFixed(1).replace(/\.0$/, '')} ${units[unit]}`
}
