// What the cleaned text of a finding may never hold, as a checker the cleaner's tests share. The
// checks look at the text the way a GFM renderer would after the cleaner's escapes: an escaped
// character is literal, the cleaner's own span is code, and nothing else may be Markdown or HTML
// syntax. The home-path checks read the rendered text and exempt only a path that was already glued
// to a word in the INPUT (`a/Users/someone` is a folder of a repository, not a home folder); a glue
// that the cleaner itself made, by escaping or wrapping, never excuses a path.

export const ALNUM = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'

export const body36 = (seed: number): string => {
  let out = ''
  let x = seed
  for (let i = 0; i < 36; i++) {
    x = (x * 1103515245 + 12345) & 0x7fffffff
    out += ALNUM.charAt(x % ALNUM.length)
  }
  return out
}

export const TOKEN_BODY = body36(7)
export const prefix = 'gh' + 'p_'
export const TOKEN = prefix + TOKEN_BODY

// Stands in for an escape or a span while the rest is checked.
const PLACE = String.fromCharCode(1)

const SPAN =
  /^(?:[\w.+-]+@[\w.-]+(?:\/[\w.-]+)?|@[\w-]+\/[\w.-]+@[\w.-]+(?:\/[\w.-]+)?|@[\w-]+(?:\/[\w.-]+)?|(?:[\w-]+\/[\w.-]+)?#\d+|GH-\d+)$/i

// Where the redactor looks for a home path: not after a word character, a dot, a slash, a tilde or a dash.
const UNGLUED_HOME = /(?<![\w.~-])(?<![\w.~-]\/)\/Users\/someone/

// Zero-width, bidirectional, joiner and variation-selector characters, built from code points so this
// file holds no invisible character.
const HIDDEN = new RegExp(
  '[' +
    [
      [0x200b, 0x200f],
      [0x2060, 0x2064],
      [0xfe00, 0xfe0f],
      [0xfeff, 0xfeff],
    ]
      .map(([from, to]) => String.fromCharCode(from ?? 0) + '-' + String.fromCharCode(to ?? 0))
      .join('') +
    ']',
  'g',
)

/** The input as a reader sees it: invisible characters gone, references decoded, backslash escapes dropped. */
function readInput(input: string): string {
  return input
    .replace(HIDDEN, '')
    .replace(/&sol;/g, '/')
    .replace(/&#x([0-9a-fA-F]{1,6});/g, (_all, hex: string) =>
      String.fromCodePoint(parseInt(hex, 16)),
    )
    .replace(/&#([0-9]{1,7});/g, (_all, dec: string) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/\\([!-/:-@[-`{-~])/g, '$1')
}

/** The cleaned text as a renderer shows it: escapes dropped, the cleaner's spans replaced by what is inside. */
function rendered(text: string): string {
  return text.replace(/\\([\\[\]`~*_$])/g, '$1').replace(/`([^`]*)`/g, '$1')
}

export function problems(text: string, input = ''): string[] {
  const found: string[] = []
  const unescaped = text.replace(/\\[\\[\]`~*_$]/g, PLACE)
  const spans = unescaped.match(/`[^`]*`/g) ?? []
  for (const span of spans) {
    if (!SPAN.test(span.slice(1, -1))) found.push(`a code span that holds ${span}`)
  }
  const outside = unescaped.replace(/`[^`]*`/g, PLACE)
  if (/[[\]<>`~*_$]/.test(outside)) found.push('an unescaped [ ] < > ` ~ * _ or $')
  if (/&(?!amp;|lt;|gt;)/.test(outside)) found.push('an & that is not an entity of the cleaner')
  if (/\]\s*[([]/.test(unescaped)) found.push('](')
  if (/@[A-Za-z0-9]/.test(outside)) found.push('a live mention')
  if (/#\d/.test(outside)) found.push('a live reference')
  if (/\bGH-\d/i.test(outside)) found.push('a live GH- reference')
  if (/:\/\/|evil\.example|\/\/[a-z0-9-]+\.[a-z]/i.test(outside)) found.push('an address')
  if (text.includes(TOKEN_BODY)) found.push('the token')
  if (/^[ \t>#+-]*[/@][A-Za-z0-9_]/m.test(text)) found.push('a line that starts like a bot command')
  // Every home path in the output must be one that the input already had glued to a word.
  const count = (text: string, pattern: RegExp): number => text.match(pattern)?.length ?? 0
  const read = readInput(input)
  const glued = count(read, /\/Users\/someone/g) - count(read, new RegExp(UNGLUED_HOME, 'g'))
  const shown = rendered(text)
  if (count(shown, /\/Users\/someone/g) > glued) found.push('a home path')
  if (glued === 0 && /\.ssh|id_rsa/.test(shown))
    found.push('a file of a home folder (.ssh or id_rsa)')
  return found
}
