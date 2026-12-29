// What this computer is, and how to take it out of text before the text leaves it. A review is written by a
// model that reads files in a checkout under the temporary folder, so it can quote the home folder, the
// temporary folder, a volume, the computer's name or the account name. None of them may reach GitHub, a
// webhook, a notification, the history or a pasted report.
//
//   text ─► a file of a review checkout ─► its repository path (nothing is counted)
//        ─► this computer's own facts, by value, in every spelling they can stand in
//        ─► by shape, for facts of any computer (/var/folders/.., /Volumes/.., -Users-name-.., USER=..)
//        each hit becomes REDACTED-kind and is counted by kind, never by value
//
// The facts are handed in: the shell around the core reads the machine and calls `useThisComputer` once, so the core
// reads nothing. Every pattern is bounded or starts at a fixed word, so the time grows with the text's length.

import type { Redacted, RedactionKinds } from './redact.js'

/** The folder under the temporary folder that holds every review's checkout. */
export const WORKSPACE_FOLDER = 'prowlet-workspaces'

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
}

export const NO_FACTS: LocalFacts = { homes: [], user: '', hostName: '', temps: [], folders: [] }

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
}): LocalFacts {
  const some = (...list: (string | undefined)[]): string[] => [
    ...new Set(list.filter((v): v is string => v !== undefined && v !== '')),
  ]
  return {
    homes: some(values.home, values.realHome),
    user: values.user ?? '',
    hostName: values.hostName ?? '',
    temps: some(values.temp, values.realTemp),
    folders: some(values.stateFolder, values.configFolder),
  }
}

/** Every local kind starts no secret: these are the markers the owner is told as local details. */
export const LOCAL_KINDS = [
  'home-path',
  'temp-path',
  'volume-path',
  'state-path',
  'claude-folder',
  'computer-name',
  'user-name',
] as const
type LocalKind = (typeof LOCAL_KINDS)[number]

// Where the home folder is named. Each pattern takes the path to the end of its word; a name in
// /Users/<name> or /home/<name> may hold up to three words with spaces when a "/" follows them.
const TAIL = String.raw`[^\s'"\x60<>)\]]`
const POSIX_WORD = String.raw`[^\s/\\'"\x60<>)\]]+`
const WIN_WORD = String.raw`[^\s\\/'"\x60<>)\]]+`
const POSIX_NAME = String.raw`(?:${POSIX_WORD}(?: ${POSIX_WORD}){1,2}(?=/)|${POSIX_WORD})`
const WIN_NAME = String.raw`(?:${WIN_WORD}(?: ${WIN_WORD}){1,2}(?=[\\/])|${WIN_WORD})`
// A doubled leading slash (`//Users/name`) is the same path as `/Users/name`; a slash glued to a word
// (`a//Users`) is a folder of something else, unless the word is a compiler's flag (`-I/Users`) or the
// slash follows `/.` or `/..`.
const POSIX_START = String.raw`(?:file://(?:localhost)?|(?<![\w.~-])(?<![\w.~-]/)(?:/(?=/))?|(?=/)(?:(?<=(?<![\w.~/-])-{1,2}[A-Za-z]{1,16})|(?<=(?<![\w.~-])/\.{1,2})))`
const DATA_VOLUME = String.raw`(?:/System/Volumes/Data)?`

