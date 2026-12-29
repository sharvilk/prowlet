// How a commit's files are put in a folder: git commands, as data. The files are written by git
// running against a private, empty repository made under the run folder, with the source clone's
// object store attached as an alternate. The commands that write the files therefore never read the
// clone's own configuration (filter drivers, hooks, fsmonitor, attributes), nor the user's and the
// system's, so no
// smudge or process filter (git-crypt, Git LFS and the like) can run. There is no hook to run, and no
// .git in the result; submodules come out as empty folders. `git archive` is avoided on purpose: an
// `export-ignore` line in the pull request's `.gitattributes` would hide files from the review.
//
//   git --git-dir <clone> rev-parse --git-path objects   ─► the clone's object folder (never `-C`, which can walk up to another repository)
//   git init --template=                (private folder) ─► an empty repository, no hooks, no config
//   git read-tree <commit>                               ─► the index, objects read via the alternate
//   git ls-tree -r -l <commit>                           ─► every file's size and name, before anything is written
//   git checkout-index --all --prefix=<tree>/            ─► the files
//   (with a path list: git checkout-index -z --stdin ...  ─► only those files, named literally)

import { CHECKOUT_FREE_SPACE_SHARE, CHECKOUT_MAX_BYTES, CHECKOUT_MAX_FILES } from './limits.js'
import { cleanPath } from './pathEnv.js'

export type GitCommand = {
  /** The git subcommand, for messages. */
  name: string
  args: string[]
  env: Record<string, string>
  /** Text written to git's standard input, when the command reads a list from it. */
  stdin?: string
}

/** The only variables git gets from the caller. */
const GIT_ENV_ALLOW: readonly string[] = ['PATH', 'LANG', 'LC_ALL', 'TMPDIR']

export type GitEnvOptions = {
  /** The index file git reads and writes. */
  indexFile: string
  /** A fake home folder. */
  home: string
  /** The private repository's `.git` folder. */
  gitDir?: string
  /** The folder holding the objects of the repository the commit comes from. */
  objectsDir?: string
}

export function gitEnv(
  source: Readonly<Record<string, string | undefined>>,
  options: GitEnvOptions,
): Record<string, string> {
  const env: Record<string, string> = {}
  for (const name of GIT_ENV_ALLOW) {
    const value = source[name]
    if (value === undefined) continue
    if (name === 'PATH') {
      const cleaned = cleanPath(value)
      if (cleaned !== '') env[name] = cleaned
    } else {
      env[name] = value
    }
  }
  return {
    ...env,
    HOME: options.home,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_LFS_SKIP_SMUDGE: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_INDEX_FILE: options.indexFile,
    ...(options.gitDir === undefined ? {} : { GIT_DIR: options.gitDir }),
    ...(options.objectsDir === undefined
      ? {}
      : { GIT_ALTERNATE_OBJECT_DIRECTORIES: quoteAlternate(options.objectsDir) }),
  }
}

// Git splits GIT_ALTERNATE_OBJECT_DIRECTORIES on ':' unless an entry is double-quoted, C style, so a
// clone whose path holds a ':' would otherwise fail to check out.
export function quoteAlternate(path: string): string {
  const escaped = path
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t')
  return `"${escaped}"`
}

// Set on every command in addition to ignoring the configuration files: if a file were ever read, it
// still could not name a hooks folder or a filter.
const SAFE_CONFIG: readonly string[] = [
  'core.hooksPath=/dev/null',
  'core.fsmonitor=false',
  'core.attributesFile=/dev/null',
  'filter.lfs.smudge=',
  'filter.lfs.process=',
  'filter.lfs.required=false',
  'submodule.recurse=false',
]

const BASE: string[] = SAFE_CONFIG.flatMap((setting) => ['-c', setting])

/**
 * Asks the source clone where its objects are; the answer is on standard output. The clone is named with
 * `--git-dir`, never `-C`: with `-C`, a clone folder that exists but is not a repository makes git walk up the
 * folders above it and answer for whatever repository it finds there.
 */
export function objectsDirCommand(repoDir: string, env: Record<string, string>): GitCommand {
  return {
    name: 'rev-parse',
    args: [
      ...BASE,
      '--git-dir',
      repoDir,
      'rev-parse',
      '--path-format=absolute',
      '--git-path',
      'objects',
    ],
    env,
  }
}

