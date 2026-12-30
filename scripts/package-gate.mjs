// The tarball gate: what `npm publish` would ship from a folder must be the public package and
// nothing else. `checkPackage` is pure (a file list, a reader, a parsed package.json) so the tests can
// feed it planted files; run as a script it asks npm for the real list and reads the files from disk.
//
//   node scripts/package-gate.mjs [--require-needles] <package folder>
//                                                       exit 0 clean, 1 with one line per problem
//
// Private needles (names and phrases that must never ship, and so are never committed) come from the
// LEAK_SCAN_EXTRA environment variable (one needle per line), else from the gitignored `.leak-needles` file
// at the repository root (same format). A needle is a case-insensitive literal. `--require-needles` makes
// the run fail when none is configured; without it the shape rules run and one line says the needles were
// not checked.
//
// What it enforces, one rule per problem name:
//   path        a packed path outside bin/, dist/, README.md, LICENSE, NOTICE and package.json
//   font        a bundled font file (one of the seven named in FONT_FILES) that is not a woff2 file; a woff2 file under
//               any other name is scanned like any other file
//   dist        a source map, type declaration, .ts or .md file inside dist/
//   binary      a file with a NUL byte that is not one of the exact files BINARY_FILES allows (today the menu bar's 20
//               owl pictures and the window's seven fonts, by exact name); any other file under dist/menubar-tiles; or
//               an allowed picture that is not a plain PNG: IHDR first, at least one IDAT, IEND last with length 0, only
//               the image chunks, each chunk of bounded size, so no text chunk can carry metadata or a private string.
//               The private needles are also searched in each allowed file's raw bytes. Known limit: the picture's
//               compressed image data is not decompressed, so text hidden inside it would not be found by the needle scan
//   leak        a planning id or a private pointer in any packed text file (patterns below; the README may show the
//               repository's own pictures by their full address); an email address or a
//               URL other than the licence's in NOTICE, or any at all in package.json beyond the three repository
//               fields below (no contact line)
//   needle      a private needle (see above) in any packed file; the report never repeats the needle
//   local       a home or temporary-folder path, or a token, in any packed text file, whatever the needles are;
//               the placeholders comments use (PLACEHOLDER_NAMES) pass, and the report never repeats a hit
//   needles     --require-needles was given and no needle is configured
//   readme-link a relative link in the README (npm shows the page away from the repository, so it is dead)
//   license     the LICENSE is not the Apache License 2.0, or lacks the copyright line
//   manifest    package.json is private (only the repository root is; the staged copy must not be), lacks the exact repository, homepage and bugs values below, has another licence, or has an author that is not exactly the owner's plain name, or has scripts or any dependency field
import { Buffer } from 'node:buffer'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { identityOf, loadIdentity } from './release-identity.mjs'

export { identityOf, loadIdentity }

/** The owl's states and the pixel sizes of each one's picture; a test pins the states to the source's own list. */
export const TILE_STATES = [
  'idle',
  'needs',
  'reviewing',
  'needs-reviewing',
  'waiting',
  'retrying',
  'quiet',
  'approved',
  'paused',
  'problem',
]
export const TILE_SIZES = [20, 40]
const TILES_FOLDER = 'dist/menubar-tiles/'
const TILE_PATHS = new Set(
  TILE_STATES.flatMap((state) => TILE_SIZES.map((size) => `${TILES_FOLDER}${state}-${size}.png`)),
)

/** The chunks of a plain picture. A text chunk (tEXt, iTXt, zTXt) or an unknown one could carry anything, so it is refused. */
const PNG_CHUNKS = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'sRGB', 'gAMA', 'pHYs'])
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
/** No chunk of a tile may be bigger than this (the biggest tile is a few KiB in all). */
const PNG_CHUNK_MAX = 65536

/** A file is binary when a NUL byte shows in its first 8000 bytes: the rule `leak-scan.mjs` uses to skip one. */
const isBinary = (text) => text.slice(0, 8000).includes('\0')

