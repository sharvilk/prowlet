// Which window has a question that has not ended. A window is its session cookie, and a cookie is renewed while its
// window is in use, so one question is found by every value issued for that window. Kept in memory: a restart forgets
// it, and the store's rule of one question for each pull request still holds.
//
//   ask ──► start(cookie) ─► finish(asking, turn id)        or drop(asking) when nothing was stored
//   renewal ──► renew(old cookie) ─► the value last minted for this question under a minute ago, else a new one
//   each ask and renewal ──► prune: ended questions and expired cookies go
//
// Only a window with a question has entries, and a question gains at most one cookie a minute, however often an old
// cookie is sent again. A renewed value is used again, not rounded to the minute, which would give two windows renewed
// in one minute the same value. The rules that end a session are unchanged; a reused value was issued under a minute
// ago, so it expires that much sooner than a new one would.

/** A renewed cookie is given again to the same question's window for this long. */
export const RENEWAL_REUSE_MS = 60_000

export type Asking = {
  /** The stored turn's id; null while the question is being stored. */
  turn: number | null
  latest: { value: string; issuedAt: number } | null
}

export class AskWindows {
  private readonly cookies = new Map<string, { issuedAt: number; asking: Asking }>()

  /** How many cookie values are held. */
  get size(): number {
    return this.cookies.size
  }

  /** Whether the cookie's window has a question, as of the last `prune`. */
  has(cookie: string): boolean {
    return this.cookies.has(cookie)
  }

  start(cookie: string, issuedAt: number): Asking {
    const asking: Asking = { turn: null, latest: null }
    this.cookies.set(cookie, { issuedAt, asking })
    return asking
  }

  drop(asking: Asking): void {
    for (const [cookie, held] of this.cookies) {
      if (held.asking === asking) this.cookies.delete(cookie)
    }
  }

  /** `pending` is read only when something is held. */
  prune(now: number, ttlMs: number, pending: () => readonly { id: number }[]): void {
    if (this.cookies.size === 0) return
    const live = new Set(pending().map((turn) => turn.id))
    for (const [cookie, { issuedAt, asking }] of this.cookies) {
      const ended = asking.turn !== null && !live.has(asking.turn)
      if (ended || now - issuedAt >= ttlMs) this.cookies.delete(cookie)
    }
  }

  /** The value to renew `cookie` with; `mint` makes a new one, issued at `now`. */
  renew(cookie: string, now: number, mint: () => string): string {
    const held = this.cookies.get(cookie)
    if (held === undefined) return mint()
    const { asking } = held
    const { latest } = asking
    if (latest !== null && now >= latest.issuedAt && now - latest.issuedAt < RENEWAL_REUSE_MS) {
      return latest.value
    }
    const value = mint()
    asking.latest = { value, issuedAt: now }
    this.cookies.set(value, { issuedAt: now, asking })
    return value
  }
}
