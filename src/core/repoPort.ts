// What the core needs of PRowlet's clone of a repository: make sure a pull request's two commits are
// in it, then read the diff and the changed files between them. The adapter is `ports/repoAccess.ts`.

/** Why a step could not finish: a stop request, a sentence to refuse with, or the pull request having moved. */
export type RepoFailure =
  | { kind: 'aborted' }
  | { kind: 'refused'; detail: string }
  | { kind: 'moved' }
  | { kind: 'diff-past-limit'; size: string; ownerLimit: boolean }
  | { kind: 'too-many-files' }

export type RepoOutcome<T> = { ok: true; value: T } | { ok: false; failure: RepoFailure }

export type PullCommits = {
  owner: string
  name: string
  number: number
  headSha: string
  baseSha: string
}

export type RepoReader = {
  /** The clone, made when it is not there, with both commits in it. Returns the clone's folder. */
  prepare(pull: PullCommits, signal?: AbortSignal): Promise<RepoOutcome<string>>
  /**
   * Gives back what a successful `prepare` of the same pull request took: its refs in the clone and its use of
   * it. Call it once, after the last read of the clone (the diff, the file list, the checkout), on every path.
   * A `prepare` that fails has already given back its own. Never rejects.
   */
  release(pull: PullCommits): Promise<void>
  /**
   * `git diff <base>...<head>` as text; `maxDiffChars` is the owner's review limit when set, else null. With
   * `fullIndex` the `index` lines carry full-length blob ids (the extra diffs a follow-up makes to compare patches, never the review's own); without it the diff is
   * exactly what git prints by default.
   */
  diff(
    dir: string,
    base: string,
    head: string,
    maxDiffChars: number | null,
    signal?: AbortSignal,
    options?: { fullIndex?: boolean },
  ): Promise<RepoOutcome<string>>
  /** The changed files, as git lists them. */
  changedFiles(
    dir: string,
    base: string,
    head: string,
    signal?: AbortSignal,
  ): Promise<RepoOutcome<string[]>>
}