/** What is wrong with a picture's bytes, as a sentence; null when it is a plain PNG that ends where its chunks end. */
export function pictureProblem(bytes) {
  if (bytes.length < 20 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return 'is not a PNG'
  let at = 8
  let first = true
  let images = 0
  let last = ''
  while (at + 12 <= bytes.length) {
    const size = bytes.readUInt32BE(at)
    last = bytes.toString('latin1', at + 4, at + 8)
    if (!PNG_CHUNKS.has(last)) return `has a ${JSON.stringify(last)} chunk, which could carry text`
    if (first && last !== 'IHDR') return 'does not start with its IHDR chunk'
    first = false
    if (size > PNG_CHUNK_MAX || at + 12 + size > bytes.length)
      return `has a ${last} chunk that is too big or runs past the end`
    if (last === 'IDAT') images += 1
    if (last === 'IEND' && size !== 0) return 'has an IEND chunk that is not empty'
    at += 12 + size
    if (last === 'IEND') break
  }
  if (last !== 'IEND' || at !== bytes.length) return 'does not end with its IEND chunk'
  if (images === 0) return 'has no image data'
  return null
}

/** The woff2 file signature; a bundled font that lacks it is refused. */
const WOFF2_MAGIC = 'wOF2'
function fontProblem(bytes) {
  return bytes.subarray(0, WOFF2_MAGIC.length).toString('latin1') === WOFF2_MAGIC
    ? null
    : 'does not start with the woff2 signature'
}

/**
 * The files with a NUL byte a package may hold, as one table: a name test and what each such file must satisfy. A
 * file that is binary and matches no entry fails `binary`. Each entry names the rule its problem is reported under;
 * `readAsText` says whether a refused file is also read as text (a font that is not a font may hide anything).
 */
const BINARY_FILES = [
  {
    kind: "the menu bar's owl pictures",
    rule: 'binary',
    allows: (path) => TILE_PATHS.has(path),
    problem: pictureProblem,
    readAsText: false,
  },
  {
    kind: "the window's bundled fonts",
    rule: 'font',
    allows: (path) => FONT_PATHS.has(path),
    problem: fontProblem,
    readAsText: true,
  },
]

const ALLOWED_TOP = new Set(['README.md', 'LICENSE', 'NOTICE', 'package.json'])
const ALLOWED_DIRS = ['bin/', 'dist/']
/**
 * The window's bundled fonts, by their path under dist/window/: binary files, so the text rules (ids, pointers,
 * needles) cannot read them; their licences are text and are scanned. Only these exact names are exempt, and only
 * while the file starts with the woff2 signature; the same list is `FONT_FILES` in src/core/localApi.ts, and a test
 * keeps the two equal.
 */
export const FONT_FILES = [
  'fonts/inter-latin-400-normal.woff2',
  'fonts/inter-latin-500-normal.woff2',
  'fonts/inter-latin-600-normal.woff2',
  'fonts/inter-latin-700-normal.woff2',
  'fonts/JetBrainsMono-Regular.woff2',
  'fonts/JetBrainsMono-Medium.woff2',
  'fonts/JetBrainsMono-Bold.woff2',
]
const FONT_PATHS = new Set(FONT_FILES.map((file) => `dist/window/${file}`))

/** The only names a comment or the README may put after /Users/ or /home/: each is plainly an example. */
export const PLACEHOLDER_NAMES = ['...', '<name', 'name', 'x', 'you']
// also with escaped slashes (`\/Users\/name`)
const HOME_IN_PACKAGE =
  /(?:\\?\/(?:Users|USERS|home)\\?\/|[A-Za-z]:\\{1,2}Users\\{1,2})(\.\.\.|<name|[A-Za-z0-9_][A-Za-z0-9_.-]*)/g
const LOCAL_SHAPES = [
  {
    name: 'temporary folder',
    re: /\/var\/folders\/[\w+-]{2}\/[\w+-]{6,}|\/tmp\/claude-\d+/,
  },
  { name: 'Claude folder', re: /(?<![A-Za-z0-9-])-Users-(?!name-)[a-z][a-z0-9_.]*-[a-z]/ },
  // a mounted disk named like a person's or a company's, and a computer named after its owner
  { name: 'volume path', re: /(?<![\w.~-])\/Volumes\/[A-Z][A-Za-z0-9]{2,}/ },
  {
    name: 'computer name',
    re: /(?<![A-Za-z0-9/])[A-Z][a-z]+s-(?:MacBook|iMac|Mac-mini|Mac-Studio)/,
  },
  // The token prefixes are those of the rules in src/core/redact.ts, copied because this script also runs where
  // nothing is built (leak-scan.mjs imports it with no install). Its generic `sk-`, JWT, bearer and URL-password rules
  // are left out, because their shapes also fit ordinary code and examples, and so are its ways to read a token that
  // is written in another encoding.
  {
    name: 'private key',
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY/,
  },
  {
    name: 'token',
    re: /gh[pousr]_[A-Za-z0-9]{16,}|github_pat_\w{16,}|sk-ant-[\w-]{16,}|npm_[A-Za-z0-9]{36}|AIza[\w-]{35}|(?:AKIA|ASIA|AGPA|AIDA|AROA|ANPA|ANVA|AIPA)[A-Z0-9]{16}(?![A-Za-z0-9])|sk-(?:proj|svcacct|admin)-[\w-]{32,}|xapp-[\w-]{10,}|glpat-[\w-]{20,}|[sr]k_live_[A-Za-z0-9]{16,}|xox[abeprs]-[\w-]{10,}|hooks\.slack\.com\/services\/T[A-Za-z0-9]{4,}/,
  },
  {
    name: 'token',
    re: /(?<![A-Za-z0-9])aws[\w\s.-]{0,24}(?:secret|key)[\w\s.-]{0,24}["']?\s*[:=]\s*["']?[A-Za-z0-9/+=]{40}(?![A-Za-z0-9/+=])/i,
  },
]
/** Never in the published manifest: what npm would run on install, or install beside the package. */
const FORBIDDEN_FIELDS = [
  'scripts',
  'dependencies',
  'optionalDependencies',
  'peerDependencies',
  'bundleDependencies',
  'bundledDependencies',
]

/** One message per line of a packed file that names a home or temporary folder, or holds a token. */
function localFindings(path, text) {
  const messages = []
  text.split('\n').forEach((line, index) => {
    const home = [...line.matchAll(HOME_IN_PACKAGE)].some(
      // a name at the end of a sentence carries its full stop
      (m) => ![m[1], m[1]?.replace(/\.+$/, '')].some((name) => PLACEHOLDER_NAMES.includes(name)),
    )
    const found = [
      ...(home ? ['home path'] : []),
      ...LOCAL_SHAPES.filter((shape) => shape.re.test(line)).map((shape) => shape.name),
    ]
    for (const name of found) messages.push(`${path}:${index + 1} carries a ${name}`)
  })
  return messages
}

/**
 * Planning ids and private pointers. `skip` lists files where the pattern is expected: the owner's
 * name belongs in the LICENSE and the NOTICE, and in package.json's `author` field (see withoutAuthor). A bare letter-and-digits id (F3, V1) is a review finding id, so it is
 * a leak, except the tokens in LOOKALIKES that mean something else in the shipped code.
 */
const buildLeaks = (identity) => [
  { name: 'requirement id', re: /\bR[0-9]{1,2}[a-z]?\b/ },
  { name: 'decision id', re: /\bD-0[0-9]{2}\b/ },
  { name: 'ledger id', re: /\bL-[0-9]{2,4}\b/ },
  { name: 'probe id', re: /\bP-[0-9]{1,2}\b/ },
  { name: 'review round', re: /plan[- ]review|red[- ]team|\b[Pp]hase [0-9]/ },
  {
    name: 'internal doc',
    re: /docs\/internal|\bPRD\b|DECISIONS|[0-9][0-9]-(?:PATH|ROADMAP|NORTH|ARCH|REVIEW|APPROVAL|PRODUCT)|99-ROADMAP/,
  },
  { name: 'private repository', re: new RegExp(escapeRegExp(identity.handle), 'i') },
  {
    name: 'owner name',
    re: new RegExp(escapeRegExp(identity.ownerName), 'i'),
    skip: ['LICENSE', 'NOTICE'],
  },
  { name: 'plan id', re: /\b[PLQAS][0-9]{1,2}\b|\b[SC]-[0-9]{1,3}\b/ },
  {
    name: 'dead pointer',
    re: /\bsrc\/(?:core|ports|index)\b|\btests\/[\w.-]+|\bREADME(?:\.md)?\b/,
    only: ['bin/', 'dist/'],
  },
  {
    name: 'finding id',
    re: /\b[BCFHMV][0-9]{1,2}\b/g,
    lookalikes: ['B64', 'C0', 'C1', 'F0', 'F1', 'F2'],
  },
]

/**
 * The top-level fields of package.json other than `author`, as [name, text] pairs, for the owner-name rule:
 * the name is allowed in `author` and in no other field. Null when the text is not a JSON object, which is
 * then read whole.
 */
function fieldsWithoutAuthor(text) {
  try {
    const manifest = JSON.parse(text)
    if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) return null
    return Object.entries(manifest)
      .filter(([name]) => name !== 'author')
      .map(([name, value]) => [name, JSON.stringify(value)])
  } catch {
    return null
  }
}

/**
 * The one URL NOTICE may carry (in its http or https form); any other URL, a web address without a scheme
 * (www.example.com, example.com/path) or an email address in it is a contact line.
 */
const LICENSE_URLS = [
  'http://www.apache.org/licenses/LICENSE-2.0',
  'https://www.apache.org/licenses/LICENSE-2.0',
]
const CONTACT =
  /[\w.+-]+@[\w-]+(?:\.[\w-]+)+|https?:\/\/[^\s)]+|\bwww\.[^\s)]+|\b[a-z0-9-]+(?:\.[a-z0-9-]+)+\/[^\s)]*/gi

