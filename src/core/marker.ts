// The hidden marker the publisher puts at the end of a review body, and how it is read back. A
// marker names the commit the review read. Anyone can paste a marker into their own comment, so a
// marker counts only when the account that wrote the body is the signed-in account. The publisher
// writes it; the publish step reads it back to take over its own pending review after a crash.
//
//   <!-- prowlet:reviewed-head=0123456789abcdef0123456789abcdef01234567 -->

const SHA = '(?:[0-9a-f]{40}|[0-9a-f]{64})'
const WELL_FORMED = new RegExp(`<!-- prowlet:reviewed-head=(${SHA}) -->`, 'g')
const ANY_OPENING = /<!--\s*prowlet/gi

/** The marker for a review of this head commit; null when it is not a full lower-case commit id. */
export function markerFor(head: string): string | null {
  return new RegExp(`^${SHA}$`).test(head) ? `<!-- prowlet:reviewed-head=${head} -->` : null
}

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
  return found[0]?.[1] ?? null
}

/** Lower-cases ASCII letters only, the way GitHub compares logins. */
export function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, (c) => c.toLowerCase())
}
