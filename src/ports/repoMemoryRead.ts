// Reads the repository's own instruction files from the default branch's tip in PRowlet's clone, with git only (never
// from the pull request's head, never from a checkout). The caller has already fetched the tip into `tipRef`.
//
//   git rev-parse <tip>^{commit}            ─► the tip's commit, kept in the record
//   git ls-tree -z <tip>                    ─► the root's entries    (AGENTS, CLAUDE, CONTRIBUTING, readme, by name)
//   git ls-tree -z <tip> -- .github/        ─► .github's entries     (CONTRIBUTING.md)
//   git cat-file blob <id>                  ─► each regular file's text, in fill order, until the budget is spent
//
// What each file becomes (used, cut, skipped by the scan, a link, a submodule, binary, not UTF-8, empty, too long,
// missing, left out) is decided in `core/repoMemory.ts`. A failed git call refuses the review, as it does for a
// failed read of `REVIEW.md`; a stop request returns `aborted`.

import { DEFAULT_LIMITS } from '../core/pretrust.js'
import { fillRepoMemory, parseTree, pickFiles } from '../core/repoMemory.js'
import type { RepoMemory } from '../core/repoMemory.js'
import type { RepoAccess } from './repoAccess.js'

export type RepoMemoryRead =
  | { ok: true; memory: RepoMemory }
  | { ok: false; kind: 'aborted' }
  | { ok: false; kind: 'refused'; detail: string }

const FAILED = "git could not read the default branch's instruction files"

export async function readRepoMemory(
  git: RepoAccess['git'],
  dir: string,
  tipRef: string,
  limit: number | null,
  signal?: AbortSignal,
): Promise<RepoMemoryRead> {
  const options = signal ? { signal } : {}
  const refused: RepoMemoryRead = { ok: false, kind: 'refused', detail: FAILED }
  const aborted: RepoMemoryRead = { ok: false, kind: 'aborted' }

  const rev = await git(dir, ['rev-parse', '--verify', '--quiet', `${tipRef}^{commit}`], options)
  if (rev.aborted || signal?.aborted) return aborted
  const tip = rev.stdout.trim()
  if (rev.code !== 0 || !/^[0-9a-f]{40,64}$/.test(tip)) return refused

  const root = await git(dir, ['ls-tree', '-z', tipRef], options)
  if (root.aborted || signal?.aborted) return aborted
  if (root.truncated || root.stdoutTruncated || root.code !== 0) return refused
  const github = await git(dir, ['ls-tree', '-z', tipRef, '--', '.github/'], options)
  if (github.aborted || signal?.aborted) return aborted
  if (github.truncated || github.stdoutTruncated || github.code !== 0) return refused

  // `ls-tree <tip> -- .github/` names each entry with its path from the root; the kind picker wants bare names.
  const inGithub = parseTree(github.stdout).flatMap((entry) =>
    entry.name.startsWith('.github/')
      ? [{ ...entry, name: entry.name.slice('.github/'.length) }]
      : [],
  )
  const picked = pickFiles(parseTree(root.stdout), inGithub)

  let stopped = false
  const memory = await fillRepoMemory(
    tip,
    picked,
    async (file) => {
      if (stopped) return 'failed'
      const body = await git(dir, ['cat-file', 'blob', file.entry.id], options)
      if (body.aborted || signal?.aborted) {
        stopped = true
        return 'failed'
      }
      // A file past git's output cap arrives cut (stdoutTruncated, and git is ended): that is a file too long to scan.
      if (body.code !== 0 && !body.stdoutTruncated) return 'failed'
      return { text: body.stdout, cutByGit: body.stdoutTruncated }
    },
    limit,
    DEFAULT_LIMITS.repoMemoryChars,
  )
  if (stopped) return aborted
  return memory === null ? refused : { ok: true, memory }
}
