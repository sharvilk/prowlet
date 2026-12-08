// `prowlet inbox [--json]`: what needs you, what finished lately and whether PRowlet is healthy, read from the
// state database only (GitHub is not asked, so a pull request that closed since is hidden only once the
// background service has noticed). The human screen shows PRowlet's fixed words and, quoted, each pull request's
// cleaned title; `--json` prints the document `inboxView` returns, on one line.
//
//   prowlet inbox   2 need you
//
//     needs you
//       acme/api#412  needs you  2 h ago  “Add retry to the uploader”
//         The diff is too big to review in full
//         https://github.com/acme/api/pull/412
//
//     recent (last 24 h)
//       approved   acme/auth#31  12 min ago  “Bump the session library”
//
//     running · last check 40 s ago · 1 reviewing · 2 queued · 0 backlog · 0 failed

import type { CommandContext } from './commands.js'
import { formatAge } from './history.js'
import { describeCounts, headline, quoteTitle } from './notifyEvent.js'
import { healthView, INBOX_ROWS, inboxView } from './views.js'
import type { HealthView, InboxItem } from './views.js'
import { localDay } from './zonedTime.js'
import { EXIT_OK, usage, withState } from './command-common.js'

const SYNOPSIS = 'inbox [--json]'
const DAY_MS = 24 * 60 * 60 * 1000

export async function inboxCommand(context: CommandContext): Promise<number> {
  const { args } = context
  const json = args.length === 1 && args[0] === '--json'
  if (args.length > 0 && !json) return usage(context, SYNOPSIS)
  return withState(context, async ({ config, store }) => {
    const { clock, app } = context.ports
    const now = clock.now()
    const zone = config.schedule.timeZone
    const state = store.getState()
    const health = healthView({
      state,
      lock: await app.lock.inspect(),
      jobs: store.listJobs(['queued', 'backlog', 'reviewing', 'failed']),
      reviewsToday: store.reviewsOn(localDay(now, zone)),
      usage: store.listUsage(now - 2 * DAY_MS),
      zone,
      now,
    })
    const view = inboxView(
      {
        notifications: store.listRecent(INBOX_ROWS),
        jobs: store.listJobs(['queued', 'backlog', 'reviewing']),
        state,
        now,
      },
      health,
    )
    context.io.out(json ? `${JSON.stringify(view)}\n` : screen(view))
    return EXIT_OK
  })
}

function screen(view: ReturnType<typeof inboxView>): string {
  const { needsYou, recent, health } = view
  const lines: string[] = [
    `prowlet inbox   ${needsYou.length === 0 ? 'nothing needs you' : `${needsYou.length} need${needsYou.length === 1 ? 's' : ''} you`}`,
  ]
  if (needsYou.length > 0) {
    lines.push('', '  needs you')
    for (const item of needsYou) lines.push(...describe(item, 'needs you'))
  }
  if (recent.length > 0) {
    lines.push('', '  recent (last 24 h)')
    for (const item of recent) lines.push(...describe(item, 'recent'))
  }
  lines.push('', `  ${healthLine(health, view.generatedAt)}`)
  return `${lines.join('\n')}\n`
}

function describe(item: InboxItem, section: 'needs you' | 'recent'): string[] {
  const who = item.repo === null || item.number === null ? '' : `${item.repo}#${item.number}  `
  const what = headline(item.kind)
  const title = item.title === '' ? '' : `  ${quoteTitle(item.title)}`
  const lines = [`    ${who}${what.toLowerCase()}  ${formatAge(item.ageMs)} ago${title}`]
  const detail = [describeCounts(item.counts), item.why ?? ''].filter((p) => p !== '').join(' · ')
  if (detail !== '') lines.push(`      ${detail}`)
  if (item.url !== null && section === 'needs you') lines.push(`      ${item.url}`)
  return lines
}

function healthLine(health: HealthView, now: number): string {
  const parts = [
    health.service.running ? 'running' : 'not running',
    health.lastCheckAt === null
      ? 'no check yet'
      : `last check ${formatAge(now - health.lastCheckAt)} ago`,
    `${health.queue.reviewing} reviewing · ${health.queue.queued} queued · ${health.queue.backlog} backlog · ${health.queue.failed} failed`,
  ]
  if (health.paused !== null) parts.push(`paused by ${health.paused.by}`)
  if (health.adminSwitchedOff) parts.push('Claude is switched off for this account')
  if (health.breaker !== null) parts.push('reviews are failing in a row')
  if (health.usageLimit !== null) parts.push('waiting for the Claude usage limit')
  if (health.throttle !== null) parts.push('waiting out a rate limit')
  if (health.reserve !== null) parts.push('background checks are waiting for GitHub requests')
  return parts.join(' · ')
}