/** Makes the empty repository `scratchDir/.git`, with no template (so no hooks and no config). */
export function initCommand(scratchDir: string, env: Record<string, string>): GitCommand {
  return { name: 'init', args: [...BASE, 'init', '--quiet', '--template=', scratchDir], env }
}

/**
 * Lists every path in the index `read-tree` filled (the commit's whole tree, one path per NUL), run in
 * `scratchDir` with the checkout's index, home and private repository (it needs no object store).
 * Unlike a walk of the folder, it still shows two paths that a case-insensitive file system keeps as
 * one file.
 */
export function lsFilesCommand(env: Record<string, string>): GitCommand {
  return { name: 'ls-files', args: [...BASE, 'ls-files', '-z'], env }
}

/** Asks whether the clone holds `commit` as a commit: it tells a missing object from a tree that git cannot write out. */
export function commitPresentCommand(commit: string, env: Record<string, string>): GitCommand {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error('the commit is not 40 hex digits')
  return { name: 'cat-file', args: [...BASE, 'cat-file', '-e', `${commit}^{commit}`], env }
}

/** Lists every path of `commit`'s tree (NUL separated), failing when a tree or the commit itself is missing. */
export function lsTreeCommand(commit: string, env: Record<string, string>): GitCommand {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error('the commit is not 40 hex digits')
  return {
    name: 'ls-tree',
    args: [...BASE, 'ls-tree', '-r', '-t', '-z', '--name-only', commit],
    env,
  }
}

/**
 * Lists every file of `commit` with its size. With `core.quotepath` on, a name that is not plain ASCII comes out as
 * escaped bytes, so its bytes can be checked: decoded as text they could not.
 */
export function treeSizesCommand(commit: string, env: Record<string, string>): GitCommand {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error('the commit is not 40 hex digits')
  return {
    name: 'ls-tree',
    args: [...BASE, '-c', 'core.quotepath=true', 'ls-tree', '-r', '-l', '--full-tree', commit],
    env,
  }
}

const ESCAPES: Readonly<Record<string, number>> = {
  a: 7,
  b: 8,
  t: 9,
  n: 10,
  v: 11,
  f: 12,
  r: 13,
  '"': 34,
  '\\': 92,
}

/** A name as git quotes it, back to the text it stands for; null when its bytes are not valid UTF-8. */
export function unquoteName(name: string): string | null {
  if (!name.startsWith('"')) return name
  const bytes: number[] = []
  const body = name.slice(1, -1)
  for (let at = 0; at < body.length; at++) {
    if (body[at] !== '\\') {
      bytes.push(body.charCodeAt(at))
      continue
    }
    const next = body[at + 1] ?? ''
    if (next >= '0' && next <= '7') {
      bytes.push(Number.parseInt(body.slice(at + 1, at + 4), 8))
      at += 3
    } else {
      bytes.push(ESCAPES[next] ?? next.charCodeAt(0))
      at += 1
    }
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(new Uint8Array(bytes))
  } catch {
    return null
  }
}

/** What a checkout may write. */
export type CheckoutLimits = { maxBytes: number; maxFiles: number }

export const DEFAULT_CHECKOUT_LIMITS: CheckoutLimits = {
  maxBytes: CHECKOUT_MAX_BYTES,
  maxFiles: CHECKOUT_MAX_FILES,
}

/**
 * Why the files of a `treeSizesCommand` listing must not be written, or null when they may be. `only` narrows the
 * check to the paths a partial checkout writes. `freeBytes` is what the volume written to has free.
 */
export function checkoutRefusal(
  listing: string,
  limits: CheckoutLimits,
  freeBytes: number,
  only?: ReadonlySet<string>,
): 'files-too-large' | 'low-disk' | 'unreadable-tree' | null {
  let files = 0
  let bytes = 0
  let badName = false
  for (const line of listing.split('\n')) {
    const tab = line.indexOf('\t')
    if (tab < 0) continue
    const name = unquoteName(line.slice(tab + 1))
    if (only !== undefined && (name === null || !only.has(name))) continue
    badName ||= name === null
    files++
    // a submodule has no size: it comes out as an empty folder
    bytes += Number(line.slice(0, tab).split(/ +/)[3]) || 0
  }
  if (files > limits.maxFiles || bytes > limits.maxBytes) return 'files-too-large'
  // the machine's doing, not the pull request's: the same commit may fit later
  if (bytes > freeBytes / CHECKOUT_FREE_SPACE_SHARE) return 'low-disk'
  return badName ? 'unreadable-tree' : null
}

