// Reads the repository's own instruction files from the default branch's tip in PRowlet's clone, with git only (never
// from the pull request's head, never from a checkout). The caller has already fetched the tip into `tipRef`.
//
//   git rev-parse <tipRef>^{commit}         ─► the tip's commit; every read below names this commit, not the ref, so
//                                              the listings and the recorded tip are one commit even if the ref moves
//   git ls-tree -z <tip>                    ─► the root's entries    (AGENTS, CLAUDE, CONTRIBUTING, readme, by name)
//   git ls-tree -z <tip> -- .github/        ─► .github's entries     (CONTRIBUTING.md)
//   git cat-file blob <id>                  ─► each regular file's text, in fill order, until the budget is spent
//
// What each file becomes (used, cut, skipped by the scan, a link, a submodule, another mode, binary, not UTF-8, empty,
// too long, missing, left out, unreadable) is decided in `core/repoMemory.ts`. Only a tip that cannot be resolved
// refuses the review. A listing git cannot give (it failed, or is past git's output cap) makes the kinds it would
// have shown `unreadable`, and so does a file git cannot read; the review goes on without them. A stop request returns
// `aborted`.

import { DEFAULT_LIMITS } from '../core/pretrust.js'
import { fillRepoMemory, pickFiles } from '../core/repoMemory.js'
import type { RepoMemory, RepoMemoryKind } from '../core/repoMemory.js'
import { parseTree } from '../core/gitText.js'
import type { TreeEntry } from '../core/gitText.js'
import type { RepoAccess } from './repoAccess.js'

export type RepoMemoryRead =
  | { ok: true; memory: RepoMemory | null }
  | { ok: false; kind: 'aborted' }
  | { ok: false; kind: 'refused'; detail: string }

const ROOT_KINDS: RepoMemoryKind[] = ['agents', 'claude', 'contributing', 'readme']
const GITHUB_KINDS: RepoMemoryKind[] = ['github-contributing']

export async function readRepoMemory(
  git: RepoAccess['git'],
  dir: string,
  tipRef: string,
  limit: number | null,
  signal?: AbortSignal,
): Promise<RepoMemoryRead> {
  const options = signal ? { signal } : {}
  const aborted: RepoMemoryRead = { ok: false, kind: 'aborted' }

  const rev = await git(dir, ['rev-parse', '--verify', '--quiet', `${tipRef}^{commit}`], options)
  if (rev.aborted || signal?.aborted) return aborted
  const tip = rev.stdout.trim()
  if (rev.code !== 0 || !/^[0-9a-f]{40,64}$/.test(tip)) {
    return {
      ok: false,
      kind: 'refused',
      detail: "git could not resolve the default branch's tip for its instruction files",
    }
  }

  const unlisted: RepoMemoryKind[] = []
  const root = await git(dir, ['ls-tree', '-z', tip], options)
  if (root.aborted || signal?.aborted) return aborted
  const rootEntries: TreeEntry[] = []
  if (root.truncated || root.stdoutTruncated || root.code !== 0) unlisted.push(...ROOT_KINDS)
  else rootEntries.push(...parseTree(root.stdout))

  const github = await git(dir, ['ls-tree', '-z', tip, '--', '.github/'], options)
  if (github.aborted || signal?.aborted) return aborted
  // `ls-tree <tip> -- .github/` names each entry with its path from the root; the kind picker wants bare names.
  const githubEntries: TreeEntry[] = []
  if (github.truncated || github.stdoutTruncated || github.code !== 0)
    unlisted.push(...GITHUB_KINDS)
  else {
    for (const entry of parseTree(github.stdout)) {
      if (entry.name.startsWith('.github/')) {
        githubEntries.push({ ...entry, name: entry.name.slice('.github/'.length) })
      }
    }
  }

  const memory = await fillRepoMemory(
    tip,
    pickFiles(rootEntries, githubEntries),
    async (file) => {
      const body = await git(dir, ['cat-file', 'blob', file.entry.id], options)
      if (body.aborted || signal?.aborted) return 'aborted'
      // A file past git's output cap arrives cut (stdoutTruncated, and git is ended): that is a file too long to scan.
      if (body.code !== 0 && !body.stdoutTruncated) return 'failed'
      return { text: body.stdout, cutByGit: body.stdoutTruncated }
    },
    limit,
    DEFAULT_LIMITS.repoMemoryChars,
    unlisted,
  )
  return memory === 'aborted' ? aborted : { ok: true, memory }
}
