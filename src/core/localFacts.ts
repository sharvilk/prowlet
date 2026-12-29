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
  new RegExp(String.raw`(?:/private)?/tmp/(?:prowlet|claude)[\w.-]*(?:/${TAIL}*)?`, 'g'),
]

const VOLUME_WORD = String.raw`[^\s/\\'"\x60<>()\[\]:*]{1,100}`
const VOLUME_PATH = new RegExp(
  String.raw`(?:file://)?(?:(?<![\w.~-])|(?=/)(?<=(?<![\w.~/-])-{1,2}[A-Za-z]{1,16}))/Volumes/(?:${VOLUME_WORD}(?: ${VOLUME_WORD}){1,3}(?=/)|${VOLUME_WORD})(?:/${TAIL}*)?`,
  'g',
)

// Claude Code names a project's folder after its path, every separator a dash.
const CLAUDE_FOLDER = /(?<![A-Za-z0-9-])-Users-[A-Za-z0-9_.]+(?:-[A-Za-z0-9_.]*)*/g

/** Names that are a role or an example, not a person or a computer. */
const ORDINARY = new Set(
  'mac localhost server home work root node app www-data postgres ubuntu admin user users deploy nobody runner ci docker wheel staff example test your-user username hostname host'.split(
    ' ',
  ),
)
const ordinary = (name: string): boolean => ORDINARY.has(name.toLowerCase())

const MAC = '(?:MacBook|iMac|Mac-mini|Mac-Mini|Mac-Studio|Mac-Pro)'
const MODEL = '(?:-[A-Za-z0-9]{1,20}){0,4}'

type Shape = { kind: LocalKind; pattern: RegExp; keep?: (found: string) => boolean }

