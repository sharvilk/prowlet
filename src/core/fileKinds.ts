// The changed files that need a closer look: where a pull request can change how code is built, what
// it pulls in, what runs against a database, what runs by itself, or who holds a secret. A match here
// is what makes the review run its scrutiny pass; nothing a model or the pull request's text says has
// a way in, because the only input is the list of paths git reports.
//
//   path ─► kindOfPath (publication-files.ts, the one list) ─► [] | [kind]
//
// The list is the same one that stops an approval, so the two cannot drift apart; a few extra shapes
// (nested CI folders, `cfn/`, a secret word in a file name) only widen the scrutiny pass. Matching is on the
// path alone, case-insensitive, by whole folder or file names, so a name that only contains a word
// (`docs/workflows.md`, `lockfile-notes.md`) does not match.

import { chartRootsOf, kindOfPath, kindsOfPath } from './publication-files.js'
import type { SensitiveKind } from './publication-types.js'

export type FileKind =
  | 'ci'
  | 'dependency_manifest'
  | 'lockfile'
  | 'migration'
  | 'secrets'
  | 'repo_settings'
  | 'agent_instructions'
  | 'infrastructure'
  | 'access_policy'
  | 'auto_run'

export type RiskFile = { path: string; kind: FileKind }

/**
 * The kinds a change can use to attack the repository or the review itself: who can read a secret, who may do what,
 * what runs in the pipeline or by itself, the repository's settings and the instructions an agent follows. A finding on
 * such a file is treated as a security finding wherever a rule is about security. Migrations, dependency files, lock
 * files and infrastructure are risky but not in this list.
 */
export const ATTACK_KINDS: readonly FileKind[] = [
  'secrets',
  'access_policy',
  'ci',
  'auto_run',
  'repo_settings',
  'agent_instructions',
]

/**
 * Whether a file path is of an attack kind. Each kind is judged on its own pattern: a path that is a migration and
 * also a secret (`secrets/seed_admin.sql`) is an attack path, which the first matching kind alone would miss.
 * Known limit: the note rules see only the path a finding names, which is the new path of a renamed file, so a file
 * renamed out of an attack path (a workflow moved out of `.github/workflows/`) is judged on where it is now; the old
 * path of a rename does not reach the rule.
 */
export const isAttackPath = (path: string): boolean =>
  kindsOfPath(path).some((kind) => ATTACK_KINDS.includes(KIND_NAMES[kind])) ||
  classifyPath(path).some((kind) => ATTACK_KINDS.includes(kind))

const KIND_NAMES: Readonly<Record<SensitiveKind, FileKind>> = {
  'ci-workflow': 'ci',
  'dependency-manifest': 'dependency_manifest',
  lockfile: 'lockfile',
  'repository-settings': 'repo_settings',
  'review-instructions': 'agent_instructions',
  migration: 'migration',
  secrets: 'secrets',
  infrastructure: 'infrastructure',
  'access-policy': 'access_policy',
  'auto-run': 'auto_run',
}

// Shapes that only widen where the scrutiny pass looks. They are not sensitive: whether a change stops an
// approval is decided by `kindOfPath` alone.
const SCRUTINY_ONLY: readonly (readonly [RegExp, FileKind])[] = [
  [/(^|\/)\.(circleci|buildkite)\//, 'ci'],
  [/(^|\/)cfn\//, 'infrastructure'],
  [/(^|\/)copilot-instructions\.md$/, 'agent_instructions'],
  [
    /(^|\/)([^/]*[^a-z/])?(secrets?|credentials?|passwords?|passwd|passcodes?|passphrases?)([^a-z/][^/]*)?$/,
    'secrets',
  ],
]

/** The kinds of risk a path carries; empty for an ordinary file. `chartRoots` are the folders of changed `Chart.yaml` files. */
export function classifyPath(path: string, chartRoots: string[] = []): FileKind[] {
  const kind = kindOfPath(path, chartRoots)
  if (kind !== null) return [KIND_NAMES[kind]]
  const p = path.replace(/\\/g, '/').toLowerCase()
  const extra = SCRUTINY_ONLY.find(([pattern]) => pattern.test(p))
  return extra === undefined ? [] : [extra[1]]
}

/** Every changed path with a kind, one entry per path, in the order given. */
export function riskFiles(paths: readonly string[]): RiskFile[] {
  const chartRoots = chartRootsOf(
    paths.map((path) => ({ path, oldPath: null, changedLines: null })),
  )
  return paths.flatMap((path) =>
    classifyPath(path, chartRoots).map((kind): RiskFile => ({ path, kind })),
  )
}