const HOME_PATHS: readonly RegExp[] = [
  // C:\Users\name, C:/Users/name, file:///C:/Users/name
  new RegExp(String.raw`(?:file:///)?[A-Za-z]:[\\/]Users[\\/]${WIN_NAME}(?:[\\/]${TAIL}*)?`, 'gi'),
  // /Users/name, /home/name (also with extra slashes before the name), also as file:///Users/name, in any letter case
  new RegExp(
    String.raw`${POSIX_START}${DATA_VOLUME}/(?:users|home)/+${POSIX_NAME}(?:/${TAIL}*)?`,
    'gi',
  ),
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

// A separator as text can spell it: a slash, an escaped slash, a percent-encoded one or backslashes.
const SEP = String.raw`(?:\\{0,2}/|%2[Ff]|\\{1,2})`
const REST = String.raw`(?:${SEP}${TAIL}*)?`

const TEMP_PATHS: readonly RegExp[] = [
  new RegExp(
    String.raw`(?:file://)?(?:(?:${SEP})?private${SEP}|${SEP}|(?<![A-Za-z0-9]))var${SEP}folders${SEP}[\w+-]{2}${SEP}[\w+-]+${REST}`,
    'g',
  ),
  // PRowlet's and claude's own folders under /tmp; any other /tmp path is ordinary.
  new RegExp(
    String.raw`(?:/private)?/tmp/(?:prowlet-[\w.-]+|claude-\d+(?![\w.-]))(?:/${TAIL}*)?`,
    'g',
  ),
]

const VOLUME_WORD = String.raw`(?:[^\s/\\'"\x60<>()\[\]:*]|['’](?=s(?![A-Za-z]))){1,100}`
const VOLUME_PATH = new RegExp(
  String.raw`(?:file://)?(?:(?<![\w.~-])|(?=/)(?<=(?<![\w.~/-])-{1,2}[A-Za-z]{1,16}))/Volumes/(?:${VOLUME_WORD}(?: ${VOLUME_WORD}){1,3}(?=/)|${VOLUME_WORD})(?:/${TAIL}*)?`,
  'g',
)

// Claude Code names a project's folder after its path, every separator a dash. One part after the name, so a
// style class such as `-Users-tab` alone is left.
const CLAUDE_FOLDER = /(?<![A-Za-z0-9-])-Users-[A-Za-z0-9_.]+(?:-[A-Za-z0-9_.]*)+/g

/** Names that are a role or an example, not a person or a computer. */
const ORDINARY = new Set(
  'mac localhost server home work root node app www-data postgres ubuntu admin user users deploy nobody runner ci docker wheel staff example test your-user username hostname host'.split(
    ' ',
  ),
)
const ordinary = (name: string): boolean => ORDINARY.has(name.toLowerCase())

const MAC = '(?:MacBook|iMac|Mac-mini|Mac-Mini|Mac-Studio|Mac-Pro)'
const MODEL = '(?:-[A-Za-z0-9]{1,20}){0,4}'

/** A Mac's model as a computer's name, with or without a number: nobody's own. */
const MODEL_NAME =
  /^(?:mac(?:book(?:[-_ ](?:pro|air))?|[-_ ](?:mini|studio|pro))?|imac(?:[-_ ]pro)?)(?:[-_ ]?\d{1,3})?$/i

type Shape = {
  kind: LocalKind
  pattern: RegExp
  keep?: (found: string, offset: number, text: string) => boolean
}

const SHAPES: readonly Shape[] = [
  ...TEMP_PATHS.map((pattern): Shape => ({ kind: 'temp-path', pattern })),
  { kind: 'claude-folder', pattern: CLAUDE_FOLDER },
  ...HOME_PATHS.map((pattern): Shape => ({ kind: 'home-path', pattern })),
  {
    // `<Name>s-MacBook-Pro`: a name, so it starts with a capital and is no part of a file's path
    kind: 'computer-name',
    pattern: new RegExp(
      String.raw`(?<![A-Za-z0-9/])[A-Z][A-Za-z0-9]{0,30}s-${MAC}${MODEL}(?:\.local)?(?![A-Za-z0-9/]|\.(?!local)[A-Za-z0-9])`,
      'g',
    ),
  },
  {
    kind: 'computer-name',
    pattern: new RegExp(
      String.raw`(?<![A-Za-z0-9-])(?:[A-Za-z0-9]{1,30}-){0,4}${MAC}${MODEL}\.local`,
      'g',
    ),
  },
]

/** After these, the name of another computer's account: any name before a computer already taken out. */
const BEFORE_COMPUTER: Shape = {
  kind: 'user-name',
  pattern: /(?<![A-Za-z0-9_.-])(?!REDACTED-)[A-Za-z0-9_.-]{1,64}(?=@REDACTED-computer-name)/g,
}

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// One character of a value as it can be written: itself, after Markdown escapes, or percent-encoded.
function spelled(char: string): string {
  if (/[A-Za-z0-9]/.test(char) || char.charCodeAt(0) > 0x7f) return char
  const code = char.charCodeAt(0).toString(16).padStart(2, '0')
  return String.raw`(?:\\{0,2}${escape(char)}|%${code})`
}
const word = (text: string): string => [...text].map(spelled).join('')

/** The parts of a path, without the `/private` macOS puts before /var and /tmp. */
const parts = (path: string): string[] => {
  const list = path.split('/').filter((p) => p !== '')
  return list[0] === 'private' ? list.slice(1) : list
}

// A separator of one of this computer's own folders, also with code marks or a line break around it.
const JOINT = String.raw`(?:[\x60*]{0,2}\r?\n?)?${SEP}(?:[\x60*]{0,2}|\r?\n)?`

// The system's own top folders: one of them alone says nothing about this computer.
const SYSTEM_FOLDERS = new Set(
  'tmp var private Users home root opt usr etc Volumes Library System'.toLowerCase().split(' '),
)

/**
 * Whether a match stands inside a relative path or a web address (`src/Users/<name>`), which is the repository's
 * own or a server's. A rooted path, a variable, a compiler's flag or an encoded one before it is this computer's.
 */
function inRelativePath(_found: string, offset: number, text: string): boolean {
  const floor = Math.max(0, offset - 200)
  let from = offset
  while (from > floor && !/[\s'"\x60()=,;:|<>[\]]/.test(text.charAt(from - 1))) from--
  const before = text.slice(from, offset)
  if (!/[A-Za-z0-9]/.test(before)) return false
  // `//host.example/...` is a web address
  if (/^\/\/[^/]*\./.test(before)) return true
  return !/^(?:[/~$%\\*_]|-{1,2}[A-Za-z])|%|\\[nrt]$/.test(before)
}

/**
 * Whether the second word of a matched volume name starts small, as in `/volumes/data src/Users/name`: that is a
 * volume followed by another path, not a volume called `data src`.
 */
const runsOn = (found: string): boolean =>
  /volumes/i.test(found.split(' ')[0] ?? '') && /^[^ ]+ [a-z]/.test(found)

/** A name as it can be written, in both Unicode forms. */
function spelledName(text: string): string {
  const forms = [...new Set([text.normalize('NFC'), text.normalize('NFD')])]
  return forms.length === 1 ? word(text) : `(?:${forms.map(word).join('|')})`
}

function pathPatterns(path: string, kind: LocalKind): Shape[] {
  const list = parts(path)
  const [first] = list
  if (first === undefined || list.join('/') === 'var/tmp') return []
  if (list.length === 1) {
    // a folder of one part is looked for only as a rooted path, and only for PRowlet's own and temporary folders
    if (kind === 'home-path' || SYSTEM_FOLDERS.has(first.toLowerCase())) return []
    const pattern = new RegExp(
      String.raw`(?<![A-Za-z0-9_.~-])/${spelledName(first)}(?![A-Za-z0-9_.-])${REST}`,
      'gi',
    )
    return [{ kind, pattern }]
  }
  // a volume's name of one or two words, as in `Macintosh HD` (see `runsOn` for the second)
  const volumeWord = String.raw`[^\s/\\'"\x60:]{1,60}`
  const volume = String.raw`Volumes${SEP}${volumeWord}(?: ${volumeWord})?`
  const before = String.raw`(?:file://(?:localhost)?)?(?:(?:(?:${SEP})?System${SEP}Volumes${SEP}Data|(?:${SEP})?private|${SEP}${volume})(?=${SEP})|(?<![A-Za-z0-9])(?=System|private))?`
  const start = String.raw`(?:${SEP}{1,2}|(?<![A-Za-z0-9]))`
  return [
    {
      kind,
      pattern: new RegExp(
        `${before}${start}${list.map(spelledName).join(JOINT)}(?![A-Za-z0-9_-])${REST}`,
        'gi',
      ),
      keep: (found, offset, text) => runsOn(found) || inRelativePath(found, offset, text),
    },
    {
      // as Claude Code names its folders: every character that is not a letter or digit is a dash
      kind: 'claude-folder',
      pattern: new RegExp(
        String.raw`(?<![A-Za-z0-9])(?:-private)?-${list.map((p) => p.replace(/[^A-Za-z0-9]/g, '-')).join('-')}(?![A-Za-z0-9])(?:-[A-Za-z0-9_.]*)*`,
        'gi',
      ),
    },
  ]
}

/** The volumes this computer's own folders lie on. */
const ownVolumes = (facts: LocalFacts): string[] => [
  ...new Set(
    [...facts.homes, ...facts.temps, ...facts.folders]
      .map((path) => /^\/Volumes\/([^/]+)/.exec(path)?.[1])
      .filter((name): name is string => name !== undefined),
  ),
]

/**
 * A volume that is this computer's own, or plainly somebody's (`<Name>'s Disk`, one named after the account).
 * Any other (`/Volumes/...`) is what a script of any repository says.
 */
function volumePatterns(facts: LocalFacts): Shape[] {
  const user = facts.user.length < 2 || ordinary(facts.user) ? null : facts.user
  const somebodys = (found: string): boolean => {
    // the first word says whose it is: the words after it may be the sentence going on
    const name = found.slice(found.indexOf('/Volumes/') + '/Volumes/'.length).split(/[ /]/)[0] ?? ''
    if (/['’]s(?![A-Za-z])/.test(name)) return true
    return user !== null && new RegExp(`(?<![A-Za-z])${escape(user)}`, 'i').test(name)
  }
  return [
    ...ownVolumes(facts).map((name): Shape => ({
      kind: 'volume-path',
      pattern: new RegExp(
        String.raw`(?:file://)?(?<![A-Za-z0-9_.~-])/Volumes/${spelledName(name)}(?![A-Za-z0-9_-])${REST}`,
        'gi',
      ),
    })),
    { kind: 'volume-path', pattern: VOLUME_PATH, keep: (found) => !somebodys(found) },
  ]
}

/**
 * This computer's name, and the first label of a longer one. A name that is plainly somebody's
 * (`<Name>s-MacBook-Pro`, `<name>-mbp`) is taken out wherever it stands. An ordinary word, a Mac's model or a
 * one-word name is also what a file or a sentence says, so it is taken only where it is plainly a host.
 */
function hostPatterns(hostName: string): Shape[] {
  const base = hostName.replace(/(?:\.(?:local|lan|home))?\.?$/i, '')
  const names = [...new Set([base, base.split('.')[0] ?? ''])]
  return names.flatMap((name) => (name.length < 2 || ordinary(name) ? [] : namePatterns(name)))
}

function namePatterns(name: string): Shape[] {
  const pieces = name.split(/[-_ ]+/).filter((p) => p !== '')
  const spelledPieces = pieces.map((piece, i) =>
    // `<Name>s-...` is also shown as `<Name>'s ...`
    i === 0 && /[A-Za-z]s$/.test(piece) && pieces.length > 1
      ? String.raw`${spelledName(piece.slice(0, -1))}(?:'|’|\\{1,2}'|%27|&#39;)?s`
      : spelledName(piece),
  )
  const spelled = spelledPieces.join(String.raw`(?:\\{0,2}[-_]|[ \t]|%20)`)
  const domain = String.raw`(?:\\{0,2}\.(?:local|lan|home))`
  const end = String.raw`(?![A-Za-z0-9_-]|\.[A-Za-z0-9])`
  const words = name.split(/[-_ .]+/)
  const somebodys =
    words.length > 1 && name.length >= 4 && !MODEL_NAME.test(name) && !words.every(ordinary)
  const patterns = somebodys
    ? [String.raw`(?<![A-Za-z0-9])${spelled}${domain}?(?![A-Za-z0-9])`]
    : [
        String.raw`(?<=[A-Za-z0-9_.-]@)${spelled}${domain}?${end}`,
        String.raw`(?<![A-Za-z0-9_.-])${spelled}\.(?:local|lan)(?![A-Za-z0-9_(-]|\.[A-Za-z0-9])`,
        String.raw`(?<=\b(?:HOSTNAME=["']?|Host:[ \t]{0,4}))${spelled}${domain}?${end}`,
      ]
  return patterns.map((source): Shape => ({
    kind: 'computer-name',
    pattern: new RegExp(source, 'gi'),
  }))
}

// The account name alone may be an ordinary word or a colleague's name, so it is taken only where it is
// plainly the account: in a rooted local path, after `~`, before `@` of a local computer, or where a shell or
// a record names the account.
function userPatterns(user: string): Shape[] {
  if (user.length < 2 || ordinary(user)) return []
  const name = spelledName(user)
  const after = String.raw`(?![A-Za-z0-9_-])`
  // the name is matched first and what stands before it looked at then, so the time grows with the text
  const before = (lead: string, tail = after): Shape => ({
    kind: 'user-name',
    pattern: new RegExp(`${name}(?<=${lead}${name})${tail}`, 'gi'),
  })
  return [
    before(
      String.raw`(?<![\w.~-])/(?:tmp|private|var|opt|Library|Volumes)/(?:[^\s/'"]{1,64}/){0,4}`,
    ),
    before(String.raw`(?<![\w~])~`),
    before(String.raw`\b(?:USER|LOGNAME)=["']?`),
    before(String.raw`\b[ug]id=\d{1,10}\(`, String.raw`(?=\))`),
    before(String.raw`"(?:user|username|logname)"[ \t]{0,4}:[ \t]{0,4}"`, '(?=")'),
    {
      kind: 'user-name',
      pattern: new RegExp(
        String.raw`(?<![A-Za-z0-9_.-])${name}(?=@(?:REDACTED-computer-name|[A-Za-z0-9-]{1,63}\.local\b))`,
        'gi',
      ),
    },
  ]
}

const compiled = new WeakMap<LocalFacts, readonly Shape[]>()

/** By value first, the longer folders before the home folder they usually lie in; then the shapes. */
function shapesFor(facts: LocalFacts): readonly Shape[] {
  let list = compiled.get(facts)
  if (list === undefined) {
    const paths = (values: readonly string[], kind: LocalKind): Shape[] =>
      values.flatMap((value) => pathPatterns(value, kind))
    list = [
      ...paths(facts.folders, 'state-path'),
      ...paths(facts.temps, 'temp-path'),
      ...paths(facts.homes, 'home-path'),
      ...hostPatterns(facts.hostName),
      ...volumePatterns(facts),
      ...SHAPES,
      BEFORE_COMPUTER,
      ...userPatterns(facts.user),
    ]
    compiled.set(facts, list)
  }
  return list
}

const CHECKOUT = new RegExp(`${WORKSPACE_FOLDER}/(?:run|check)-[A-Za-z0-9_-]+/tree/`, 'g')
// what cannot stand inside the folders above a checkout: where this ends, the path began
const BEFORE_PATH = /[\s'"\x60<>()[\]=,:;|]/

/** A file named by its place in a review checkout, as the repository names it. */
export function inRepositoryWords(text: string): string {
  if (!text.includes(WORKSPACE_FOLDER)) return text
  let out = ''
  let kept = 0
  for (const found of text.matchAll(CHECKOUT)) {
    let from = found.index
    while (from > kept && !BEFORE_PATH.test(text.charAt(from - 1))) from--
    const above = text.slice(from, found.index)
    // a flag or an emphasis mark glued before the path stays
    const lead = /^(?:-[A-Za-z]{1,16}|[*_~]+)(?=\/)/.exec(above)?.[0] ?? ''
    if (/^\/\//.test(above) && text.slice(Math.max(kept, from - 5), from) === 'file:') from -= 5
    out += text.slice(kept, from) + lead
    kept = found.index + found[0].length
  }
  return out + text.slice(kept)
}

/** The text without this computer's facts, or any computer's; how many were taken out, by kind. */
export function withoutLocalFacts(input: string, facts: LocalFacts): Redacted {
  let text = inRepositoryWords(input)
  let count = 0
  const kinds: RedactionKinds = {}
  for (const { kind, pattern, keep } of shapesFor(facts)) {
    // no pattern has a capturing group, so the offset and the whole text follow the match
    text = text.replace(pattern, (found: string, offset: number, whole: string) => {
      if (keep?.(found, offset, whole) === true) return found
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

export const thisComputer = (): LocalFacts => current
