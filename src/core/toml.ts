// A small, strict reader for the part of TOML that PRowlet's configuration uses. Anything it does
// not understand is an error that names the line (and the key, when there is one), never a guess,
// and an error never repeats a value: a webhook address is a secret.
//
//   text ──► tables  [a.b]  [a."c/d"]                     ─┐
//            keys    name  "quoted"  a.b.c  (dotted)       ├─► a plain object tree + the line of every key
//            values  "text"  'text'  42  -1  1.5  true     │
//                    ["a", "b"]  (a list of strings only)  ─┘
//
// A stray line (text with no `=`) is reported by its line number only, since it may be a pasted
// secret. The keys in the other messages come from the file too; the configuration layer prints
// one only when it is a setting PRowlet knows.
//
// Not supported, and rejected with a message that says so: arrays of tables, inline tables,
// multi-line strings, dates and times, lists of anything but strings, hex/octal/binary and
// underscores in numbers, and `inf`/`nan`.

export type TomlTable = { [key: string]: TomlValue }
export type TomlValue = string | number | boolean | readonly string[] | TomlTable

export type TomlError = {
  /** 1-based. */
  line: number
  /** The dotted key the problem is about, when there is one. */
  key: string | null
  message: string
}

export type TomlParsed = {
  value: TomlTable
  /** The line a key path (`['repos', 'acme/api', 'teams']`) was written on, joined with dots. */
  lines: ReadonlyMap<string, number>
}

export type TomlResult = { ok: true; parsed: TomlParsed } | { ok: false; error: TomlError }

class Stop extends Error {
  constructor(readonly error: TomlError) {
    super('toml')
  }
}

const STRAY_LINE = 'a line that is not `key = value`'
const STRAY_HEADER = 'a table header that is not `[name]`'
const BARE_KEY = /^[A-Za-z0-9_-]+$/
const INTEGER = /^[+-]?(?:0|[1-9][0-9]*)$/
const FLOAT = /^[+-]?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/
const ESCAPES: Readonly<Record<string, string>> = {
  b: '\b',
  t: '\t',
  n: '\n',
  f: '\f',
  r: '\r',
  '"': '"',
  '\\': '\\',
}

function newTable(): TomlTable {
  return Object.create(null) as TomlTable
}

function isTable(value: TomlValue | undefined): value is TomlTable {
  return typeof value === 'object' && !Array.isArray(value)
}

/** One line's cursor: the characters of the text after what has been read. */
class Reader {
  pos = 0
  constructor(
    public text: string,
    public line: number,
  ) {}

  peek(): string {
    return this.text.charAt(this.pos)
  }

  skipSpace(): void {
    while (this.peek() === ' ' || this.peek() === '\t') this.pos++
  }

  atEnd(): boolean {
    return this.pos >= this.text.length
  }
}

/** Reads `"basic"` or `'literal'` text at the cursor, which is on its opening quote. */
function readString(r: Reader, key: string | null): string {
  const quote = r.peek()
  r.pos++
  let out = ''
  for (;;) {
    if (r.atEnd()) {
      throw new Stop({ line: r.line, key, message: 'a text value is not closed (missing a quote)' })
    }
    const c = r.peek()
    if (c === quote) {
      r.pos++
      return out
    }
    if (quote === '"' && c === '\\') {
      const next = r.text.charAt(r.pos + 1)
      const simple = ESCAPES[next]
      if (simple !== undefined) {
        out += simple
        r.pos += 2
        continue
      }
      if (next === 'u' || next === 'U') {
        const width = next === 'u' ? 4 : 8
        const hex = r.text.slice(r.pos + 2, r.pos + 2 + width)
        const code = /^[0-9a-fA-F]+$/.test(hex) && hex.length === width ? parseInt(hex, 16) : NaN
        if (!Number.isNaN(code) && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)) {
          out += String.fromCodePoint(code)
          r.pos += 2 + width
          continue
        }
      }
      throw new Stop({ line: r.line, key, message: 'a text value has an escape that is not valid' })
    }
    if ((c.charCodeAt(0) < 32 && c !== '\t') || c.charCodeAt(0) === 0x7f) {
      throw new Stop({ line: r.line, key, message: 'a text value holds a control character' })
    }
    out += c
    r.pos++
  }
}