const SHAPES: readonly Shape[] = [
  ...TEMP_PATHS.map((pattern): Shape => ({ kind: 'temp-path', pattern })),
  { kind: 'volume-path', pattern: VOLUME_PATH },
  { kind: 'claude-folder', pattern: CLAUDE_FOLDER },
  ...HOME_PATHS.map((pattern): Shape => ({ kind: 'home-path', pattern })),
  {
    kind: 'computer-name',
    pattern: new RegExp(
      String.raw`(?<![A-Za-z0-9])[A-Za-z][A-Za-z0-9]{0,30}s-${MAC}${MODEL}(?:\.local)?`,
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
  {
    kind: 'computer-name',
    pattern: /(?<![A-Za-z0-9_.-])[A-Za-z0-9_.-]{1,64}@[A-Za-z0-9-]{1,63}\.local(?![A-Za-z0-9_.-])/g,
  },
  {
    kind: 'user-name',
    pattern: /(?<![A-Za-z0-9_.-])(?!REDACTED-)[A-Za-z0-9_.-]{1,64}(?=@REDACTED-computer-name)/g,
  },
  {
    kind: 'user-name',
    pattern: /(?<=\b[ug]id=\d{1,10}\()(?!REDACTED)[^()\s]{1,64}(?=\))/g,
    keep: ordinary,
  },
  {
    kind: 'user-name',
    pattern: /(?<=\b(?:USER|LOGNAME)=["']?)(?!REDACTED-)[A-Za-z_][A-Za-z0-9_.-]{0,63}/g,
    keep: ordinary,
  },
  {
    kind: 'computer-name',
    pattern: /(?<=\bHOSTNAME=["']?)(?!REDACTED-)[A-Za-z0-9][A-Za-z0-9_.-]{0,253}/g,
    // a domain name is a server's address, not a computer's own name
    keep: (name) => ordinary(name) || (name.includes('.') && !/\.(?:local|lan|home)$/i.test(name)),
  },
]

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

/** A folder of one part, and the system's own temporary folders, say nothing about this computer. */
const worthLooking = (path: string): boolean =>
  parts(path).length >= 2 && !['var/tmp'].includes(parts(path).join('/'))

function pathPatterns(path: string, kind: LocalKind): Shape[] {
  const list = parts(path)
  const before = String.raw`(?:file://(?:localhost)?)?(?:(?:(?:${SEP})?System${SEP}Volumes${SEP}Data|(?:${SEP})?private)(?=${SEP})|(?<![A-Za-z0-9])(?=System|private))?`
  const start = String.raw`(?:${SEP}{1,2}|(?<![A-Za-z0-9]))`
  return [
    {
      kind,
      pattern: new RegExp(
        `${before}${start}${list.map(word).join(SEP)}(?![A-Za-z0-9_-])${REST}`,
        'gi',
      ),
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

function hostPattern(hostName: string): Shape[] {
  const base = hostName.replace(/\.local\.?$/i, '')
  if (base.length < 4 || ordinary(base)) return []
  const pieces = base.split(/[-_ ]+/).filter((p) => p !== '')
  const spelledPieces = pieces.map((piece, i) =>
    // `Rileys-...` is also shown as `Riley's ...`
    i === 0 && /[A-Za-z]s$/.test(piece) && pieces.length > 1
      ? String.raw`${word(piece.slice(0, -1))}(?:'|’|\\{1,2}'|%27|&#39;)?s`
      : word(piece),
  )
  const joint = String.raw`(?:\\{0,2}[-_]|[ \t]|%20)`
  return [
    {
      kind: 'computer-name',
      pattern: new RegExp(
        String.raw`(?<![A-Za-z0-9])${spelledPieces.join(joint)}(?:\\{0,2}\.local)?(?![A-Za-z0-9])`,
        'gi',
      ),
    },
  ]
}

// The account name alone may be an ordinary word or a colleague's name, so it is taken only where it is
// plainly the account: in a local path, after `~`, before `@` of a local computer.
function userPatterns(user: string): Shape[] {
  if (user.length < 2 || ordinary(user)) return []
  const name = word(user)
  const after = String.raw`(?![A-Za-z0-9_-])`
  return [
    {
      kind: 'user-name',
      pattern: new RegExp(
        String.raw`${name}(?<=/(?:tmp|private|var|opt|Library|Volumes)/(?:[^\s/'"]{1,64}/){0,4}${name})${after}`,
        'gi',
      ),
    },
    { kind: 'user-name', pattern: new RegExp(String.raw`(?<=(?<![\w~])~)${name}${after}`, 'g') },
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
      values.filter(worthLooking).flatMap((value) => pathPatterns(value, kind))
    list = [
      ...paths(facts.folders, 'state-path'),
      ...paths(facts.temps, 'temp-path'),
      ...paths(facts.homes, 'home-path'),
      ...hostPattern(facts.hostName),
      ...SHAPES,
      ...userPatterns(facts.user),
    ]
    compiled.set(facts, list)
  }
  return list
}

const TOKEN = /[^\s'"\x60<>()[\]=,]+/g
const CHECKOUT = new RegExp(`${WORKSPACE_FOLDER}/(?:run|check)-[A-Za-z0-9_-]+/tree/`)

/** A file named by its place in a review checkout, as the repository names it. */
export function inRepositoryWords(text: string): string {
  if (!text.includes(WORKSPACE_FOLDER)) return text
  return text.replace(TOKEN, (token) => {
    const found = CHECKOUT.exec(token)
    if (found === null) return token
    const slash = token.indexOf('/')
    const lead = slash < found.index ? token.slice(0, slash).replace(/file:$/, '') : ''
    return lead + token.slice(found.index + found[0].length)
  })
}

/** The text without this computer's facts, or any computer's; how many were taken out, by kind. */
export function withoutLocalFacts(input: string, facts: LocalFacts): Redacted {
  let text = inRepositoryWords(input)
  let count = 0
  const kinds: RedactionKinds = {}
  for (const { kind, pattern, keep } of shapesFor(facts)) {
    text = text.replace(pattern, (found: string) => {
      if (keep?.(found) === true) return found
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
