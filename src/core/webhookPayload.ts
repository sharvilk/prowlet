// The webhook: which addresses are acceptable and exactly what is posted to one. The body is JSON,
// version 1, and carries `text` (Slack's field) and `content` (Discord's field) with the same
// chat-safe message, plus the structured fields for anything else (a script, or ntfy through its message
// templating). That Slack and Discord ignore the fields they do not know is untested. Nothing but the event's own cleaned fields is
// ever included: no token, no environment, no file contents, no diff.

import {
  breakLinks,
  cleanLine,
  DEFAULT_HEADLINE_STYLE,
  describeCounts,
  headline,
  headlineTellsAll,
  heldHeadline,
  LIMITS,
  quoteTitle,
  safePullRequestUrl,
  withoutLocal,
} from './notifyEvent.js'
import type { HeadlineStyle, NotifyEvent } from './notifyEvent.js'

export const PAYLOAD_VERSION = 1

export type WebhookUrlCheck = { ok: true; url: string } | { ok: false; message: string }

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost'])

/** True when the address names github.com or a subdomain of it (a trailing dot names the same host). */
export function isGithubAddress(value: string): boolean {
  try {
    const host = new URL(value).hostname.toLowerCase().replace(/\.+$/, '')
    return host === 'github.com' || host.endsWith('.github.com')
  } catch {
    return false
  }
}

/**
 * Accepts an https address, or http only for 127.0.0.1 and localhost (tests, a local relay). The
 * messages never repeat the address: it often carries a secret in its path.
 */
export function checkWebhookUrl(value: unknown): WebhookUrlCheck {
  if (typeof value !== 'string' || value.trim() === '') {
    return {
      ok: false,
      message: 'notify.webhook is empty: set it to an https:// address, or leave the webhook off',
    }
  }
  let url: URL
  try {
    url = new URL(value.trim())
  } catch {
    return { ok: false, message: 'notify.webhook is not a valid address: use https://host/path' }
  }
  if (url.username !== '' || url.password !== '') {
    return { ok: false, message: 'notify.webhook must not contain a user name or password' }
  }
  if (isGithubAddress(url.href)) {
    return {
      ok: false,
      message: 'notify.webhook must not be a GitHub address: PRowlet never writes to GitHub',
    }
  }
  if (url.protocol === 'https:') return { ok: true, url: url.href }
  if (url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname)) return { ok: true, url: url.href }
  return {
    ok: false,
    message:
      'notify.webhook must start with https:// (http:// is accepted only for 127.0.0.1 and localhost)',
  }
}

const ZERO_WIDTH_SPACE = String.fromCodePoint(0x200b)

/**
 * Makes text safe to show in a chat that renders markup. Angle brackets (Slack's `<!channel>`,
 * `<url|text>`, `<@U123>`; Discord's `<@id>`, `<@&role>`) become single angle quotation marks, so
 * nothing can form a mention or a link; an `@` gets a zero-width space after it, which breaks `@here`,
 * `@everyone` and plain `@name`; square brackets, which Discord reads as a link label, become
 * parentheses. The payload also sets Discord's `allowed_mentions` to none.
 */
export function neutraliseForChat(text: string): string {
  let out = ''
  for (const ch of text) {
    if (ch === '<') out += '‹'
    else if (ch === '>') out += '›'
    else if (ch === '@') out += '@' + ZERO_WIDTH_SPACE
    else if (ch === '[') out += '('
    else if (ch === ']') out += ')'
    else out += ch
  }
  return out
}

export type WebhookPayload = {
  version: typeof PAYLOAD_VERSION
  /** Chat-safe message for Slack. */
  text: string
  /** The same message for Discord. */
  content: string
  /** Discord: no mention of anyone, whatever the text says. */
  allowed_mentions: { parse: [] }
  event: {
    kind: NotifyEvent['kind']
    repo: string
    number: number | null
    title: string
    url: string | null
    summary: string
    counts: { blocker: number; major: number; minor: number; nit: number; question: number }
  }
}

function count(n: number | undefined): number {
  return typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : 0
}

/** The JSON object posted for an event. `style` changes the words of `text` and `content`, never a field of `event`. */
export function webhookPayload(
  raw: NotifyEvent,
  style: HeadlineStyle = DEFAULT_HEADLINE_STYLE,
): WebhookPayload {
  const event = withoutLocal(raw)
  const repo = cleanLine(event.repo, LIMITS.repo)
  const number = Number.isInteger(event.number) && event.number >= 0 ? event.number : null
  const title = cleanLine(event.title, LIMITS.prTitle)
  const summary = cleanLine(event.summary, LIMITS.summary)
  const url = safePullRequestUrl(event.url) ?? null
  const counts = describeCounts(event.counts)

  const held = heldHeadline(style, {
    kind: event.kind,
    summary: event.summary,
    pull: number !== null,
    draft: event.draft === true,
  })
  const at = `${repo}${number === null ? '' : `#${number}`}`
  const quoted = breakLinks(quoteTitle(title))
  // A held pull request says its reason first, then its title, then its counts.
  const reason =
    held !== null && headlineTellsAll(held, event.summary)
      ? ''
      : cleanLine(event.summary, LIMITS.reason)
  const lines =
    held === null
      ? [[`PRowlet: ${headline(event.kind, event.summary)}: ${at}`, counts, summary], [quoted]]
      : [
          [`PRowlet: ${held}: ${at}`, reason],
          [quoted, counts],
        ]
  const message = [...lines.map((parts) => parts.filter((p) => p !== '').join(' · ')), url ?? '']
    .filter((p) => p !== '')
    .join('\n')
  const safe = neutraliseForChat(message)

  return {
    version: PAYLOAD_VERSION,
    text: safe,
    content: safe,
    allowed_mentions: { parse: [] },
    event: {
      kind: event.kind,
      repo,
      number,
      title,
      url,
      summary,
      counts: {
        blocker: count(event.counts?.blocker),
        major: count(event.counts?.major),
        minor: count(event.counts?.minor),
        nit: count(event.counts?.nit),
        question: count(event.counts?.question),
      },
    },
  }
}