function readKeyPart(r: Reader): string {
  const c = r.peek()
  if (c === '"' || c === "'") return readString(r, null)
  const start = r.pos
  while (/[A-Za-z0-9_-]/.test(r.peek())) r.pos++
  const word = r.text.slice(start, r.pos)
  if (!BARE_KEY.test(word)) {
    throw new Stop({
      line: r.line,
      key: null,
      message: 'a key must be plain letters, digits, - or _, or be written in quotes',
    })
  }
  return word
}

function readKeyPath(r: Reader, stopAt: (c: string) => boolean, stray: string): string[] {
  const parts: string[] = []
  for (;;) {
    r.skipSpace()
    parts.push(readKeyPart(r))
    r.skipSpace()
    if (r.peek() === '.') {
      r.pos++
      continue
    }
    if (stopAt(r.peek())) return parts
    // Not the text itself: a stray line can be a pasted secret.
    throw new Stop({ line: r.line, key: null, message: stray })
  }
}

/** The text of a scalar up to a comment or the end of the line. */
function bareWord(r: Reader): string {
  const start = r.pos
  while (!r.atEnd() && r.peek() !== '#' && r.peek() !== ',' && r.peek() !== ']') r.pos++
  return r.text.slice(start, r.pos).trim()
}

function scalar(word: string, line: number, key: string): string | number | boolean {
  if (word === 'true') return true
  if (word === 'false') return false
  if (INTEGER.test(word)) {
    const n = Number(word)
    if (Number.isSafeInteger(n)) return n
    throw new Stop({ line, key, message: 'a number is too large' })
  }
  if (FLOAT.test(word)) {
    const n = Number(word)
    if (Number.isFinite(n)) return n
    throw new Stop({ line, key, message: 'a number is too large' })
  }
  throw new Stop({
    line,
    key,
    message:
      'the value is not understood: write true or false, a number, text in quotes or a list of text in quotes',
  })
}

type Source = { lines: string[]; index: number }

function readValue(r: Reader, key: string, source: Source): TomlValue {
  r.skipSpace()
  const c = r.peek()
  if (c === '"' || c === "'") {
    if (r.text.startsWith(c.repeat(3), r.pos)) {
      throw new Stop({ line: r.line, key, message: 'multi-line text is not supported' })
    }
    return readString(r, key)
  }
  if (c === '{') {
    throw new Stop({ line: r.line, key, message: 'inline tables are not supported: use a [table]' })
  }
  if (c === '[') return readList(r, key, source)
  return scalar(bareWord(r), r.line, key)
}

/** A list of text in quotes; it may run over several lines, with comments and a trailing comma. */
function readList(r: Reader, key: string, source: Source): readonly string[] {
  r.pos++
  const items: string[] = []
  let afterItem = false
  for (;;) {
    for (;;) {
      r.skipSpace()
      if (!r.atEnd() && r.peek() !== '#') break
      source.index++
      if (source.index >= source.lines.length) {
        throw new Stop({ line: r.line, key, message: 'a list is not closed (missing ])' })
      }
      r.text = source.lines[source.index] as string
      r.line = source.index + 1
      r.pos = 0
    }
    const c = r.peek()
    if (c === ']') {
      r.pos++
      return items
    }
    if (c !== '"' && c !== "'") {
      throw new Stop({ line: r.line, key, message: 'a list may hold only text in quotes' })
    }
    if (afterItem) {
      throw new Stop({ line: r.line, key, message: 'list items must be separated by commas' })
    }
    if (r.text.startsWith(c.repeat(3), r.pos)) {
      throw new Stop({ line: r.line, key, message: 'multi-line text is not supported' })
    }
    items.push(readString(r, key))
    r.skipSpace()
    if (r.peek() === ',') {
      r.pos++
      afterItem = false
      continue
    }
    if (r.peek() === ']' || r.atEnd() || r.peek() === '#') {
      afterItem = true
      continue
    }
    throw new Stop({ line: r.line, key, message: 'list items must be separated by commas' })
  }
}

