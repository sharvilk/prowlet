// Takes secrets and the owner's home folder out of text before anything could be posted. A review is
// written by a model that can read files, and the checkout's checks only stop reads outside it while
// the owner's own Claude settings allow nothing wider, so this runs on every piece of text a finding
// carries whatever the model was shown.
//
//   text ─► private key blocks ─► known token shapes ─► credentials in a URL ─► key = value pairs
//   text ─► local facts (localFacts.ts) ─► home-folder paths      each hit becomes REDACTED-kind and is counted
//
// Secrets and home paths are separate steps with separate counts: a secret in a finding means the model
// had something it should never have had, while a home path is often only a route such as `/users/42`.
// A marker holds no bracket, parenthesis or backtick, so it cannot help build a link or a code span.
//
// A hit does not stop a review: the text keeps its marker and the count per kind (never the value) is
// recorded and shown to the owner. A quoted value in a key = value pair is left alone only when it is plainly
// a placeholder: a lone word (letters, `-`, `_`, `.`, no digit) holding fake, dummy, example, placeholder,
// changeme or your-key, an environment reference, a template variable or angle placeholder of words only, a
// date, or a number under a name that says it is a quantity (a time, size, count, port or version); anything
// with a digit, punctuation or a space next
// to such a word is masked. The name never excuses a value, and `test`, `mock` or `sample` alone do not either.
//
// Known limits: a bare 40-character AWS secret with no `aws` word and no access key id near it passes
// (matching every 40-character base64 string would hide ordinary hashes and ids); a raw `@` inside a
// URL password ends it early; a generic `sk-` key directly after a letter or digit passes.
//
// It is a list of shapes, not a proof: a secret in a shape not listed here passes. A real secret that is
// only a placeholder word, or a number under a name that ends in a quantity word (`timeout_ms`, `token_ttl`,
// `retry_count`), passes the key = value rule. A secret inside JSON that is itself escaped inside a string
// (`"{\\"password\\":\\"..."}"`) passes too, because the backslash before the closing quote keeps the
// inner name from matching. A count above zero is a signal worth a look, because the model should rarely
// have a secret to quote; it is recorded and shown to the owner, and the review goes on.

import { LOCAL_KINDS, thisComputer, withoutLocalFacts } from './localFacts.js'

/** How many values were replaced by each kind of marker (`secret`, `github-token`, `home-path`, ...). */
export type RedactionKinds = Record<string, number>

export type Redacted = { text: string; count: number; kinds: RedactionKinds }

/** The two counts added together, kind by kind. */
export function addKinds(a: RedactionKinds, b: RedactionKinds): RedactionKinds {
  const out: RedactionKinds = { ...a }
  for (const [kind, n] of Object.entries(b)) out[kind] = (out[kind] ?? 0) + n
  return out
}

const mark = (kind: string): string => `REDACTED-${kind}`

// Where the home folder is named. Each pattern takes the path to the end of its word; a name in
// /Users/<name> or /home/<name> may hold up to three words with spaces when a "/" follows them.
const TAIL = String.raw`[^\s'"\x60<>)\]]`
const POSIX_WORD = String.raw`[^\s/\\'"\x60<>)\]]+`
const WIN_WORD = String.raw`[^\s\\/'"\x60<>)\]]+`
const POSIX_NAME = String.raw`(?:${POSIX_WORD}(?: ${POSIX_WORD}){1,2}(?=/)|${POSIX_WORD})`
const WIN_NAME = String.raw`(?:${WIN_WORD}(?: ${WIN_WORD}){1,2}(?=[\\/])|${WIN_WORD})`
// A doubled leading slash (`//Users/name`) is the same path as `/Users/name`; only a slash glued to a
// word (`a//Users`) is a folder of something else.
const POSIX_START = String.raw`(?:file://(?:localhost)?|(?<![\w.~-])(?<![\w.~-]/)(?:/(?=/))?)`

