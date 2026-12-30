// `prowlet inbox [--json]`: what needs you, what finished lately and whether PRowlet is healthy, read from the
// state database only (GitHub is not asked). "Needs you" means untouched as far as PRowlet has checked: the
// service looks again at an untouched item about hourly for a day after it was sent, then every 6 hours. The human
// screen shows PRowlet's fixed words and, quoted, each pull request's cleaned title; `--json` prints the document
// `inboxView` returns, on one line.
//
//   prowlet inbox   2 need you
//
//     needs you
//       acme/api#412  needs you  2 h ago  “Add retry to the uploader”
//         The pull request comes from a fork, so it needs your own review.
//         https://github.com/acme/api/pull/412
//
//     recent (last 24 h)
//       acme/auth#31  approved  12 min ago  “Bump the session library”
//
//     running · last check 40 s ago · 1 reviewing · 2 queued · 0 backlog

import { ownPostsOf } from './ownMode.js'
import { MAY_BE_SOONER, checkWords, shortWhen } from './usageLimit.js'
import type { CommandContext } from './commands.js'
import { formatAge } from './history.js'
import { describeCounts, inlineHeadline, quoteTitle } from './notifyEvent.js'
import { firstReviewWaits } from './firstReviewWait.js'
import {
  INBOX_CANDIDATE_LIMIT,
  failedWords,
  inboxDocument,
  readInbox,
  standingApprovals,
} from './views.js'
import type { HealthView, InboxItem, InboxView } from './views.js'
import { EXIT_OK, usage, withState } from './command-common.js'

const SYNOPSIS = 'inbox [--json]'

export async function inboxCommand(context: CommandContext): Promise<number> {
  const { args } = context
  const json = args.length === 1 && args[0] === '--json'
  if (args.length > 0 && !json) return usage(context, SYNOPSIS)
  return withState(context, async ({ config, store }) => {
    const { clock, app } = context.ports
    const now = clock.now()
    const zone = config.schedule.timeZone
    const view = readInbox(
      store,
      await app.lock.inspect(),
      zone,
      now,
      config.schedule.dailyCap,
      undefined,
      [],
      firstReviewWaits(store, config.watch, now).until,
      config.schedule.quietHours,
      config.notify.headline,
      ownPostsOf(config.watch),
      config.schedule.reviewsAtOnce,
    )
    const approvals = standingApprovals(view, (jobId) => store.isApprovalSettled(jobId))
    context.io.out(json ? `${JSON.stringify(inboxDocument(view, approvals))}\n` : screen(view))
    return EXIT_OK
  })
}

function screen(view: InboxView): string {
  const { needsYou, recent, health } = view
  const lines: string[] = [
    `prowlet inbox   ${needsYou.length === 0 ? 'nothing needs you' : `${needsYou.length} need${needsYou.length === 1 ? 's' : ''} you`}`,
  ]
  if (needsYou.length > 0) {
    lines.push('', '  needs you')
    for (const item of needsYou) lines.push(...describe(item, 'needs you'))
  }
  if (view.truncated) {
    lines.push(
      `    older items are not shown: only the newest ${INBOX_CANDIDATE_LIMIT} are looked at`,
    )
  }
  if (recent.length > 0) {
    lines.push('', '  recent (last 24 h)')
    for (const item of recent) lines.push(...describe(item, 'recent'))
  }
  if (view.own !== undefined) {
    lines.push('', '  your own pull requests, reviewed and not posted')
    for (const item of view.own) {
      const found = item.why === null ? '' : `${item.why.toLowerCase()}  `
      const title = item.title === '' ? '' : `  ${quoteTitle(item.title)}`
      lines.push(`    ${item.repo}#${item.number}  ${found}${formatAge(item.ageMs)} ago${title}`)
    }
    if (view.ownTruncated === true) lines.push('    older ones are not shown')
    lines.push('    `prowlet findings <owner/repo#N>` shows one')
  }
  lines.push('', `  ${healthLine(health, view.generatedAt)}`)
  return `${lines.join('\n')}\n`
}

function describe(item: InboxItem, section: 'needs you' | 'recent'): string[] {
  const who = item.repo === null || item.number === null ? '' : `${item.repo}#${item.number}  `
  const what = inlineHeadline(item)
  const title = item.title === '' ? '' : `  ${quoteTitle(item.title)}`
  const lines = [`    ${who}${what.words}  ${formatAge(item.ageMs)} ago${title}`]
  // a reason that is the headline is not said twice
  const why = what.isReason ? '' : (item.why ?? '')
  const detail = [describeCounts(item.counts), why].filter((p) => p !== '').join(' · ')
  if (detail !== '') lines.push(`      ${detail}`)
  if (item.url !== null && section === 'needs you') lines.push(`      ${item.url}`)
  return lines
}

/** `waiting for Claude until 12:52 · next check 10:37`, as `status` and the health line say a usage-limit wait. */
export function waitingWords(
  wait: NonNullable<HealthView['usageLimit']>,
  {
    zone,
    paused,
    quietHours,
    service,
  }: Pick<HealthView, 'zone' | 'paused' | 'quietHours' | 'service'>,
  now: number,
): string {
  const words = `waiting for Claude until ${shortWhen(wait.until, now, zone)}`
  const check = checkWords(wait, now, zone)
  if (check !== null) return `${words} · ${check}`
  // no check comes with no service, while reviews are paused, or when quiet hours outlast the wait
  const checks = service.running && paused === null && quietHours === null
  return checks ? `${words} (${MAY_BE_SOONER})` : words
}

/** "2 of 3" with several places, else the number alone. */
const reviewingCount = ({ places, queue, service }: HealthView): string =>
  places !== undefined && service.running && queue.reviewing <= places
    ? `${queue.reviewing} of ${places}`
    : String(queue.reviewing)

/** The one-line health summary the inbox ends with. */
export function healthLine(health: HealthView, now: number): string {
  const parts = [
    health.service.running ? 'running' : 'not running',
    health.lastCheckAt === null
      ? 'no check yet'
      : `last check ${formatAge(now - health.lastCheckAt)} ago`,
    `${reviewingCount(health)} reviewing · ${health.queue.queued} queued · ${health.queue.backlog} backlog${failedWords(health)}`,
  ]
  if (health.paused !== null) parts.push(`paused by ${health.paused.by}`)
  if (health.adminSwitchedOff) parts.push('Claude is switched off for this account')
  if (health.breaker !== null) parts.push('reviews are failing in a row')
  if (health.usageLimit !== null) parts.push(waitingWords(health.usageLimit, health, now))
  if (health.throttle !== null) parts.push('waiting out a rate limit')
  if (health.reserve !== null) parts.push('background checks are waiting for GitHub requests')
  if (health.interrupted)
    parts.push(
      health.places !== undefined && health.queue.reviewing > 1
        ? 'the service stopped while reviews were running'
        : 'the service stopped while a review was running',
    )
  return parts.join(' · ')
}
