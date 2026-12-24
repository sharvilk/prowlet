// The notifier: sends one event down every channel the config turns on and reports each outcome. It
// never throws, so a failed notification cannot stop the watcher; the sender decides what to record.

import type {
  HeadlineStyle,
  NotifyChannel,
  NotifyEvent,
  NotifyResult,
} from '../core/notifyEvent.js'
import type { ProcessPort } from '../core/ports.js'
import { sendMacos } from './notifyMacos.js'
import { sendWebhook } from './notifyWebhook.js'
import type { WebhookOptions } from './notifyWebhook.js'

export type NotifyConfig = {
  /** Show desktop notifications (macOS only). */
  macos: boolean
  /** The webhook address; empty means no webhook. */
  webhook: string
  /** What a held pull request says first; absent means the default. */
  headline?: HeadlineStyle
}

export type Notifier = {
  send(event: NotifyEvent): Promise<NotifyResult[]>
}

export type NotifierDeps = {
  processes: ProcessPort
  platform?: string
  webhook?: WebhookOptions
}

async function contained(
  channel: NotifyChannel,
  job: () => Promise<NotifyResult>,
): Promise<NotifyResult> {
  try {
    return await job()
  } catch {
    return { channel, status: 'failed', error: { kind: 'unexpected', message: 'unexpected error' } }
  }
}

function configError(channel: NotifyChannel): NotifyResult {
  return {
    channel,
    status: 'failed',
    error: { kind: 'config', message: 'notify settings are invalid' },
  }
}

export function createNotifier(config: NotifyConfig, deps: NotifierDeps): Notifier {
  return {
    async send(event) {
      try {
        if (typeof config !== 'object' || config === null) {
          return [configError('webhook')]
        }
        const jobs: Promise<NotifyResult>[] = []
        let macos: unknown
        try {
          macos = config.macos
        } catch {
          macos = Symbol('unreadable')
        }
        if (macos === true)
          jobs.push(
            contained('macos', () =>
              sendMacos(deps.processes, event, deps.platform, config.headline),
            ),
          )
        else if (macos !== false && macos !== undefined && macos !== null)
          jobs.push(Promise.resolve(configError('macos')))
        let webhook: unknown
        try {
          webhook = config.webhook
        } catch {
          webhook = Symbol('unreadable')
        }
        if (typeof webhook === 'string') {
          if (webhook.trim() !== '') {
            jobs.push(
              contained('webhook', () =>
                sendWebhook(webhook, event, {
                  ...deps.webhook,
                  ...(config.headline === undefined ? {} : { headline: config.headline }),
                }),
              ),
            )
          }
        } else if (webhook !== undefined && webhook !== null) {
          jobs.push(Promise.resolve(configError('webhook')))
        }
        return await Promise.all(jobs)
      } catch {
        return [configError('webhook')]
      }
    },
  }
}
