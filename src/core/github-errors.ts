import type { FailureKind, WatchFailure } from './watch-types.js'

/** A GitHub call that failed in a way the watcher can name. Messages never carry the token. */
export class GithubError extends Error {
  readonly kind: FailureKind
  readonly status: number | null
  readonly retryAfterMs: number | undefined

  constructor(
    kind: FailureKind,
    message: string,
    extra: { status?: number; retryAfterMs?: number } = {},
  ) {
    super(message)
    this.name = 'GithubError'
    this.kind = kind
    this.status = extra.status ?? null
    this.retryAfterMs = extra.retryAfterMs
  }

  toFailure(): WatchFailure {
    return {
      kind: this.kind,
      message: this.message,
      ...(this.retryAfterMs === undefined ? {} : { retryAfterMs: this.retryAfterMs }),
    }
  }
}

/** The owner's token could not be had (`gh` missing, signed out, or it printed something unusable). */
export class TokenUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TokenUnavailableError'
  }
}