const NEEDLE_FILE = '.leak-needles'
const NO_NEEDLES = 'no private leak needles configured: set LEAK_SCAN_EXTRA or create .leak-needles'
export const NO_NEEDLES_PROBLEM = `needles: ${NO_NEEDLES}`
/** True when this file is the program being run; real paths, so a symlinked path to it still counts. */
function runAsScript() {
  return (
    process.argv[1] !== undefined &&
    realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])
  )
}
const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const parseNeedles = (text) =>
  text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'))
    .filter((line) => !(line.startsWith('=') && line.slice(1).trim() === ''))

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * A needle line as a pattern. A line starting with `=` is matched case-sensitively (the `=` is dropped);
 * any other line ignores case. Either way the text is a literal, and any run of whitespace in it matches any
 * run of whitespace in the file, so a phrase split over a line break or doubled spaces is still found.
 */
export function needlePattern(line, flags = '') {
  const exact = line.startsWith('=')
  const words = (exact ? line.slice(1) : line).trim().split(/\s+/)
  return new RegExp(words.map(escapeRegExp).join('\\s+'), flags + (exact ? '' : 'i'))
}

/**
 * The private needles: the LEAK_SCAN_EXTRA variable when it holds any (it replaces the file, it is not merged
 * with it), else the `.leak-needles` file under `root`. One needle per line; blank lines and lines starting
 * with `#` are ignored; a leading `=` makes the line case-sensitive. Needles are literals, never patterns.
 */