/**
 * True when a path the checkout wrote is not in the folder under that very name. That alone loses nothing: two folders
 * that differ only in case or Unicode form become one on a volume that ignores it (see `lostToOneName`).
 */
export function missingFromDisk(wrote: readonly string[], onDisk: readonly string[]): boolean {
  const present = new Set(onDisk)
  return wrote.some((path) => !present.has(path))
}

/** What opening a written path finds: the file's identity and whether it is a folder holding something; null, nothing. */
export type Found = { id: string; filledFolder: boolean } | null

/**
 * True when a written path lost its file: nothing opens under it, a folder with entries stands there (a submodule
 * comes out empty), or two written paths open one file.
 */
export function lostToOneName(found: readonly Found[]): boolean {
  const seen = new Set<string>()
  return found.some((at) => {
    if (at === null || at.filledFolder || seen.has(at.id)) return true
    seen.add(at.id)
    return false
  })
}

const MAX_NAME_BYTES = 255

/**
 * The longest absolute path, in bytes, a file system opens without refusing it: macOS's PATH_MAX
 * is 1,024 (so 1,023 bytes of path), Linux's is 4,096 (4,095). Any other platform is taken as Linux.
 */
export function maxPathBytes(platform: string): number {
  return platform === 'darwin' ? 1023 : 4095
}

/**
 * True when a path has a component of 256 bytes or more, or when the checkout folder's own path, a
 * slash and the path come to the platform's limit (1,024 bytes on macOS, 4,096 on Linux) or more:
 * names a file system refuses (it is the absolute path `checkout-index` opens that the file
 * system measures).
 */
export function hasOverlongName(
  paths: readonly string[],
  treeDir: string,
  platform: string,
): boolean {
  const lead = Buffer.byteLength(treeDir) + 1
  const longest = maxPathBytes(platform)
  return paths.some(
    (path) =>
      lead + Buffer.byteLength(path) > longest ||
      path.split('/').some((part) => Buffer.byteLength(part) > MAX_NAME_BYTES),
  )
}

/** A dry run of `read-tree`: it applies git's name checks to the commit's tree and writes no index (it only makes and removes the index lock), so a full disk does not fail it unless no file can be created at all. */
export function readTreeDryRunCommand(commit: string, env: Record<string, string>): GitCommand {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error('the commit is not 40 hex digits')
  return { name: 'read-tree', args: [...BASE, 'read-tree', '-n', commit], env }
}

/**
 * The two commands that fill `treeDir` (ending without a slash) from `commit`. They run in
 * `scratchDir` with `env` carrying the private repository (`GIT_DIR`) and the alternate object store.
 */
export function checkoutCommands(
  commit: string,
  treeDir: string,
  env: Record<string, string>,
): GitCommand[] {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error('the commit is not 40 hex digits')
  return [
    { name: 'read-tree', args: [...BASE, 'read-tree', commit], env },
    {
      name: 'checkout-index',
      args: [...BASE, 'checkout-index', '--all', '--force', `--prefix=${treeDir}/`],
      env,
    },
  ]
}

/**
 * `checkout-index` for a literal list of paths instead of the whole index: the paths are written to
 * standard input, NUL separated, so none is read as a pattern or an option. Each must be in the index (git
 * fails on one that is not), so the caller narrows the list to the index first (`pathsInIndex`).
 */
export function checkoutPathsCommand(
  treeDir: string,
  paths: readonly string[],
  env: Record<string, string>,
): GitCommand {
  return {
    name: 'checkout-index',
    args: [...BASE, 'checkout-index', '--force', '-z', '--stdin', `--prefix=${treeDir}/`],
    env,
    stdin: paths.map((path) => `${path}\0`).join(''),
  }
}

/** The paths of `wanted` that are in the index listing `ls-files -z` printed, each once, in the order wanted. */
export function pathsInIndex(wanted: readonly string[], listing: string): string[] {
  const present = new Set(listing.split('\0').filter((path) => path !== ''))
  return [...new Set(wanted)].filter((path) => present.has(path))
}
