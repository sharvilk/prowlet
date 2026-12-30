// A review is written in a checkout under the temporary folder, so it can name a file by its full path there.
// Such a path becomes the repository's own path, which GitHub already shows:
//
//   <temp>/prowlet-workspaces/run-x/tree/src/a.ts ─► src/a.ts

/** The folder under the temporary folder that holds every review's checkout. */
export const WORKSPACE_FOLDER = 'prowlet-workspaces'

const CHECKOUT = new RegExp(`${WORKSPACE_FOLDER}/(?:run|check)-[A-Za-z0-9_-]+/tree/`, 'g')
// what cannot stand inside the folders above a checkout: where this ends, the path began
const BEFORE_PATH = /[\s'"\x60<>()[\]=,:;|]/

/** A file named by its place in a review checkout, as the repository names it. */
export function inRepositoryWords(text: string): string {
  if (!text.includes(WORKSPACE_FOLDER)) return text
  let out = ''
  let kept = 0
  for (const found of text.matchAll(CHECKOUT)) {
    let from = found.index
    while (from > kept && !BEFORE_PATH.test(text.charAt(from - 1))) from--
    const above = text.slice(from, found.index)
    // a flag or an emphasis mark glued before the path stays
    const lead = /^(?:-[A-Za-z]{1,16}|[*_~]+)(?=\/)/.exec(above)?.[0] ?? ''
    if (/^\/\//.test(above) && text.slice(Math.max(kept, from - 5), from) === 'file:') from -= 5
    out += text.slice(kept, from) + lead
    kept = found.index + found[0].length
  }
  return out + text.slice(kept)
}
