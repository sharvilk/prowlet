// The workspace sanitizer's decisions, from a listing of a checked-out tree. Nothing here touches
// a file: the workspace port lists the tree, this decides what to rename or remove, and the port
// does it. Paths are relative to the tree's root, with `/` separators, and never start with `/`.

/** One thing in the tree. A link's `target` is the text stored in the link. */
export type TreeEntry =
  { path: string; kind: 'file' | 'dir' } | { path: string; kind: 'symlink'; target: string }

export type SanitizeAction =
  { type: 'rename'; from: string; to: string } | { type: 'remove'; path: string; reason: string }

export type Violation = { path: string; reason: string }

/** What an instruction file is renamed to: the name loses its leading dot and gets this prefix. */
export const INERT_PREFIX = 'prowlet-inert-'

/**
 * The names Claude Code loads on its own from a repository, plus the ignore files ripgrep (behind the
 * Grep and Glob tools) honours without a .git, which could hide files from the review.
 */
export const INSTRUCTION_NAMES: readonly string[] = [
  'CLAUDE.md',
  'AGENTS.md',
  'CLAUDE.local.md',
  '.claude',
  '.mcp.json',
  '.ignore',
  '.rgignore',
  '.env',
  '.env.local',
  '.env.development',
  '.env.development.local',
  '.env.production',
  '.env.production.local',
  '.env.test',
  '.env.test.local',
  'bunfig.toml',
  '.bunfig.toml',
]

/** `.env` and every `.env.<anything>` (`.env.local`, `.env.production`, ...), but not `.envrc` or `env.d.ts`. */
const ENV_FILE = /^\.env(\..*)?$/s

/**
 * A name as the default macOS file system sees it: compatibility-normalised, then case-folded
 * beyond ASCII (the long s U+017F and the Kelvin sign U+212A become `s` and `k`, so a name with
 * the long s in place of the S in `AGENTS.md` opens that file). Two names that fold to the same text
 * may be the same file.
 */
export function foldName(name: string): string {
  // Lower first: the capital sharp s (U+1E9E) is its own upper case, so only lowering it first brings
  // it to `ss`, as macOS does.
  return name.normalize('NFKD').toLowerCase().toUpperCase().toLowerCase().normalize('NFKD')
}

const FOLDED_INSTRUCTION_NAMES = new Set(INSTRUCTION_NAMES.map(foldName))

export function isInstructionName(name: string): boolean {
  const folded = foldName(name)
  return FOLDED_INSTRUCTION_NAMES.has(folded) || ENV_FILE.test(folded)
}

function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1)
}

function parentOf(path: string): string {
  const slash = path.lastIndexOf('/')
  return slash < 0 ? '' : path.slice(0, slash)
}

function join(parent: string, name: string): string {
  return parent === '' ? name : `${parent}/${name}`
}

/**
 * What to do to a tree so Claude Code finds nothing to load from it: remove every symbolic link,
 * whatever it points at (the kernel resolves `..` after a linked folder against the link's real
 * target, so no reading of a target by its text can be trusted), then rename every instruction file
 * and folder, at every depth. Renames run deepest first, so a path stays valid until its own turn. The
 * renamed content is still there to be read as data.
 */
export function planSanitize(entries: readonly TreeEntry[]): SanitizeAction[] {
  const actions: SanitizeAction[] = []
  const removed = new Set<string>()
  for (const entry of entries) {
    if (entry.kind !== 'symlink') continue
    removed.add(entry.path)
    actions.push({ type: 'remove', path: entry.path, reason: 'a symbolic link' })
  }

  // Names taken in each folder, folded: a rename must not land on something that exists.
  const taken = new Map<string, Set<string>>()
  for (const entry of entries) {
    if (removed.has(entry.path)) continue
    const folder = parentOf(entry.path)
    const names = taken.get(folder) ?? new Set<string>()
    names.add(foldName(baseName(entry.path)))
    taken.set(folder, names)
  }

  const toRename = entries
    .filter((entry) => !removed.has(entry.path) && isInstructionName(baseName(entry.path)))
    .sort(
      (a, b) => b.path.split('/').length - a.path.split('/').length || (a.path < b.path ? -1 : 1),
    )
  for (const entry of toRename) {
    const folder = parentOf(entry.path)
    const names = taken.get(folder) ?? new Set<string>()
    const stem = INERT_PREFIX + baseName(entry.path).replace(/^\./, '')
    let name = stem
    for (let n = 2; names.has(foldName(name)); n++) name = `${stem}-${n}`
    names.add(foldName(name))
    taken.set(folder, names)
    actions.push({ type: 'rename', from: entry.path, to: join(folder, name) })
  }
  return actions
}

/** What is still wrong with a tree: run it on a fresh listing after the plan was applied. */
export function findViolations(entries: readonly TreeEntry[]): Violation[] {
  const found: Violation[] = []
  for (const entry of entries) {
    if (isInstructionName(baseName(entry.path))) {
      found.push({
        path: entry.path,
        reason: 'an instruction file or folder that Claude Code would load',
      })
    }
    if (entry.kind === 'symlink') found.push({ path: entry.path, reason: 'a symbolic link' })
  }
  return found
}
