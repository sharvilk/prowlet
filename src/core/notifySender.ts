// The sender that runs beside the loop. The loop kicks it at the top of every turn and goes on:
// the sender does its own work in the background, one pass at a time, so a notification that takes
// 22 seconds (a slow webhook) never delays a watch pass or a review.
//
//   loop turn ─► kick() ─► (not running? start a pass; running? note "once more")
//                              │
//                              ▼  one pass
//                      drain: each unsent row ─► notifier.send, at most SEND_LIMIT_MS ─► recorded
//                              │
//                              ▼  (after every send is out, so a slow GitHub never delays one)
//                      reminders: items waiting 4 h that nobody touched ─► one `reminder` row each
//                                     (GitHub read only for due items, a few per pass, stoppable)
//
// A sent row records `notifiedAt`. A row whose send failed or timed out is tried again after
// RETRY_AFTER_MS, up to MAX_SEND_ATTEMPTS, then it is recorded as handled (with a history line) so
// it cannot repeat forever. When one channel sent and the other did not, the row counts as sent,
// and the channel that did not take it is counted in the state database (`notifyFailures`) with one
// history line per episode, so `status` can say it is not working (a count for a channel the owner
// has switched off is dropped at the next send, even one with nothing to send). A row given up on is counted by `status` while it
// is still stored. A stop request ends the pass at once; a send in flight at that moment
// is left unrecorded, so the next start sends it again (one notification may then arrive twice,
// never none).

import type { NotificationStore } from './watch-ports.js'
import { eventOf, reminderNotification } from './notifications.js'
import type { StoredNotification } from './notifications.js'
import type { NotifierPort, Sleeper } from './ports.js'
import { remindersDue } from './reminder.js'
import type { Clock } from './ports.js'
import { readTouch } from './touched.js'
import type { GithubHttp } from './watch-ports.js'
import { channelName } from './notifyEvent.js'
import type { NotifyResult } from './notifyEvent.js'

/** Longer than the webhook's own worst case (10 s, a 2 s pause, 10 s) so a slow send is not cut short. */
export const SEND_LIMIT_MS = 30_000
export const MAX_SEND_ATTEMPTS = 3
export const RETRY_AFTER_MS = 5 * 60_000
/** Pull requests read per pass to see whether they were touched. */
export const MAX_TOUCH_READS = 5
export const TOUCH_RETRY_MS = 30 * 60_000
/** Rows sent per pass; the rest wait for the next turn. */
const SEND_BATCH = 20

export type SenderDeps = {
  store: NotificationStore
  notifier: NotifierPort
  github: GithubHttp
  clock: Clock
  /** Times a send out; separate from the loop's sleeper so the two never share a clock. */
  deadlines: Sleeper
  stop: AbortSignal
}

export type Sender = {
  /** Starts a pass in the background, or asks the running one to go round once more. Returns at once. */
  kick(): void
  /** Resolves when no pass is running. */
  settled(): Promise<void>
}

type SendOutcome = 'sent' | 'nothing_to_send' | 'failed' | 'stopped'
type Sent = { outcome: SendOutcome; results: readonly NotifyResult[] }

function classify(results: readonly NotifyResult[]): 'sent' | 'nothing_to_send' | 'failed' {
  if (results.some((r) => r.status === 'sent')) return 'sent'
  if (results.every((r) => r.status === 'unavailable')) return 'nothing_to_send'
  return 'failed'
}

