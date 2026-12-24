// The macOS channel: one `osascript` run through the process port, text passed as arguments.

import { OSASCRIPT, osascriptArguments } from '../core/macosNotification.js'
import { notificationText } from '../core/notifyEvent.js'
import type { HeadlineStyle, NotifyEvent, NotifyResult } from '../core/notifyEvent.js'
import type { ProcessPort } from '../core/ports.js'

export const OSASCRIPT_TIMEOUT_MS = 10_000

export async function sendMacos(
  processes: ProcessPort,
  event: NotifyEvent,
  platform: string = process.platform,
  style?: HeadlineStyle,
): Promise<NotifyResult> {
  if (platform !== 'darwin') {
    return { channel: 'macos', status: 'unavailable', reason: 'macOS notifications need macOS' }
  }
  let args: string[]
  try {
    args = osascriptArguments(notificationText(event, style))
  } catch {
    return {
      channel: 'macos',
      status: 'failed',
      error: { kind: 'unexpected', message: 'the event could not be turned into text' },
    }
  }
  try {
    const ran = await processes.run(OSASCRIPT, args, {
      cwd: '/',
      env: { PATH: '/usr/bin:/bin' },
      timeoutMs: OSASCRIPT_TIMEOUT_MS,
      graceMs: 2_000,
    })
    if (ran.timedOut) return { channel: 'macos', status: 'failed', error: { kind: 'timeout' } }
    if (ran.exit.code === 0) return { channel: 'macos', status: 'sent' }
    return { channel: 'macos', status: 'failed', error: { kind: 'exit_code', code: ran.exit.code } }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return {
      channel: 'macos',
      status: 'failed',
      error: { kind: 'spawn', message: code ?? 'could not start osascript' },
    }
  }
}