export function loadNeedles(env = process.env, root = defaultRoot) {
  const fromEnv = parseNeedles(env.LEAK_SCAN_EXTRA ?? '')
  if (fromEnv.length > 0) return fromEnv
  const file = join(root, NEEDLE_FILE)
  return existsSync(file) ? parseNeedles(readFileSync(file, 'utf8')) : []
}

/**
 * package.json's text with each of the three repository fields' value blanked (to `null` and spaces, so the
 * JSON still parses and every line and column stays where it was) wherever it holds exactly its required
 * value, duplicates included. The name, contact and needle rules read what is left; any other value stays
 * and is judged like the rest.
 */
function valueRegExp(value) {
  if (typeof value === 'string') return escapeRegExp(JSON.stringify(value))
  const members = Object.entries(value).map(
    ([key, inner]) => `${escapeRegExp(JSON.stringify(key))}\\s*:\\s*${valueRegExp(inner)}`,
  )
  return `\\{\\s*${members.join('\\s*,\\s*')}\\s*\\}`
}

function withoutRepositoryFields(text, fields) {
  let out = text
  for (const [field, value] of Object.entries(fields)) {
    const body = valueRegExp(value)
    const re = new RegExp(`("${field}"\\s*:\\s*)(${body})`, 'g')
    out = out.replace(re, (_, key, found) => {
      const blank = found.replace(/[^\n]/g, ' ')
      const at = [...blank].findIndex((_c, i) => !blank.slice(i, i + 4).includes('\n'))
      return key + (at < 0 ? blank : `${blank.slice(0, at)}null${blank.slice(at + 4)}`)
    })
  }
  return out
}

/**
 * README.md's text with the address of each of the repository's own pictures blanked. npm shows the README away from
 * the repository and packs no picture, so a picture needs its full address, which names the owner. Only an image, only
 * from this repository's `main`, only a plain `.jpg` in `docs/images/`: any other address stays and is judged.
 */
