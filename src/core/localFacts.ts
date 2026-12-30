// What this computer is, and how to take it out of text before the text leaves it. A review is written by a
// model that reads files in a checkout under the temporary folder, so it can quote what only this Mac says.
//
//   text ─► a file of a review checkout ─► its repository path (nothing is counted)
//        ─► the Claude account's e-mail address, by value: any letter case, `@` and dots also as entity or percent
//        ─► this computer's own facts, by value: folders, Claude's names for them, computer, volume, account
//        ─► by shape, for facts of any computer (/var/folders/.., -Users-name-.., <Name>s-MacBook..)
//        each hit becomes REDACTED-kind and is counted by kind, never by value
//
// A fact is replaced where it stands and nothing else happens: it rejects no answer, drops no field and refuses
// no write. A false alarm spoils a review, so a name that could be anybody's word is taken only where it is
// plainly this computer's. Home-folder shapes of any computer are in redact.ts.
//
// The facts are handed in: the shell around the core reads the machine and calls `useThisComputer` once. Every
// pattern is bounded or starts at a fixed word, so the time grows with the text's length.

import { inRepositoryWords } from './checkoutPath.js'
import type { Redacted, RedactionKinds } from './redact.js'

export type LocalFacts = {
  /** The home folder, and its real path. */
  homes: readonly string[]
  user: string
  /** As the system gives it, with or without `.local`. */
  hostName: string
  /** The temporary folder, and its real path. */
  temps: readonly string[]
  /** PRowlet's state folder and config folder. */
  folders: readonly string[]
  /** The e-mail addresses of the Claude accounts seen signed in; held in memory only. */
  emails: readonly string[]
}

export const NO_FACTS: LocalFacts = {
  homes: [],
  user: '',
  hostName: '',
  temps: [],
  folders: [],
  emails: [],
}

/** How many accounts' addresses are remembered, the newest: an account switched away from is still the owner's. */
const EMAILS_KEPT = 4