const HOME_PATHS: readonly RegExp[] = [
  // C:\Users\name, C:/Users/name, file:///C:/Users/name
  new RegExp(String.raw`(?:file:///)?[A-Za-z]:[\\/]Users[\\/]${WIN_NAME}(?:[\\/]${TAIL}*)?`, 'gi'),
  // /Users/name, /home/name (also with extra slashes before the name), also as file:///Users/name, in any letter case
  new RegExp(String.raw`${POSIX_START}/(?:users|home)/+${POSIX_NAME}(?:/${TAIL}*)?`, 'gi'),
  new RegExp(String.raw`${POSIX_START}/root/${TAIL}+`, 'gi'),
  // ~/anything and ~name/anything
  new RegExp(String.raw`(?<![\w.~/\\-])~(?:[A-Za-z_][\w.-]*)?/${TAIL}+`, 'g'),
  // $HOME/x, ${HOME}/x, %USERPROFILE%, %HOMEDRIVE%%HOMEPATH%
  new RegExp(String.raw`(?<![\w$])\$(?:HOME\b|\{HOME\})[\\/]${TAIL}+`, 'gi'),
  new RegExp(
    String.raw`%(?:USERPROFILE|HOMEDRIVE|HOMEPATH)%(?:%HOMEPATH%)?(?:[\\/]${TAIL}*)?`,
    'gi',
  ),
]

const HOME_MARK = mark('home-path')

type Rule = {
  kind: string
  pattern: RegExp
  /** A match that does not end with this group is left as it is. */
  needsTail?: true
}

// The body of a `gh?_` token stops before the next `gh?_` prefix, so two tokens written back to back are two hits.
// A token may be split by one line break, and its prefix may be URL-encoded (`ghp%5F`, `sk%2Dant`).
const NL = String.raw`(?:[ \t]*\r?\n[ \t]*)?`
const UNDERSCORE = String.raw`(?:_|%5[Ff])`
const DASH = String.raw`(?:-|%2[Dd])`

