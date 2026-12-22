// How a flow tells a new notice from the one a step before it left on the screen. The window keeps an action's notice
// visible for 15 seconds, and it clears it only when the action's answer comes back, so two actions in a row that both say
// "your reason is kept as note" look the same to a check of the text alone: the check passes on the old sentence while the
// new action is still in flight. The page therefore counts every change to the notice, and a flow waits for a change it
// has not already seen.

/** Run in every new document: counts each change to the notice element, under a token that names the document. */
export const WATCH_NOTICE = `(() => {
  const state = { doc: Math.random(), seq: 0 }
  window.__notice = state
  const watch = () => {
    const el = document.getElementById('notice')
    if (el === null) return
    new MutationObserver(() => { state.seq += 1 }).observe(el, {
      childList: true,
      characterData: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['hidden'],
    })
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', watch)
  else watch()
})()`

/** What a flow has already taken from the notice: the document it was in and how many changes it had counted. */
export type NoticeSeen = { doc: number; seq: number }

/** Reads the page's counter. */
export const READ_NOTICE =
  'window.__notice === undefined ? null : { doc: window.__notice.doc, seq: window.__notice.seq }'

/**
 * The expression that is true once the notice is showing `part` and has changed since `seen` was read. A new document
 * (another token) has no earlier notice, so any matching one counts; with nothing seen yet, so does any.
 */
export const freshNotice = (part: string, seen: NoticeSeen | null): string => {
  const fresh =
    seen === null
      ? 'true'
      : `window.__notice === undefined || window.__notice.doc !== ${seen.doc} || window.__notice.seq > ${seen.seq}`
  return `(${fresh}) && !document.getElementById('notice').hidden && document.getElementById('notice').innerText.includes(${JSON.stringify(part)})`
}