const EMAIL = /^[^\s@<>"`]{1,64}@[^\s@<>"'`]{1,255}$/

/** macOS keeps the temporary folder `T` beside others of the same account (`C`, `0`): the folder above them all. */
const ownTemp = (path: string): string =>
  path.replace(/^((?:\/private)?\/var\/folders\/[^/]+\/[^/]+)\/T\/?$/, '$1')

/** The facts from single values; an absent one is left out. */
export function factsOf(values: {
  home?: string
  realHome?: string
  user?: string
  hostName?: string
  temp?: string
  realTemp?: string
  stateFolder?: string
  configFolder?: string
  accountEmail?: string
}): LocalFacts {
  const some = (...list: (string | undefined)[]): string[] => [
    ...new Set(list.filter((v): v is string => v !== undefined && v !== '')),
  ]
  return {
    homes: some(values.home, values.realHome),
    user: values.user ?? '',
    hostName: values.hostName ?? '',
    temps: some(values.temp, values.realTemp).map(ownTemp),
    folders: some(values.stateFolder, values.configFolder),
    emails: some(values.accountEmail).filter((email) => EMAIL.test(email)),
  }
}

/** Every local kind starts no secret: these are the markers the owner is told as local details. */
export const LOCAL_KINDS = [
  'account-email',
  'home-path',
  'temp-path',
  'volume-path',
  'state-path',
  'claude-folder',
  'computer-name',
  'user-name',
] as const
type LocalKind = (typeof LOCAL_KINDS)[number]

// The bounds of a value, the same for every rule. A `_` or `-` that a word goes on with is looked past, also when
// Markdown escapes it, so a text reads alike before and after (`max_upload`, `max\_upload`).
const BEGIN = '(?<![A-Za-z0-9])'
const END = String.raw`(?![A-Za-z0-9]|\\{0,2}[_-]\\{0,2}[A-Za-z0-9])`

// A separator as text can spell it: a slash, an escaped slash, a percent-encoded one or backslashes.
const SEP = String.raw`(?:\\{0,2}/|%2[Ff]|\\{1,2})`
const TAIL = String.raw`[^\s'"\x60<>)\]]`
const REST = String.raw`(?:${SEP}${TAIL}*)?`

type Shape = { kind: LocalKind; pattern: RegExp }

const shape = (kind: LocalKind, source: string, flags = 'g'): Shape => ({
  kind,
  pattern: new RegExp(source, flags),
})

// One character of a value as it can be written: itself, after Markdown escapes, or percent-encoded.
function spelled(char: string): string {
  if (/[A-Za-z0-9]/.test(char) || char.charCodeAt(0) > 0x7f) return char
  const code = char.charCodeAt(0).toString(16).padStart(2, '0')
  const literal = char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return String.raw`(?:\\{0,2}${literal}|%${code})`
}

/** A name as it can be written, in both Unicode forms. */
function spelledName(text: string): string {
  const forms = [...new Set([text.normalize('NFC'), text.normalize('NFD')])].map((form) =>
    [...form].map(spelled).join(''),
  )
  return `(?:${forms.join('|')})`
}

// `@`, `.` and `'` as an entity, a percent sign or an escape of a string can write them.
const EMAIL_MARKS: Readonly<Record<string, string>> = {
  '@': String.raw`(?:\\{0,2}@|%40|&#0{0,4}64;|&#x0{0,4}40;|&commat;|\\u0040|\\x40)`,
  '.': String.raw`(?:\\{0,2}\.|%2e|&#0{0,4}46;|&#x0{0,4}2e;|&period;|\\u002e|\\x2e)`,
  "'": String.raw`(?:\\{0,2}'|’|%27|&#0{0,4}39;|&#x0{0,4}27;|&apos;|\\u0027|\\x27)`,
}

/**
 * An address, in any letter case, also with a `+tag`, which reaches the same person. A longer address that only holds it
 * (`x` before it, `.au` after it) is somebody else's and stays. An address spelled out in words (`riley (at) example`)
 * is not looked for: there is no end of such spellings.
 */
function emailShapes(email: string): Shape[] {
  const tag = String.raw`(?:(?:\+|%2b)[\w.+-]{1,64})?`
  const write = (text: string): string =>
    [...text].map((c) => EMAIL_MARKS[c] ?? spelled(c)).join('')
  const written = [...new Set([email.normalize('NFC'), email.normalize('NFD')])]
    .map((form) => {
      const at = form.lastIndexOf('@')
      return `${write(form.slice(0, at))}${tag}${write(form.slice(at))}`
    })
    .join('|')
  // an escape before it ends in a letter or digit and is no part of an address; macOS names a synced folder after one
  const before = String.raw`(?:(?<![A-Za-z0-9._+-])|(?<=%[0-9A-Fa-f]{2})|(?<=\\[nrt])|(?<=\\u[0-9A-Fa-f]{4})|(?<=\\x[0-9A-Fa-f]{2})|(?<=(?:GoogleDrive|OneDrive|Dropbox)-))`
  const after = String.raw`(?![A-Za-z0-9-]|\.[A-Za-z0-9])`
  return [shape('account-email', `${before}(?:${written})${after}`, 'gi')]
}

/**
 * One of this computer's folders, of two parts or more, wherever it stands: in this letter case, or in any
 * when a path starts with it. With it, the name Claude Code gives it: every other character becomes a dash.
 */
function folderShapes(path: string, kind: LocalKind): Shape[] {
  // without the `/private` macOS puts before /var and /tmp
  const list = path.split('/').filter((p) => p !== '')
  if (list[0] === 'private') list.shift()
  if (list.length < 2 || list.join('/') === 'var/tmp') return []
  // taken to the end of its word
  const value = `${list.map(spelledName).join(`${SEP}{1,2}`)}${END}${TAIL}*`
  // what macOS puts before a folder goes with it; a slash after a word stays, as in `src/REDACTED-home-path`
  const above = String.raw`${SEP}(?:private|System${SEP}Volumes${SEP}Data)`
  const rooted = String.raw`(?<![\w.~-])`
  const dashed = list.map((p) => p.replace(/[^A-Za-z0-9]/g, '-')).join('-')
  return [
    shape(kind, `(?:${above}${SEP}|${rooted}${SEP}{1,2}|(?<=%2[Ff])|${BEGIN})${value}`),
    shape(kind, String.raw`${rooted}(?<![\w.~-]/)(?:${above})?${SEP}{1,2}${value}`, 'gi'),
    shape(
      'claude-folder',
      String.raw`${BEGIN}(?:-private)?-${dashed}(?![A-Za-z0-9]|\\{0,2}_[A-Za-z0-9])(?:-[A-Za-z0-9_.]*)*`,
    ),
  ]
}

/** A volume one of this computer's folders lies on. No other: `/Volumes/...` is also what a script says. */
function volumeShapes(facts: LocalFacts): Shape[] {
  const own = [...facts.homes, ...facts.temps, ...facts.folders]
    .map((path) => /^\/Volumes\/([^/]+)/.exec(path)?.[1])
    .filter((name): name is string => name !== undefined)
  return [...new Set(own)].map((name) =>
    shape(
      'volume-path',
      `(?:file://)?(?:${SEP}{1,2}|${BEGIN})Volumes${SEP}${spelledName(name)}${END}${REST}`,
    ),
  )
}

// `<Name>s-MacBook-Pro`, or with an apostrophe: somebody's Mac by its own name.
const POSSESSIVE = /^[^-_ .]+(?:s|['’]s)[-_ ](?:macbook|imac|mac[-_ ](?:mini|studio|pro))(?![a-z])/i

/** Ten or more letters and digits, mixed, and no Mac's model: not `server01`, whose digits only count it. */
const serialNumber = (word: string): boolean =>
  /^[A-Za-z0-9]{10,}$/.test(word) &&
  /\d[A-Za-z]/.test(word) &&
  /(?:\d\D*){2}/.test(word) &&
  !/mac/i.test(word)

/**
 * A computer name that can only be this one's, so it is taken wherever it stands as a word. That the name holds the
 * account's is not enough: accounts are called `dev`, `mac` or `max`.
 */
const somebodys = (name: string): boolean =>
  POSSESSIVE.test(name) || name.split(/[-_ .]+/).some(serialNumber)

function nameShapes(name: string): Shape[] {
  const pieces = name.split(/[-_ ]+/).filter((p) => p !== '')
  const written = pieces
    .map((piece, i) =>
      // `<Name>s-...` is also shown as `<Name>'s ...`
      i === 0 && pieces.length > 1 && /[A-Za-z]s$/.test(piece)
        ? String.raw`${spelledName(piece.slice(0, -1))}(?:'|’|\\{1,2}'|%27|&#39;)?s`
        : spelledName(piece),
    )
    .join(String.raw`(?:\\{0,2}[-_]|[ \t]|%20)`)
  const domain = String.raw`(?:\\{0,2}\.(?:local|lan|home))?`
  if (somebodys(name)) {
    // right after an `@` with no account before it, a name is a mention (`<Name>s-MacBook-..` is taken by its shape)
    return [`${BEGIN}(?<!@)${written}`, `(?<=[A-Za-z0-9_.-]@)${written}`].map((source) =>
      shape('computer-name', `${source}${domain}${END}`, 'gi'),
    )
  }
  // Any other name is also what a file or a sentence says: only where it is plainly a host, and not one label
  // of a longer address.
  const end = String.raw`${END}(?!\\{0,2}\.[A-Za-z0-9])`
  return [
    String.raw`(?<=[A-Za-z0-9_.-]@)${written}${domain}${end}`,
    String.raw`${BEGIN}(?<![_.-])${written}\\{0,2}\.local${end}`,
    String.raw`(?<=HOSTNAME=["']?|\\{0,2}"hostname\\{0,2}":[ \t]{0,4}\\{0,2}")${written}${domain}${end}`,
  ].map((source) => shape('computer-name', source, 'gi'))
}

/** This computer's name, and the first label of a longer one. */
function hostShapes(hostName: string): Shape[] {
  const base = hostName.replace(/(?:\.(?:local|lan|home))?\.?$/i, '')
  return [...new Set([base, base.split('.')[0]!])]
    .filter((name) => name.length > 1 && name.toLowerCase() !== 'localhost')
    .flatMap(nameShapes)
}

// The account name alone may be a word or a colleague's name, so it is taken only where a shell or an address
// names the account. The name is matched first and what stands before it looked at then, for the time.
function userShapes(user: string): Shape[] {
  if (user.length < 2 || user === 'root') return []
  const name = spelledName(user)
  return [
    `${name}(?<=(?:USER|LOGNAME)=["']?${name})${END}`,
    String.raw`${name}(?<=uid=\d{1,10}\(${name})(?=\))`,
    String.raw`${BEGIN}(?<![_.-])${name}(?=@REDACTED-computer-name)`,
  ].map((source) => shape('user-name', source))
}

// For any computer: macOS's temporary folders, PRowlet's and Claude's own folders under /tmp, Claude's folder
// names under a home folder, and a Mac named after somebody.
const SHAPES: readonly Shape[] = [
  shape(
    'temp-path',
    String.raw`(?<![A-Za-z0-9])(?<!\w/)(?:file://)?(?:(?:${SEP})?private${SEP}|${SEP})?var${SEP}folders${SEP}[\w+-]{2}${SEP}[\w+-]+${REST}`,
  ),
  shape(
    'temp-path',
    String.raw`(?:/private)?/tmp/(?:prowlet-[\w.-]+|claude-\d+(?![\w.-]))(?:/${TAIL}*)?`,
  ),
  // one part after the name, so a style class such as `-Users-tab` alone is left
  shape('claude-folder', String.raw`(?<![A-Za-z0-9-])-Users-[A-Za-z0-9_.]+(?:-[A-Za-z0-9_.]*)+`),
  shape(
    'computer-name',
    String.raw`${BEGIN}[A-Z][A-Za-z0-9]{0,30}s-(?:MacBook|iMac|Mac-[Mm]ini|Mac-Studio|Mac-Pro)(?:-[A-Za-z0-9]{1,20}){0,4}(?:\.local)?${END}`,
  ),
]

const compiled = new WeakMap<LocalFacts, readonly Shape[]>()

/** By value first, the folders that usually lie in the home folder before it; then the shapes. */
function shapesFor(facts: LocalFacts): readonly Shape[] {
  let list = compiled.get(facts)
  if (list === undefined) {
    const folders = (values: readonly string[], kind: LocalKind): Shape[] =>
      values.flatMap((value) => folderShapes(value, kind))
    list = [
      // first: the address may hold the account's or the computer's name
      ...facts.emails.flatMap(emailShapes),
      ...folders(facts.folders, 'state-path'),
      ...folders(facts.temps, 'temp-path'),
      ...folders(facts.homes, 'home-path'),
      ...hostShapes(facts.hostName),
      ...volumeShapes(facts),
      ...SHAPES,
      ...userShapes(facts.user),
    ]
    compiled.set(facts, list)
  }
  return list
}

/** The text without this computer's facts, or any computer's; how many were taken out, by kind. */
export function withoutLocalFacts(input: string, facts: LocalFacts): Redacted {
  let text = inRepositoryWords(input)
  let count = 0
  const kinds: RedactionKinds = {}
  for (const { kind, pattern } of shapesFor(facts)) {
    text = text.replace(pattern, () => {
      count++
      kinds[kind] = (kinds[kind] ?? 0) + 1
      return `REDACTED-${kind}`
    })
  }
  return { text, count, kinds }
}

let current: LocalFacts = NO_FACTS

/** Sets the facts of the computer PRowlet runs on; the shell calls it once, before anything is cleaned. */
export function useThisComputer(facts: LocalFacts): void {
  current = facts
}

/** Adds the address of the account now signed in to `claude`; anything that is no address changes nothing. */
export function useAccountEmail(email: unknown): void {
  if (typeof email !== 'string' || !EMAIL.test(email) || current.emails.includes(email)) return
  current = { ...current, emails: [...current.emails, email].slice(-EMAILS_KEPT) }
}

export const thisComputer = (): LocalFacts => current
