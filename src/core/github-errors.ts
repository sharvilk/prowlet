import type { FailureKind, WatchFailure } from './watch-types.js'

/** A GitHub call that failed in a way the watcher can name. Messages never carry the token. */
export class GithubError extends Error {
  readonly kind: FailureKind
  readonly status: number | null
  readonly retryAfterMs: number | undefined
  /** True when PRowlet's own request reserve refused the call, not GitHub. */
  readonly reserved: boolean

  constructor(
    kind: FailureKind,
    message: string,
    extra: { status?: number; retryAfterMs?: number; reserved?: boolean } = {},
  ) {
    super(message)
    this.name = 'GithubError'
    this.kind = kind
    this.status = extra.status ?? null
    this.retryAfterMs = extra.retryAfterMs
    this.reserved = extra.reserved === true
  }

  toFailure(): WatchFailure {
    return {
      kind: this.kind,
      message: this.message,
      ...(this.retryAfterMs === undefined ? {} : { retryAfterMs: this.retryAfterMs }),
      ...(this.reserved ? { reserved: true } : {}),
    }
  }
}

/** The owner's token could not be had (`gh` missing, signed out, or it printed something unusable). */
export class TokenUnavailableError extends Error {
  /** True when the token was asked for a pinned account: the message is then one of the fixed account sentences. */
  readonly account: boolean

  constructor(message: string, options: { account?: boolean } = {}) {
    super(message)
    this.name = 'TokenUnavailableError'
    this.account = options.account === true
  }
}