// The distinctive prefixes carry no left boundary on purpose: hidden-character stripping can glue a
// letter in front of a token (`a<zero-width>ghp_...`), and a prefix this specific has almost no look-alikes.
// The generic `sk-` key is the exception: it needs a non-alphanumeric before it, or `task-queue-...` would match.
const RULES: readonly Rule[] = [
  {
    kind: 'private-key',
    // An unterminated block runs to the end of the text: the rest of it is key material or unknown.
    pattern:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g,
  },
  {
    // The body of a key whose BEGIN line was cut off: base64 lines running into an END line.
    kind: 'private-key',
    pattern:
      /(?:^[ \t]*[A-Za-z0-9+/=]{16,}[ \t]*\r?\n){1,200}[ \t]*-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/gm,
  },
  {
    kind: 'github-token',
    pattern: new RegExp(
      `gh[pousr]${UNDERSCORE}${NL}(?:(?!gh[pousr]${UNDERSCORE})[A-Za-z0-9]){16,255}|github_pat${UNDERSCORE}${NL}[A-Za-z0-9_]{16,255}`,
      'g',
    ),
  },
  {
    kind: 'aws-access-key',
    pattern: new RegExp(
      `(?:AKIA|ASIA|AGPA|AIDA|AROA|ANPA|ANVA|AIPA)${NL}[A-Z0-9]{16}(?![A-Za-z0-9])`,
      'g',
    ),
  },
  {
    kind: 'aws-secret-key',
    pattern:
      /(?<![A-Za-z0-9])(?:aws)[\w\s.-]{0,24}(?:secret|key)[\w\s.-]{0,24}["']?\s*[:=]\s*["']?[A-Za-z0-9/+=]{40}(?![A-Za-z0-9/+=])/gi,
  },
  {
    kind: 'slack-token',
    pattern: new RegExp(`xox[abeprs]${DASH}[A-Za-z0-9-]{10,}|xapp${DASH}[A-Za-z0-9-]{10,}`, 'g'),
  },
  {
    kind: 'anthropic-key',
    pattern: new RegExp(`sk${DASH}ant${DASH}${NL}[A-Za-z0-9_-]{16,}`, 'g'),
  },
  {
    kind: 'openai-key',
    pattern: new RegExp(
      `sk${DASH}(?:proj|svcacct|admin)${DASH}${NL}[A-Za-z0-9_-]{32,}|(?<![A-Za-z0-9])sk${DASH}[A-Za-z0-9_-]{32,}`,
      'g',
    ),
  },
  {
    // The first run is taken whole and the rest is optional, so a long run of "eyJ" is read once.
    kind: 'jwt',
    pattern: /eyJ[A-Za-z0-9_-]{8,}(\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*)?/g,
    needsTail: true,
  },
  { kind: 'npm-token', pattern: /npm_[A-Za-z0-9]{36}/g },
  { kind: 'google-api-key', pattern: /AIza[A-Za-z0-9_-]{35}/g },
  { kind: 'stripe-key', pattern: /(?<![A-Za-z0-9])[sr]k_live_[A-Za-z0-9]{16,}/g },
  {
    kind: 'slack-webhook',
    pattern: /hooks\.slack\.com\/services\/T[A-Z0-9a-z]{4,}\/B[A-Z0-9a-z]{4,}\/[A-Za-z0-9]{16,}/g,
  },
  { kind: 'gitlab-token', pattern: /glpat-[A-Za-z0-9_-]{20,}/g },
  {
    kind: 'bearer-token',
    pattern: /(?<![A-Za-z0-9])(?:Bearer|Basic)\s+[A-Za-z0-9._~+/-]{16,}=*/g,
  },
  {
    // user:password@host. The password may hold a "/" or "%xx"; "host:8080/path@x" is not one (a port
    // and a path), so a password that is only digits up to a "/" is left alone. A raw "@" in a password
    // is not covered: the first "@" ends it.
    kind: 'url-credentials',
    pattern: /(?<=:\/\/)[^\s/:@]{1,256}:(?!\d{1,5}(?:\/|$))(?:(?!:\/\/)[^\s@]){1,2000}(?=@)/g,
  },
]

// A 40-character secret that follows an AWS access key id within a short distance.
const AWS_PAIR = new RegExp(
  `((?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])[^A-Za-z0-9/+=]{1,100}?)([A-Za-z0-9/+=]{40})(?![A-Za-z0-9/+=])`,
  'g',
)

// name = value, name: value, "name": "value", name := value and name => value where the name says it is a
// secret. A quoted value of any length counts for a name that ends in password, passwd or secret
// (`password: "abcde"`); for the other names a quoted value needs six characters, an unquoted one eight and a digit.
// A name is read from its first character only (the lookbehind), so a long run without a value is read once.
const NAMED = (words: string): string =>
  String.raw`(?<![A-Za-z0-9_.-])(?=[A-Za-z0-9_.-]*?(?:${words}))([A-Za-z0-9_.-]+)(["']?\s*(?:=>(?=\s*["'])|:=|[:=])\s*)`
const ASSIGNMENT = new RegExp(
  String.raw`${NAMED('password|passwd|pwd|secret|token|api[_-]?key|apikey|auth|credential|private[_-]?key')}(?:(["'])([^"'\n]+)\3|([^\s"',;)]{8,}))`,
  'gi',
)
// A passcode or passphrase is short by nature (a PIN, a few words), so its value counts at any length: quoted
// whatever it holds, unquoted when it holds a digit (`passcode=4829`, `"passcode": 4829`). The usual exemptions
// apply (a number under a quantity name such as `PASSCODE_LENGTH`, an environment reference, a template
// variable, a placeholder word). The bare value ends at a closing brace, bracket or backtick.
const PASSCODE_ASSIGNMENT = new RegExp(
  String.raw`${NAMED('passcode|passphrase')}(?:(["'])([^"'\n]+)\3|([^\s"',;)}\]\x60]+))`,
  'gi',
)
// A line that is only `NAME=value` or `name: value` (with an optional `- ` list marker or `export`) for a key that
// ends in passcode or passphrase is an env or YAML entry: its value is the rest of the line up to a ` #` comment, and
// it is masked even without a digit (a diceware passphrase has none and often has spaces). Not masked, because they
// are code or config and not a secret: a type or keyword word (`string`, `undefined`, `true`, `yes`, `~`, see
// CODE_WORDS), a single word with an initial capital and no digit (a type name such as `PasscodeHash`), a dotted
// word (`os.environ`), the key's own name (`self.passphrase = passphrase`), and the usual exemptions (a number under
// a quantity name, an environment reference, a placeholder word). A key that only contains the word
// (`passcode_enabled`) is not an entry. Limits: a one-word secret that looks like a type name or a keyword is posted;
// a value holding a quote, `=`, `;`, a bracket, `|` or `&` is code and is left alone.
const ENTRY_WORD = String.raw`[^\s"'=;(){}[\]\x60<>|&#]+`
const PASSCODE_ENTRY = new RegExp(
  String.raw`^([ \t]*(?:-[ \t]+)?(?:export[ \t]+)?)([A-Za-z0-9_.-]*(?:passcode|passphrase))([ \t]*[:=][ \t]*)(${ENTRY_WORD}(?:[ \t]+${ENTRY_WORD})*)((?:[ \t]+#.*)?)[ \t]*$`,
  'gim',
)
// `passphrase: |` or `>` starts a YAML block scalar: the more indented lines after it are the value.
const PASSCODE_BLOCK_HEADER =
  /^([ \t]*(?:-[ \t]+)?)[A-Za-z0-9_.-]*(?:passcode|passphrase)[ \t]*:[ \t]*[|>][-+0-9]*[ \t]*(?:#.*)?$/i

function maskBlockScalars(input: string): { text: string; count: number } {
  const lines = input.split('\n')
  let count = 0
  for (let i = 0; i < lines.length; i++) {
    const header = PASSCODE_BLOCK_HEADER.exec((lines[i] ?? '').replace(/\r$/, ''))
    if (header === null) continue
    const keyColumn = (header[1] ?? '').length
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j] ?? ''
      if (line.trim() === '') continue
      const indent = /^[ \t]*/.exec(line)?.[0] ?? ''
      if (indent.length <= keyColumn) break
      if (!MARKERS.has(line.trim())) {
        count++
        lines[j] = `${indent}${mark('secret')}${line.endsWith('\r') ? '\r' : ''}`
      }
      i = j
    }
  }
  return { text: lines.join('\n'), count }
}
const CODE_WORDS: ReadonlySet<string> = new Set([
  'string',
  'str',
  'number',
  'int',
  'integer',
  'boolean',
  'bool',
  'bytes',
  'any',
  'unknown',
  'object',
  'secret',
  'null',
  'nil',
  'none',
  'undefined',
  'true',
  'false',
  'required',
  'optional',
  'yes',
  'no',
  'on',
  'off',
  '~',
])
const SHORT_QUOTED_NAME = /(?:password|passwd|secret)$/i