function descend(
  root: TomlTable,
  path: readonly string[],
  line: number,
  fullKey: string,
  implicit: Set<TomlTable>,
  dotted?: Set<TomlTable>,
): TomlTable {
  let table = root
  for (const part of path) {
    const next = table[part]
    if (next === undefined) {
      const made = newTable()
      table[part] = made
      implicit.add(made)
      dotted?.add(made)
      table = made
    } else if (isTable(next)) {
      table = next
    } else {
      throw new Stop({ line, key: fullKey, message: 'the key is already used by a value' })
    }
  }
  return table
}

export function parseToml(text: string): TomlResult {
  const root = newTable()
  const lines = new Map<string, number>()
  const implicit = new Set<TomlTable>()
  const defined = new Set<TomlTable>()
  const viaDotted = new Set<TomlTable>()
  if (text.charCodeAt(0) === 0xfeff) {
    return {
      ok: false,
      error: {
        line: 1,
        key: null,
        message: 'the file starts with a byte-order mark; save it as plain UTF-8',
      },
    }
  }
  const source: Source = { lines: text.replace(/\r\n/g, '\n').split('\n'), index: 0 }
  const lone = source.lines.findIndex((l) => l.includes('\r'))
  if (lone >= 0) {
    return {
      ok: false,
      error: {
        line: lone + 1,
        key: null,
        message: 'a line must end with a newline, not a lone carriage return',
      },
    }
  }
  let current = root
  let currentPath: string[] = []
  try {
    for (; source.index < source.lines.length; source.index++) {
      const raw = source.lines[source.index] as string
      const lineNo = source.index + 1
      const r = new Reader(raw, lineNo)
      r.skipSpace()
      if (r.atEnd() || r.peek() === '#') continue

      if (r.peek() === '[') {
        if (raw.trimStart().startsWith('[[')) {
          throw new Stop({ line: lineNo, key: null, message: 'arrays of tables are not supported' })
        }
        r.pos++
        const path = readKeyPath(r, (ch) => ch === ']', STRAY_HEADER)
        r.pos++
        r.skipSpace()
        if (!r.atEnd() && r.peek() !== '#') {
          throw new Stop({
            line: lineNo,
            key: path.join('.'),
            message: 'unexpected text after a table name',
          })
        }
        const fullKey = path.join('.')
        const parent = descend(root, path.slice(0, -1), lineNo, fullKey, implicit)
        const last = path[path.length - 1] as string
        const existing = parent[last]
        let table: TomlTable
        if (existing === undefined) {
          table = newTable()
          parent[last] = table
        } else if (
          isTable(existing) &&
          implicit.has(existing) &&
          !defined.has(existing) &&
          !viaDotted.has(existing)
        ) {
          table = existing
        } else {
          throw new Stop({ line: lineNo, key: fullKey, message: 'the table is defined twice' })
        }
        defined.add(table)
        lines.set(fullKey, lineNo)
        current = table
        currentPath = path
        continue
      }

      const keyPath = readKeyPath(r, (ch) => ch === '=', STRAY_LINE)
      r.pos++
      const dotted = [...currentPath, ...keyPath].join('.')
      const target = descend(current, keyPath.slice(0, -1), lineNo, dotted, implicit, viaDotted)
      const last = keyPath[keyPath.length - 1] as string
      if (target[last] !== undefined) {
        throw new Stop({ line: lineNo, key: dotted, message: 'the key is set twice' })
      }
      const value = readValue(r, dotted, source)
      r.skipSpace()
      if (!r.atEnd() && r.peek() !== '#') {
        throw new Stop({ line: r.line, key: dotted, message: 'unexpected text after the value' })
      }
      target[last] = value
      lines.set(dotted, lineNo)
    }
  } catch (error) {
    if (error instanceof Stop) return { ok: false, error: error.error }
    throw error
  }
  return { ok: true, parsed: { value: root, lines } }
}
