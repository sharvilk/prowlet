// The one-reminder rule: a draft that is ready, or a decision that needs the owner, gets exactly one
// reminder once it has gone untouched for four hours. The caller keeps the three facts (when the event
// happened, when the owner last touched the pull request, whether a reminder was already sent) and
// asks here; nothing is stored in this file.

import type { Clock } from './ports.js'
import type { NotifyKind } from './notifyEvent.js'

export const REMINDER_AFTER_MS = 4 * 60 * 60 * 1000

/** The only kinds that wait on the owner, so the only kinds that are ever reminded. */
const WAITING_KINDS: readonly NotifyKind[] = ['draft_ready', 'needs_you']

export type WaitingItem = {
  kind: NotifyKind
  /** When the notification about it went out, in milliseconds since the epoch. */
  notifiedAt: number
  /** When it was last touched: the caller decides what counts (what GitHub shows, such as the pending review
   * submitted or deleted, the head moved or the pull request closed); null if never. */
  lastTouchedAt: number | null
  /** True once its reminder was sent. */
  reminded: boolean
}

/** True exactly when a reminder is due: waiting kind, not reminded, not touched since, and 4 hours or more old. */
export function shouldRemind(item: WaitingItem, now: number): boolean {
  if (!WAITING_KINDS.includes(item.kind)) return false
  if (item.reminded) return false
  if (item.lastTouchedAt !== null && item.lastTouchedAt >= item.notifiedAt) return false
  return now - item.notifiedAt >= REMINDER_AFTER_MS
}

/** The items whose reminder is due at the clock's current time, in the order given. */
export function remindersDue<T extends WaitingItem>(items: readonly T[], clock: Clock): T[] {
  const now = clock.now()
  return items.filter((item) => shouldRemind(item, now))
}
