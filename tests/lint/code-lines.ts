// The one comment stripper the source lints share. It walks the text once and keeps what a reader of the code
// sees: every string, template and regular-expression literal comes through untouched (a lint must still see a
// name written inside one), and only real comments go. So `'src/**/*.ts'`, `"/*"`, `" // "` and a template line
// that starts with `//` are code, and a comment is dropped wherever it really is.
//
// Known limits, in the lints' stated scope (honest code, not disguise):
//   - A `/` after `)`, `]` or `}` is read as division, so a regular expression written straight after the
//     condition of an `if (x) /re/.test(y)` is read as division; its body is then scanned as code, which can only
//     make a lint see more, never less.
//   - `${` inside a template opens code again, and a `}` closes it; braces are counted, text is not parsed beyond that.
//   - An unterminated string stops at the end of its line, as in the language.

const REGEX_KEYWORDS = new Set([
  'return',
  'typeof',
  'instanceof',
  'in',
  'of',
  'new',
  'delete',
  'void',
  'throw',
  'case',
  'do',
  'else',
  'yield',
  'await',
])

const WORD = /[\p{L}\p{N}_$]/u

/** The source with its comments removed; a block comment keeps its line breaks so the line count is unchanged. */
export function stripComments(source: string): string {
  let out = ''
  let i = 0
  // After a value (name, number, literal, closing bracket) a `/` divides; after anything else it opens a regex.
  let afterValue = false
  // One entry per open `{` (code) and per open `${` (template), so a `}` knows what it closes.
  const braces: ('block' | 'template')[] = []

  const copyQuoted = (quote: string): void => {
    out += source[i++]
    while (i < source.length && source[i] !== '\n') {
      const c = source[i] as string
      out += c
      i++
      if (c === '\\' && i < source.length && source[i] !== '\n') out += source[i++]
      else if (c === quote) return
    }
  }

  // Copies template text up to its closing backtick, or up to a `${`, which hands control back to the code walk.
  const copyTemplate = (): void => {
    while (i < source.length) {
      const c = source[i] as string
      if (c === '\\') {
        out += source.slice(i, i + 2)
        i += 2
      } else if (c === '`') {
        out += c
        i++
        afterValue = true
        return
      } else if (c === '$' && source[i + 1] === '{') {
        out += '${'
        i += 2
        braces.push('template')
        afterValue = false
        return
      } else {
        out += c
        i++
      }
    }
  }

  const copyRegex = (): boolean => {
    let j = i + 1
    let inClass = false
    while (j < source.length && source[j] !== '\n') {
      const c = source[j] as string
      if (c === '\\') j++
      else if (c === '[') inClass = true
      else if (c === ']') inClass = false
      else if (c === '/' && !inClass) {
        out += source.slice(i, j + 1)
        i = j + 1
        afterValue = true
        return true
      }
      j++
    }
    return false
  }

  while (i < source.length) {
    const c = source[i] as string
    const next = source[i + 1]
    if (c === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') i++
    } else if (c === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2)
      const stop = end === -1 ? source.length : end + 2
      out += ' ' + source.slice(i, stop).replace(/[^\n]/g, '')
      i = stop
    } else if (c === "'" || c === '"') {
      copyQuoted(c)
      afterValue = true
    } else if (c === '`') {
      out += c
      i++
      copyTemplate()
    } else if (c === '/' && !afterValue && copyRegex()) {
      // copied by copyRegex
    } else if (WORD.test(c)) {
      let j = i
      while (j < source.length && WORD.test(source[j] as string)) j++
      const word = source.slice(i, j)
      out += word
      i = j
      afterValue = !REGEX_KEYWORDS.has(word)
    } else if (c === '{') {
      braces.push('block')
      out += c
      i++
      afterValue = false
    } else if (c === '}') {
      out += c
      i++
      if (braces.pop() === 'template') copyTemplate()
      else afterValue = true
    } else {
      out += c
      i++
      if (c === ')' || c === ']') afterValue = true
      else if (!/\s/.test(c)) afterValue = false
    }
  }
  return out
}

/** The source without comments, as lines. */
export function codeLines(source: string): string[] {
  return stripComments(source).split('\n')
}
