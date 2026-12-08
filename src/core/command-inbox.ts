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
//     running · last check 40 s ago · 1 reviewing · 2 queued · 0 backlog · 0 failed

import type { CommandContext } from './commands.js'
import { formatAge } from './history.js'
import { describeCounts, headline, quoteTitle } from './notifyEvent.js'
import { INBOX_CANDIDATE_LIMIT, INBOX_ROWS, inboxDocument, inboxView, readHealth } from './views.js'
import type { HealthInput, HealthView, InboxItem, InboxView } from './views.js'
import type { WatchStore } from './watch-ports.js'
import { EXIT_OK, usage, withState } from './command-common.js'

const SYNOPSIS = 'inbox [--json]'

export async function inboxCommand(context: CommandContext): Promise<number> {
  const { args } = context
  const json = args.length === 1 && args[0] === '--json'
  if (args.length > 0 && !json) return usage(context, SYNOPSIS)
  return withState(context, async ({ config, store }) => {
    const { clock, app } = context.ports
    const view = await readInbox(
      store,
      await app.lock.inspect(),
      config.schedule.timeZone,
      clock.now(),
    )
    context.io.out(json ? `${JSON.stringify(inboxDocument(view))}\n` : screen(view))
    return EXIT_OK
  })
}

/** The store reads `inboxView` needs, in one place, so `prowlet inbox` and the terminal UI show the same facts. */
export async function readInbox(
  store: WatchStore,
  lock: HealthInput['lock'],
  zone: string,
  now: number,
): Promise<InboxView> {
  const health = readHealth(store, lock, zone, now)
  const waiting = store.listInboxCandidates(INBOX_CANDIDATE_LIMIT + 1)
  return inboxView(
    {
      notifications: store.listRecent(INBOX_ROWS),
      waiting,
      superseding: store.listSupersedingNotifications(waiting),
      jobs: store.listJobs(['queued', 'backlog', 'reviewing']),
      state: store.getState(),
      now,
    },
    health,
  )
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

/** The one-line health summary the inbox ends with. */
export function healthLine(health: HealthView, now: number): string {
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