function withoutPictures(text, repo) {
  const own = `https://raw\\.githubusercontent\\.com/${escapeRegExp(repo)}/main/docs/images/[a-z0-9-]+\\.jpg`
  return text.replace(
    new RegExp(`(!\\[[^\\]\\n]*\\]\\()(${own})(?=\\))`, 'g'),
    (_, open, address) => open + ' '.repeat(address.length),
  )
}

/** The text with whitespace runs collapsed to one space, and the line each collapsed character came from. */
function collapse(text) {
  let s = ''
  const lines = []
  let line = 1
  let pending = 0
  const marker = /[ \t]*(?:\/\/+|\*+|#+|>+)/y
  // Indexed by UTF-16 code unit, so a match index from exec() maps straight into `lines`.
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? ''
    if (/\s/.test(ch)) {
      if (pending === 0) pending = line
      if (ch === '\n') {
        line += 1
        // a comment, JSDoc or quote marker that starts the next line is part of the gap
        marker.lastIndex = i + 1
        const found = marker.exec(text)
        if (found !== null) i += found[0].length
      }
      continue
    }
    if (pending !== 0) {
      s += ' '
      lines.push(pending)
      pending = 0
    }
    s += ch
    lines.push(line)
  }
  return { s, lines }
}

/**
 * A matcher for a list of needles, the one the package gate and the tracked-tree scan share. Called with a path
 * and the text of that file it returns how many needles the path itself matches, and the 1-based line of the
 * first hit of every needle that matches the text, a phrase wrapped over comment lines included.
 */
export function needleMatcher(needles) {
  const patterns = needles
    .filter((needle) => !(needle.startsWith('=') && needle.slice(1).trim() === ''))
    .map((needle) => needlePattern(needle))
  return (path, text) => {
    if (patterns.length === 0) return { pathHits: 0, lines: [] }
    const flat = collapse(text)
    const lines = []
    for (const pattern of patterns) {
      const hit = pattern.exec(flat.s)
      if (hit !== null) lines.push(flat.lines[hit.index])
    }
    return { pathHits: patterns.filter((pattern) => pattern.test(path)).length, lines }
  }
}

/** A function that replaces every needle in a message with `<private needle>`, overlaps merged. */
function makeRedactor(needles) {
  const patterns = needles
    .filter((needle) => !(needle.startsWith('=') && needle.slice(1).trim() === ''))
    .map((needle) => needlePattern(needle, 'g'))
  return (message) => {
    const spans = []
    for (const pattern of patterns) {
      for (const hit of message.matchAll(pattern))
        spans.push([hit.index, hit.index + hit[0].length])
    }
    spans.sort((a, b) => a[0] - b[0] || b[1] - a[1])
    let out = ''
    let at = 0
    for (const [start, end] of spans) {
      if (start < at) {
        if (end > at) at = end
        continue
      }
      out += message.slice(at, start) + '<private needle>'
      at = end
    }
    return out + message.slice(at)
  }
}

/**
 * The `leak` rules for one file: a message per planning id, private pointer, contact line or owner name in it.
 * The package gate runs them on every packed file; a check of a whole tree can run the same rules on every file
 * of it. `omit` names rules that do not apply to the caller's files (the buildLeaks
 * names, and `contact`); `strip` lists patterns blanked out of the text first, keeping every line where it was.
 *
 * @param {string} path the file's path relative to the folder being judged
 * @param {string} text the file's text
 * @param {{ omit?: string[], strip?: RegExp[], identity?: ReturnType<typeof loadIdentity> }} [options] `identity` is
 *   whose package this is (default: the repository's release-identity.json)
 * @returns {string[]}
 */
