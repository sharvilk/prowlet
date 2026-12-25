// What PRowlet does with a review of the owner's own pull request, as the settings stand, and which pull requests are
// theirs.

import { isOwnPullOf } from './ownQueue.js'
import { ownPullRequestsFor } from './watch-scope.js'
import type { WatchConfig } from './watch-scope.js'
import type { WatchStore } from './watch-ports.js'

/** What a review of one of the owner's own pull requests does with what it finds, as the settings stand. */
export type OwnMode = 'private' | 'post'

/** Whether a review of the owner's own pull request in a repository is posted. */
export const ownPostsOf =
  (config: WatchConfig) =>
  (repo: string): boolean =>
    ownPullRequestsFor(config, repo) === 'post'

/** Which pull requests the owner opened, as the usage and history lists mark them. */
export function ownPullsOf(
  store: Pick<WatchStore, 'listPullsBy'>,
  account: string,
): (repo: string | null, number: number | null) => boolean {
  const mine = new Set(store.listPullsBy(account))
  return (repo, number) => mine.has(`${repo}#${number}`)
}

/** For the owner's own pull request, whether a review of it is posted; undefined for anybody else's. */
export function ownModeOf(
  store: Pick<WatchStore, 'listPullJobs' | 'getState'>,
  config: WatchConfig,
  repo: string,
  number: number,
): OwnMode | undefined {
  if (!isOwnPullOf(store, repo, number)) return undefined
  return ownPostsOf(config)(repo) ? 'post' : 'private'
}