// A quoted value is left alone only when it is plainly not a secret. It must hold no marker, no `= ; : @ & , { } /`,
// no backslash and no whitespace, and then be one of: a placeholder word (letters, `-`, `_`, `.`, no digit, with
// fake, dummy, example, placeholder, changeme or your-key), an upper-case environment reference, an angle or
// template placeholder made of words, an ISO date, or a plain number under a name that says it is a quantity.
const PLACEHOLDER_WORD =
  /^(?=[A-Za-z_.-]*(?:fake|dummy|example|placeholder|changeme|your[_-]?(?:key|token|secret|password)))[A-Za-z_.-]+$/i
const TEMPLATE_REFERENCE =
  /^(?:\$\{[A-Z_][A-Z0-9_]*\}|\{\{ *[A-Za-z0-9_.]+ *\}\}|<[A-Za-z_ -]+>|\$[A-Z_][A-Z0-9_]*|%[A-Z_][A-Z0-9_]*%)$/
const ISO_DATE =
  /^\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[Zz]|[+-]\d{2}:?\d{2})?)?$/
const PLAIN_NUMBER = /^[+-]?\d+(?:\.\d+)?$/
// A number is left only when its name ends in a quantity word: numeric passwords, PINs, tokens and keys are real,
// so a number under any other secret-looking name is masked. camelCase and dots are split into words first.
const QUANTITY_NAME =
  /(?:^|_)(?:ms|millis|seconds?|secs?|minutes?|mins?|hours?|days?|ttl|timeout|expires?|expiry|age|at|count|size|len|length|limit|port|version|retries|attempts)$/
