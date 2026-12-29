// Whether a file name from outside can be shown, or linked to, as it is.

import { removeAddresses, stripHidden } from './markup.js'
import { redactHomePaths, redactSecrets } from './redact.js'

const MARKUP_IN_PATH = /[<>`]|\]\(/

const hasControl = (text: string): boolean =>
  [...text].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f)

/**
 * Whether a path is plain text a page can show as it is. A pull request chooses its file names, so a name
 * that holds a hidden or direction-changing character, HTML, a Markdown link, a code span, an address, a secret or a
 * home path is not repeated back; ordinary punctuation (underscores, brackets, `#`, `@`) is fine.
 */
export function isPlainPath(
  path: string,
  /** A file of the diff or of the commit: a plain path whatever it is called, as GitHub already shows it. */
  known = false,
): boolean {
  return (
    stripHidden(path).text === path &&
    !MARKUP_IN_PATH.test(path) &&
    !hasControl(path) &&
    redactSecrets(path).count === 0 &&
    (known || redactHomePaths(path).count === 0) &&
    removeAddresses(path).count === 0
  )
}
