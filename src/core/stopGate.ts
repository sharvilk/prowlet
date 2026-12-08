// The one stop check in front of GitHub writes. A publish attempt is everything one call of the publisher does: the
// approval record, the first post, its retry without inline comments, the draft that stands in for a failed approval,
// and the reads that confirm them. The check is made once, at the attempt's first step: if a stop (SIGINT, SIGTERM or
// SIGHUP, which abort the signal the commands hold) was already asked for, nothing is sent and the write answers the
// `refused_after_stop` failure; once the attempt has begun, every later step goes through even if a stop arrives, so
// a half-done attempt is never left behind (an approval record with no approval on the pull request).
//
// Limit: `gateWriter` wraps the writer's own function properties (a class-based writer would not be covered).

import type { WriteFailure } from './review-writer-types.js'

/** What a refused call answers. Not an ambiguous failure: GitHub was never asked. */
export const REFUSED_AFTER_STOP: WriteFailure = {
  ok: false,
  kind: 'refused_after_stop',
  message: 'PRowlet was asked to stop, so nothing was sent to GitHub',
}

/** The decision for one attempt: made by the first `admit`, then fixed. */
export type AttemptGate = { admit(): boolean }

/**
 * The gate of one attempt. The first `admit` says no when a stop was already asked for, and says yes otherwise; after
 * a yes it always says yes, so an attempt that has begun finishes. Whatever would be the attempt's first step (the
 * publish step's approval record, or its first write) asks first.
 */
export function attemptGate(stop: AbortSignal): AttemptGate {
  let begun = false
  return {
    admit() {
      if (!begun && stop.aborted) return false
      begun = true
      return true
    },
  }
}

/** The same writer, each call of which asks the gate first and answers `REFUSED_AFTER_STOP` when it says no. */
export function gateWriter<W extends object>(writer: W, gate: AttemptGate): W {
  const gated = Object.entries(writer).map(([name, call]) => [
    name,
    (...args: unknown[]) =>
      gate.admit()
        ? (call as (...a: unknown[]) => unknown)(...args)
        : Promise.resolve(REFUSED_AFTER_STOP),
  ])
  return Object.fromEntries(gated) as W
}