function namesAQuantity(name: string): boolean {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[.-]/g, '_')
  return QUANTITY_NAME.test(words)
}
function plainlyNotASecret(name: string, value: string): boolean {
  if (value.includes('REDACTED-')) return false
  if (PLACEHOLDER_WORD.test(value) || TEMPLATE_REFERENCE.test(value) || ISO_DATE.test(value))
    return true
  return PLAIN_NUMBER.test(value) && namesAQuantity(name)
}

const MARKERS: ReadonlySet<string> = new Set([
  ...RULES.map((rule) => mark(rule.kind)),
  mark('aws-secret-key'),
  mark('secret'),
  // a value that is already a marker of a local fact is left as it is
  ...LOCAL_KINDS.map(mark),
])

function replaceAll(text: string, { pattern, kind, needsTail }: Rule): Redacted {
  let count = 0
  const out = text.replace(pattern, (found: string, tail: unknown) => {
    if (needsTail === true && tail === undefined) return found
    count++
    return mark(kind)
  })
  return { text: out, count, kinds: count === 0 ? {} : { [kind]: count } }
}

/** The token shapes: the AWS pair first, while the key id that locates the secret is still in the text. */
function redactShapesOnce(input: string): Redacted {
  let count = 0
  let kinds: RedactionKinds = {}
  let text = input.replace(AWS_PAIR, (_all, key: string) => {
    count++
    kinds = addKinds(kinds, { 'aws-secret-key': 1 })
    return key + mark('aws-secret-key')
  })
  for (const rule of RULES) {
    const done = replaceAll(text, rule)
    text = done.text
    count += done.count
    kinds = addKinds(kinds, done.kinds)
  }
  return { text, count, kinds }
}

