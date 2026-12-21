// An abort signal that counts the listeners attached to it and not yet removed or fired, for the tests that prove a
// long-lived signal is given back after each wait or request. It sees listeners only: `AbortSignal.any` keeps its
// record on a source without one, so the tests that guard against growth also check that it is never called.

export type WatchedSignal = {
  controller: AbortController
  signal: AbortSignal
  /** Listeners added and neither removed nor fired. */
  attached: () => number
}

export function watchedSignal(): WatchedSignal {
  const controller = new AbortController()
  const signal = controller.signal
  const live = new Set<unknown>()
  const add = signal.addEventListener.bind(signal)
  const remove = signal.removeEventListener.bind(signal)
  signal.addEventListener = ((...args: Parameters<AbortSignal['addEventListener']>) => {
    live.add(args[1])
    add(...args)
  }) as AbortSignal['addEventListener']
  signal.removeEventListener = ((...args: Parameters<AbortSignal['removeEventListener']>) => {
    live.delete(args[1])
    remove(...args)
  }) as AbortSignal['removeEventListener']
  add('abort', () => live.clear(), { once: true })
  return { controller, signal, attached: () => live.size }
}
