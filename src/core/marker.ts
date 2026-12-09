// The hidden marker the publisher puts at the end of a review body, and how it is read back. A
// marker names the commit the review read. Anyone can paste a marker into their own comment, so a
// marker counts only when the account that wrote the body is the signed-in account. The publisher
// writes it; the publish step reads it back to take over its own pending review after a crash.
//
//   <!-- prowlet:reviewed-head=0123456789abcdef0123456789abcdef01234567 -->
//   <!-- prowlet:reviewed-head=0123456789abcdef0123456789abcdef01234567 again=2 -->
//
// The second form is a review the owner asked for again at the same head: `again` counts those asks.
// A marker without it is the first review of the head (`again` 0), so older reviews read as they did.

const SHA = '(?:[0-9a-f]{40}|[0-9a-f]{64})'
const WELL_FORMED = new RegExp(
  `<!-- prowlet:reviewed-head=(${SHA})(?: again=([1-9][0-9]{0,5}))? -->`,
  'g',
)
const ANY_OPENING = /<!--\s*prowlet/gi

/** The marker for a review of this head commit, the `again`th one the owner asked for (0 for the first); null when the head is not a full lower-case commit id or `again` is not a whole number up to 999999. */
export function markerFor(head: string, again = 0): string | null {
  if (!new RegExp(`^${SHA}$`).test(head)) return null
  if (!Number.isInteger(again) || again < 0 || again > 999_999) return null
  return `<!-- prowlet:reviewed-head=${head}${again === 0 ? '' : ` again=${again}`} -->`
}

/** A marker read back: the reviewed head and which review of it this is (0 for the first). */
export type ReadMarker = { head: string; again: number }

/**
 * The reviewed head commit named by the body's marker, or null. Null unless the body holds exactly
 * one marker, written exactly in the format above, and the author is the viewer (logins compared
 * without regard to case, ASCII letters only, as GitHub logins are; an unknown author or viewer never
 * matches), and the marker is the body's last non-blank line, where the publisher always puts it. A
 * marker anywhere else, such as inside quoted pull-request text, does not count.
 */
export function readMarker(
  body: string,
  authorLogin: string | null,
  viewerLogin: string | null,
): string | null {
  return readMarkerFull(body, authorLogin, viewerLogin)?.head ?? null
}

/** `readMarker`, with which review of the head the marker names. */
export function readMarkerFull(
  body: string,
  authorLogin: string | null,
  viewerLogin: string | null,
): ReadMarker | null {
  if (authorLogin === null || viewerLogin === null || authorLogin === '' || viewerLogin === '') {
    return null
  }
  if (asciiLower(authorLogin) !== asciiLower(viewerLogin)) return null
  if ((body.match(ANY_OPENING) ?? []).length !== 1) return null
  const found = [...body.matchAll(WELL_FORMED)]
  if (found.length !== 1) return null
  const lastLine = body
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
    .at(-1)
  if (lastLine?.trim() !== found[0]?.[0]) return null
  const head = found[0]?.[1]
  return head === undefined ? null : { head, again: Number(found[0]?.[2] ?? 0) }
}

/** Lower-cases ASCII letters only, the way GitHub compares logins. */
export function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, (c) => c.toLowerCase())
}