export function createSender(deps: SenderDeps): Sender {
  const { store, clock, stop } = deps
  let running: Promise<void> | null = null
  let again = false

  async function sendWithLimit(row: StoredNotification): Promise<Sent> {
    const cancel = new AbortController()
    const onStop = (): void => cancel.abort()
    stop.addEventListener('abort', onStop, { once: true })
    if (stop.aborted) cancel.abort()
    let settled: readonly NotifyResult[] | null | undefined
    const sending = Promise.resolve()
      .then(() => deps.notifier.send(eventOf(row)))
      .then(
        (results) => {
          settled = results
        },
        () => {
          settled = null
        },
      )
    const limit = deps.deadlines.sleep(SEND_LIMIT_MS, cancel.signal)
    await Promise.race([sending, limit])
    stop.removeEventListener('abort', onStop)
    cancel.abort()
    if (settled === undefined) return { outcome: stop.aborted ? 'stopped' : 'failed', results: [] }
    return settled === null
      ? { outcome: 'failed', results: [] }
      : { outcome: classify(settled), results: settled }
  }

  /**
   * Keeps count of a channel that did not take notifications another channel delivered. The first
   * failure of an episode writes one history line; the rest are only counted, so a dead webhook
   * never grows the history. A channel that sends clears its count.
   */
  function noteChannels(
    row: StoredNotification,
    results: readonly NotifyResult[],
    now: number,
  ): void {
    const before = store.getState().notifyFailures
    const after = { ...before }
    // The results list exactly the channels the config turns on, so a count for any other channel
    // (one the owner has since switched off) is dropped here.
    const enabled = new Set<string>(results.map((r) => r.channel))
    for (const channel of Object.keys(after)) if (!enabled.has(channel)) delete after[channel]
    for (const result of results) {
      const known = after[result.channel]
      if (result.status === 'sent') delete after[result.channel]
      else if (result.status === 'failed') {
        after[result.channel] = {
          count: (known?.count ?? 0) + 1,
          firstAt: known?.firstAt ?? now,
          lastAt: now,
        }
        if (known === undefined) {
          store.addEvent(
            {
              kind: 'notification',
              repo: row.repo,
              number: row.number,
              headSha: row.headSha,
              detail: `${channelName(result.channel)} did not take a ${row.kind.replace('_', ' ')} notification, though another channel did; later ones are counted in \`prowlet status\`, not logged`,
            },
            now,
          )
        }
      }
    }
    if (JSON.stringify(after) !== JSON.stringify(before))
      store.patchState({ notifyFailures: after })
  }

  async function drain(): Promise<void> {
    for (const row of store.listUnsent(clock.now(), SEND_BATCH)) {
      if (stop.aborted) return
      const { outcome, results } = await sendWithLimit(row)
      if (outcome === 'stopped') return
      const now = clock.now()
      if (outcome === 'nothing_to_send') {
        store.markHandled(row.id, now)
        try {
          noteChannels(row, results, now)
        } catch {
          // only a hint for `status`
        }
      } else if (outcome === 'failed') {
        const result = store.markSendFailed(row.id, now, now + RETRY_AFTER_MS, MAX_SEND_ATTEMPTS)
        if (result === 'gave_up') {
          store.addEvent(
            {
              kind: 'notification',
              repo: row.repo,
              number: row.number,
              headSha: row.headSha,
              detail: `a ${row.kind.replace('_', ' ')} notification could not be sent; gave up after ${MAX_SEND_ATTEMPTS} tries`,
            },
            now,
          )
        }
      } else if (outcome === 'sent') {
        // Recorded first: a failure noting a channel must never leave the row unsent to go out again.
        store.markSent(row.id, now)
        try {
          noteChannels(row, results, now)
        } catch {
          // the channel count is only a hint for `status`; the next send tries again
        }
      }
    }
  }

  /** The read's answer, or undefined as soon as a stop request arrives, whatever the read is doing. */
  function untilStopped<T>(work: Promise<T>): Promise<T | undefined> {
    if (stop.aborted) return Promise.resolve(undefined)
    return new Promise<T | undefined>((resolve, reject) => {
      const onStop = (): void => resolve(undefined)
      stop.addEventListener('abort', onStop, { once: true })
      work.then(resolve, reject).finally(() => stop.removeEventListener('abort', onStop))
    })
  }

  /** Raises the reminders that are due; true when it raised any. */
  async function reminders(): Promise<boolean> {
    let raised = false
    const due = remindersDue(store.listWaiting(clock.now()), clock)
    let reads = 0
    for (const item of due) {
      if (stop.aborted || reads >= MAX_TOUCH_READS) return raised
      reads++
      const touch = await untilStopped(
        readTouch(deps.github, item, store.getState(), clock.now(), stop),
      )
      if (touch === undefined) return raised
      const now = clock.now()
      if (touch === 'touched') store.markTouched(item.id, now)
      else if (touch === 'untouched') {
        raised = store.raiseReminder(item.id, reminderNotification(item, now)) || raised
      } else store.deferTouchCheck(item.id, now + TOUCH_RETRY_MS)
    }
    return raised
  }

  async function pass(): Promise<void> {
    // A failure in either step must never reach the loop; the next turn tries again.
    try {
      await drain()
    } catch {
      // nothing to record: the unsent rows are still there
    }
    if (stop.aborted) return
    try {
      // Reminders come after every due send is out; the ones raised now go out straight away.
      if (await reminders()) await drain()
    } catch {
      // the items are still waiting
    }
  }

  return {
    kick() {
      if (stop.aborted) return
      if (running !== null) {
        again = true
        return
      }
      running = (async () => {
        do {
          again = false
          await pass()
        } while (again && !stop.aborted)
      })().finally(() => {
        running = null
      })
    },
    settled: () => running ?? Promise.resolve(),
  }
}