function redactSecretsOnce(input: string): Redacted {
  let { text, count, kinds } = redactShapesOnce(input)
  text = text.replace(
    PASSCODE_ASSIGNMENT,
    (all, name: string, glue: string, quote?: string, quoted?: string, bare?: string) => {
      const value = quoted ?? bare ?? ''
      if (MARKERS.has(value)) return all
      if (plainlyNotASecret(name, value)) return all
      if (quote === undefined && !/\d/.test(value)) return all
      count++
      kinds = addKinds(kinds, { secret: 1 })
      return `${name}${glue}${quote ?? ''}${mark('secret')}${quote ?? ''}`
    },
  )
  text = text.replace(
    PASSCODE_ENTRY,
    (all, lead: string, name: string, glue: string, value: string, comment: string) => {
      const oneWord = !/\s/.test(value)
      if (MARKERS.has(value) || CODE_WORDS.has(value.toLowerCase())) return all
      if (oneWord) {
        if (/^[A-Z][^\d]*$/.test(value)) return all
        if (/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+$/.test(value)) return all
        if (/(?:passcode|passphrase)$/i.test(value)) return all
      }
      if (plainlyNotASecret(name, value)) return all
      count++
      kinds = addKinds(kinds, { secret: 1 })
      return `${lead}${name}${glue}${mark('secret')}${comment}`
    },
  )
  const blocks = maskBlockScalars(text)
  text = blocks.text
  if (blocks.count > 0) {
    count += blocks.count
    kinds = addKinds(kinds, { secret: blocks.count })
  }
  text = text.replace(
    ASSIGNMENT,
    (all, name: string, glue: string, quote?: string, quoted?: string, bare?: string) => {
      const value = quoted ?? bare ?? ''
      if (MARKERS.has(value)) return all
      if (quote !== undefined && value.length < 6 && !SHORT_QUOTED_NAME.test(name)) return all
      // An unquoted value is only taken as a secret when it looks like one: it holds a digit.
      if (quote === undefined && !/\d/.test(value)) return all
      if (quote !== undefined && plainlyNotASecret(name, value)) return all
      count++
      kinds = addKinds(kinds, { secret: 1 })
      return `${name}${glue}${quote ?? ''}${mark('secret')}${quote ?? ''}`
    },
  )
  return { text, count, kinds }
}

// A marker can leave the pieces of another secret next to each other (`aws_key=<40>=<40>`), so a redaction
// repeats until the text stops changing.
function untilStable(input: string, once: (text: string) => Redacted): Redacted {
  let text = input
  let count = 0
  let kinds: RedactionKinds = {}
  for (let round = 0; round < 5; round++) {
    const done = once(text)
    count += done.count
    kinds = addKinds(kinds, done.kinds)
    if (done.text === text) break
    text = done.text
  }
  return { text, count, kinds }
}

/** Removes secret shapes and credentials; the text keeps its shape around each marker. */
export const redactSecrets = (input: string): Redacted => untilStable(input, redactSecretsOnce)

/**
 * Removes only the values that are secrets by their own shape (tokens, keys, a password in an address), never
 * what a name before a `:` or `=` makes one. This is for finished text: PRowlet's own links and titles read
 * like `auth: ...`, and each field was already cleaned by name when it was read.
 */
export const redactShapes = (input: string): Redacted => untilStable(input, redactShapesOnce)

/** Text a program wrote (an error, a failure's tail) with no secret and nothing of this computer. */
export const scrubRaw = (input: string): string => redactHomePaths(redactSecrets(input).text).text

/** True when the text names a path in a home folder, by shape: of any computer, this one's facts aside. */
export function hasHomePath(text: string): boolean {
  return HOME_PATHS.some((pattern) =>
    new RegExp(pattern.source, pattern.flags.replace('g', '')).test(text),
  )
}

/** Replaces home-folder paths of any computer (`/Users/name/...`, `~/...`, `$HOME/...`) with a marker. */
export function redactHomeShapes(input: string): Redacted {
  let text = input
  let count = 0
  for (const pattern of HOME_PATHS) {
    text = text.replace(pattern, () => {
      count++
      return HOME_MARK
    })
  }
  return { text, count, kinds: count === 0 ? {} : { 'home-path': count } }
}

/**
 * Takes out this computer's facts (localFacts.ts), then any home-folder path. A file of a review checkout
 * becomes its repository path, which is not counted.
 */
export function redactHomePaths(input: string): Redacted {
  const local = withoutLocalFacts(input, thisComputer())
  const home = redactHomeShapes(local.text)
  return {
    text: home.text,
    count: local.count + home.count,
    kinds: addKinds(local.kinds, home.kinds),
  }
}

/** What stands in for a quoted piece of code that came from the owner's home folder. */
export const HOME_EVIDENCE_REMOVED = mark('home-file-contents')

/** What stands in for a quoted piece of code whose secret only shows once its references and escapes are decoded. */
export const SECRET_EVIDENCE_REMOVED = mark('secret-contents')