export function leakFindings(
  path,
  rawText,
  { omit = [], strip = [], identity = loadIdentity() } = {},
) {
  const messages = []
  let text =
    path === 'package.json'
      ? withoutRepositoryFields(rawText, identity.fields)
      : path === 'README.md'
        ? withoutPictures(rawText, identity.repo)
        : rawText
  for (const pattern of strip) text = text.replace(pattern, (found) => found.replace(/[^\n]/g, ' '))
  if ((path === 'NOTICE' || path === 'package.json') && !omit.includes('contact')) {
    text.split('\n').forEach((line, index) => {
      const contact = (line.match(CONTACT) ?? []).find((found) => !LICENSE_URLS.includes(found))
      if (contact !== undefined) messages.push(`${path}:${index + 1} carries a contact ${contact}`)
    })
  }
  for (const leak of buildLeaks(identity)) {
    if (omit.includes(leak.name)) continue
    if (leak.skip?.includes(path)) continue
    if (leak.only !== undefined && !leak.only.some((prefix) => path.startsWith(prefix))) continue
    if (leak.name === 'owner name' && path === 'package.json') {
      const fields = fieldsWithoutAuthor(text)
      if (fields !== null) {
        for (const [name, value] of fields) {
          if (leak.re.test(name) || leak.re.test(value))
            messages.push(`package.json field ${name} carries ${leak.name}`)
        }
        continue
      }
    }
    text.split('\n').forEach((line, index) => {
      const found = [
        ...line.matchAll(new RegExp(leak.re.source, leak.re.flags.replace('g', '') + 'g')),
      ]
        .map((m) => m[0])
        .filter((token) => !leak.lookalikes?.includes(token))
      if (found.length > 0) messages.push(`${path}:${index + 1} carries ${leak.name} ${found[0]}`)
    })
  }
  return messages
}

/**
 * `identity` is whose package this is (default: the repository's release-identity.json); a test passes another.
 *
 * @param {{ files: string[], read: (path: string) => string, readBytes?: (path: string) => Buffer, manifest: Record<string, unknown>, needles?: string[], identity?: ReturnType<typeof loadIdentity> }} input
 * @returns {string[]} one line per problem; empty when the package may ship
 */
export function checkPackage({
  files,
  read,
  readBytes,
  manifest,
  needles = [],
  identity = loadIdentity(),
}) {
  const problems = []
  const live = needles.filter(
    (needle) => !(needle.startsWith('=') && needle.slice(1).trim() === ''),
  )
  const matcher = needleMatcher(live)
  const redact = makeRedactor(live)
  // Every message passes through here, so no problem line can repeat a private needle.
  const add = (rule, message) => problems.push(`${rule}: ${redact(message)}`)

  for (const path of files) {
    const allowed = ALLOWED_TOP.has(path) || ALLOWED_DIRS.some((dir) => path.startsWith(dir))
    if (!allowed)
      add('path', `${path} is outside bin/, dist/, README.md, LICENSE, NOTICE and package.json`)
    if (path.startsWith('dist/') && /\.map$|\.d\.[cm]?ts$|\.ts$|\.md$/.test(path)) {
      add('dist', `${path} is a source map, a declaration or a source file`)
    }
    const raw = read(path)
    const text = path === 'package.json' ? withoutRepositoryFields(raw, identity.fields) : raw
    const hits = matcher(path, text)
    for (let i = 0; i < hits.pathHits; i++) {
      add('needle', `packed path ${path} matches a private needle`)
    }
    const entry = BINARY_FILES.find((candidate) => candidate.allows(path))
    if (entry !== undefined) {
      // The bytes are judged, not the text: they would read as random lines. Only a test that gives no byte reader
      // gets the latin1 reading of the text, which keeps every byte.
      const bytes = readBytes === undefined ? Buffer.from(raw, 'latin1') : readBytes(path)
      const problem = entry.problem(bytes)
      if (problem !== null) add(entry.rule, `${path} ${problem}`)
      if (matcher(path, bytes.toString('latin1')).lines.length > 0)
        add('needle', `${path} holds a private needle in its bytes`)
      if (problem === null || !entry.readAsText) continue
    } else if (isBinary(raw) || path.startsWith(TILES_FOLDER)) {
      add(
        'binary',
        isBinary(raw)
          ? `${path} is a binary file; only ${BINARY_FILES.map((e) => e.kind).join(' and ')} may be`
          : `${path} is not one of the menu bar's owl pictures`,
      )
      if (isBinary(raw)) continue
    }
    for (const line of hits.lines) add('needle', `${path}:${line} matches a private needle`)
    for (const message of localFindings(path, raw)) add('local', message)
    for (const message of leakFindings(path, text, { identity })) add('leak', message)
  }

  if (files.includes('README.md')) {
    const readme = read('README.md')
    for (const m of readme.matchAll(/\]\(([^)\s]+)\)/g)) {
      const target = m[1] ?? ''
      if (!/^(?:[a-z][a-z0-9+.-]*:|#)/i.test(target)) {
        add('readme-link', `README.md links to ${target}, which is not in the package`)
      }
    }
  } else {
    add('path', 'README.md is missing')
  }

  if (files.includes('LICENSE')) {
    const license = read('LICENSE')
    if (!/Apache License\s+Version 2\.0, January 2004/.test(license))
      add('license', 'LICENSE is not the Apache License 2.0')
    if (!new RegExp(`Copyright 2026 ${escapeRegExp(identity.author)}`).test(license))
      add('license', 'LICENSE lacks its copyright line')
  } else {
    add('path', 'LICENSE is missing')
  }

  if (manifest.private === true) add('manifest', 'package.json is private')
  for (const field of FORBIDDEN_FIELDS) {
    if (field in manifest) add('manifest', `package.json has ${field}`)
  }
  for (const [field, value] of Object.entries(identity.fields)) {
    if (JSON.stringify(manifest[field]) !== JSON.stringify(value))
      add('manifest', `package.json ${field} must be exactly ${JSON.stringify(value)}`)
  }
  if ('author' in manifest && manifest.author !== identity.author)
    add(
      'manifest',
      `package.json author must be exactly "${identity.author}": a name and no contact`,
    )
  if (manifest.license !== 'Apache-2.0')
    add('manifest', `package.json license is ${String(manifest.license)}, not Apache-2.0`)
  return problems
}

