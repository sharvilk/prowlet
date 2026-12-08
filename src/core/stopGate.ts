// The one gate in front of every GitHub write. Once a stop has been asked for (SIGINT, SIGTERM or SIGHUP abort the
// signal the commands hold), a call that has not been sent yet is refused with the `stopped` failure and reaches
// nothing; a call already sent is not touched and finishes. Every write PRowlet makes goes through the writer
// that `app.approvalWriter(stop)` hands out, so this is the only place that has to look.

import type { WriteFailure } from './review-writer-types.js'

/** What a refused call answers. Not an ambiguous failure: GitHub was never asked. */
export const STOPPED_WRITE: WriteFailure = {
  ok: false,
  kind: 'stopped',
  message: 'PRowlet was asked to stop, so nothing was sent to GitHub',
}

/** The same writer, each of whose calls answers `STOPPED_WRITE` once `stop` is aborted. */
export function refuseWritesAfterStop<W extends object>(writer: W, stop: AbortSignal): W {
  const gated = Object.entries(writer).map(([name, call]) => [
    name,
    (...args: unknown[]) =>
      stop.aborted
        ? Promise.resolve(STOPPED_WRITE)
        : (call as (...a: unknown[]) => unknown)(...args),
  ])
  return Object.fromEntries(gated) as W
}
