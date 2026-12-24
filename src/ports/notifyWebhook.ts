// The webhook channel: one POST of the JSON payload. https only (or http to 127.0.0.1 and localhost),
// a timeout, no redirects followed, and at most one retry after a pause for a failure that may pass
// (a network error, a timeout, a 429 or a 5xx). Other answers are final. The address and the text are
// never put in a result.

import { checkWebhookUrl, isGithubAddress, webhookPayload } from '../core/webhookPayload.js'
import type { HeadlineStyle, NotifyError, NotifyEvent, NotifyResult } from '../core/notifyEvent.js'

export const WEBHOOK_TIMEOUT_MS = 10_000
export const WEBHOOK_RETRY_BACKOFF_MS = 2_000

export type WebhookOptions = {
  timeoutMs?: number
  backoffMs?: number
  sleep?: (ms: number) => Promise<void>
  fetchImpl?: typeof fetch
  /** `[notify] headline`; absent means the default. */
  headline?: HeadlineStyle
}

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

type Attempt = { ok: true } | { ok: false; error: NotifyError; retry: boolean }

export async function attempt(
  fetchImpl: typeof fetch,
  url: string,
  body: string,
  timeoutMs: number,
): Promise<Attempt> {
  // The same refusal as checkWebhookUrl, repeated next to the fetch so no path reaches GitHub.
  if (isGithubAddress(url)) {
    return {
      ok: false,
      error: { kind: 'config', message: 'notify.webhook must not be a GitHub address' },
      retry: false,
    }
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchImpl(url, {
      // The owner's own webhook; checkWebhookUrl refuses GitHub's hosts, so this never writes to GitHub.
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      redirect: 'manual',
      signal: controller.signal,
    })
    await response.body?.cancel().catch(() => undefined)
    const status = response.status
    if (status >= 200 && status < 300) return { ok: true }
    if (status >= 300 && status < 400)
      return { ok: false, error: { kind: 'redirect', status }, retry: false }
    return {
      ok: false,
      error: { kind: 'http_status', status },
      retry: status === 429 || status >= 500,
    }
  } catch (error) {
    if (controller.signal.aborted) return { ok: false, error: { kind: 'timeout' }, retry: true }
    const code = (error as { cause?: { code?: string } }).cause?.code
    return {
      ok: false,
      error: { kind: 'network', message: code ?? 'the request failed' },
      retry: true,
    }
  } finally {
    clearTimeout(timer)
  }
}

export async function sendWebhook(
  webhookUrl: string,
  event: NotifyEvent,
  options: WebhookOptions = {},
): Promise<NotifyResult> {
  const checked = checkWebhookUrl(webhookUrl)
  if (!checked.ok) {
    return {
      channel: 'webhook',
      status: 'failed',
      error: { kind: 'config', message: checked.message },
    }
  }
  const fetchImpl = options.fetchImpl ?? fetch
  const timeoutMs = options.timeoutMs ?? WEBHOOK_TIMEOUT_MS
  const body = JSON.stringify(webhookPayload(event, options.headline))

  let result = await attempt(fetchImpl, checked.url, body, timeoutMs)
  if (!result.ok && result.retry) {
    await (options.sleep ?? realSleep)(options.backoffMs ?? WEBHOOK_RETRY_BACKOFF_MS)
    result = await attempt(fetchImpl, checked.url, body, timeoutMs)
  }
  return result.ok
    ? { channel: 'webhook', status: 'sent' }
    : { channel: 'webhook', status: 'failed', error: result.error }
}
