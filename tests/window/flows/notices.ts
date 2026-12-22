// How a flow tells a new notice from the one a step before it left on the screen. The window keeps an action's notice
// visible until the next answer, a navigation, or 15 seconds, so two actions in a row that both say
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

/** What one read of the page returns: the notice's text and the counter, taken together. `doc` and `seq` are null when the counter is not installed. */
export type NoticeRead = { text: string; doc: number | null; seq: number | null }

/** Reads the notice's text and the page's counter in one evaluation, so the two describe the same moment. */
export const READ_NOTICE = `({
  text: document.getElementById('notice').hidden ? '' : document.getElementById('notice').innerText,
  doc: window.__notice === undefined ? null : window.__notice.doc,
  seq: window.__notice === undefined ? null : window.__notice.seq,
})`

/** What a wait needs of a page: the two calls `Page` in `page.ts` has. */
export type NoticePage = {
  waitFor(expression: string, what: string): Promise<void>
  eval<T = unknown>(expression: string): Promise<T>
}

/**
 * Makes the wait a flow uses: it waits for a notice containing `part` that changed after the last one taken from
 * the same page, then returns the notice's text and records what it took. Each page has its own record.
 */
export const noticeWaiter = <P extends NoticePage>(): ((
  page: P,
  part: string,
) => Promise<string>) => {
  const seenByPage = new WeakMap<P, NoticeSeen>()
  return async (page, part) => {
    await page.waitFor(freshNotice(part, seenByPage.get(page) ?? null), `the notice "${part}"`)
    const { text, doc, seq } = await page.eval<NoticeRead>(READ_NOTICE)
    if (doc !== null && seq !== null) seenByPage.set(page, { doc, seq })
    return text
  }
}

/**
 * The expression that is true once the notice is showing `part` and has changed since `seen` was read. A new document
 * (another token) has no earlier notice, so any matching one counts; with nothing seen yet, so does any. It is never
 * true when the counter is not installed in the document: a counter script that failed to install makes the wait time
 * out, so it cannot fall back to the text alone, which is what let an old notice pass.
 */
export const freshNotice = (part: string, seen: NoticeSeen | null): string => {
  const changed =
    seen === null
      ? 'true'
      : `window.__notice.doc !== ${seen.doc} || window.__notice.seq > ${seen.seq}`
  return `window.__notice !== undefined && (${changed}) && !document.getElementById('notice').hidden && document.getElementById('notice').innerText.includes(${JSON.stringify(part)})`
}
