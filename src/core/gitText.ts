// The text rules shared by every read of a repository file straight from git (`REVIEW.md` and the repository's
// instruction files): what a blob's decoded text may be, how a tree listing is read, and where a cut may fall. Git
// hands over decoded text, so these are pure; the reads themselves are in `ports/`.
//
//   git ls-tree -z ──► parseTree ──► TreeEntry { mode, type, id, name }     isRegular: a file whose text may be read
//   git cat-file blob ──► inspectBlob ──► { text (BOM dropped), binary, hasReplacement }
//   a cut to a length ──► headOf (never ends inside a surrogate pair)

/** One entry of `git ls-tree`. */
export type TreeEntry = { mode: string; type: string; id: string; name: string }

/** The entries of `git ls-tree -z` output (one level, names relative to the listing); a record it cannot read is skipped. */
export function parseTree(lsTree: string): TreeEntry[] {
  const out: TreeEntry[] = []
  for (const raw of lsTree.split('\0')) {
    if (raw === '') continue
    const match = /^(\d{6}) (\w+) ([0-9a-f]{40,64})\t([\s\S]+)$/.exec(raw)
    if (match !== null) {
      out.push({
        mode: match[1] as string,
        type: match[2] as string,
        id: match[3] as string,
        name: match[4] as string,
      })
    }
  }
  return out
}

/** Whether a tree entry is a regular file (mode 100644 or 100755) whose text may be read. */
export function isRegular(entry: TreeEntry): boolean {
  return entry.type === 'blob' && (entry.mode === '100644' || entry.mode === '100755')
}

const BOM = String.fromCharCode(0xfeff)
const REPLACEMENT = String.fromCharCode(0xfffd)
const NUL_WINDOW = 8_000

/** What a blob's decoded text is: the text without a leading byte order mark, and what is wrong with it. */
type InspectedBlob = {
  text: string
  /** A NUL character in the first 8,000 characters. */
  binary: boolean
  /**
   * A replacement character anywhere. Git's bytes arrive already decoded, so a file that really holds U+FFFD cannot be
   * told from one that held an invalid byte; both are read as not valid UTF-8, the safe side.
   */
  hasReplacement: boolean
}

/** Drops a byte order mark at the start (how some editors save UTF-8) and flags binary and non-UTF-8 text. */
export function inspectBlob(rawText: string): InspectedBlob {
  const text = rawText.startsWith(BOM) ? rawText.slice(1) : rawText
  return {
    text,
    binary: text.slice(0, NUL_WINDOW).includes('\0'),
    hasReplacement: text.includes(REPLACEMENT),
  }
}

/** The first `max` code units of `text`, stepping back one when that would end in half of a surrogate pair. */
export function headOf(text: string, max: number): string {
  if (text.length <= max) return text
  const last = text.charCodeAt(max - 1)
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max)
}