/** The paths npm would pack from a folder, from `npm pack --dry-run` with a scratch cache; writes nothing there. */
export function packedFiles(folder, baseEnv = process.env, needles = []) {
  const cache = mkdtempSync(join(tmpdir(), 'prowlet-pack-cache-'))
  let failure
  try {
    const out = execFileSync(
      'npm',
      ['pack', '--dry-run', '--json', '--ignore-scripts', '--offline', '--cache', cache],
      {
        cwd: folder,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...baseEnv, npm_config_update_notifier: 'false', npm_config_audit: 'false' },
      },
    )
    return JSON.parse(out)[0]
      .files.map((file) => file.path)
      .sort()
  } catch (error) {
    // npm's own message can quote the file it choked on, so only a redacted one-line tail is kept.
    const tail = `${error?.stderr ?? ''}`.replace(/\s+/g, ' ').trim().slice(-800)
    failure = `npm pack failed; last output: ${makeRedactor(needles)(tail)}`
  } finally {
    rmSync(cache, { recursive: true, force: true })
  }
  throw new Error(failure)
}

/** Gate one folder on disk. */
export function checkFolder(folder, env = process.env, options = {}) {
  const needles = loadNeedles(env, options.needleRoot ?? defaultRoot)
  if (options.requireNeedles && needles.length === 0) return [NO_NEEDLES_PROBLEM]
  let files
  try {
    files = packedFiles(folder, env, needles)
  } catch (error) {
    return [`pack: ${error.message}`]
  }
  const read = (path) => readFileSync(join(folder, path), 'utf8')
  const readBytes = (path) => readFileSync(join(folder, path))
  let manifest
  try {
    manifest = JSON.parse(read('package.json'))
  } catch {
    return ['manifest: package.json is not valid JSON']
  }
  let identity
  try {
    identity = loadIdentity(options.identityRoot ?? defaultRoot)
  } catch (error) {
    return [`manifest: ${error.message}`]
  }
  return checkPackage({ files, read, readBytes, manifest, needles, identity })
}

/** The one line a run without needles prints, so a skipped private check is never silent. */
export const NEEDLES_NOT_CHECKED =
  'package-gate: private needles were not checked (none configured)'

if (runAsScript()) {
  const args = process.argv.slice(2)
  const requireNeedles = args.includes('--require-needles')
  const rest = args.filter((arg) => arg !== '--require-needles')
  if (rest.some((arg) => arg.startsWith('--'))) {
    console.error('usage: node scripts/package-gate.mjs [--require-needles] <package folder>')
    process.exit(2)
  }
  const folder = rest[0]
  if (folder === undefined || rest.length !== 1) {
    console.error('usage: node scripts/package-gate.mjs [--require-needles] <package folder>')
    process.exit(2)
  }
  if (!requireNeedles && loadNeedles().length === 0) console.error(NEEDLES_NOT_CHECKED)
  const problems = checkFolder(folder, process.env, { requireNeedles })
  for (const problem of problems) console.error(`package-gate: ${problem}`)
  if (problems.length > 0) process.exit(1)
  console.log('package-gate: ok')
}
