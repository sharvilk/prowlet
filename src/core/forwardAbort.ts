// Ends a per-call controller when a long-lived signal aborts, and gives the long-lived signal back afterwards.
//
//   long-lived `source` ──abort──► [one listener, added now] ──► `target.abort()`
//                                        └─ removed by the returned function, on every path out of the call
//
// `AbortSignal.any([source, fresh])` looks shorter but keeps a record on `source` for every composite it makes until
// `source` aborts, so a service that waits on its stop signal every two seconds grows for as long as it runs. Here the
// only thing that touches `source` is one listener that the call removes itself.

/** Aborts `target`, with `source`'s reason, when `source` aborts (at once when it already has); call the result when the call ends. */
export function forwardAbort(source: AbortSignal, target: AbortController): () => void {
  if (source.aborted) {
    target.abort(source.reason)
    return () => undefined
  }
  const onAbort = (): void => target.abort(source.reason)
  source.addEventListener('abort', onAbort, { once: true })
  return () => source.removeEventListener('abort', onAbort)
}
