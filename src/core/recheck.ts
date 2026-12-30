// When a pull request that was decided is looked at again. A decision holds while the search hit
// is unchanged, nothing the decision depended on changed, and (for a refusal that may be
// temporary) not too long has passed. A skip for a retired reason is decided again once.

import type { WatchConfig } from './watch-scope.js'
import { ownPullRequestsFor, resolveRepo } from './watch-scope.js'
import type { RepoKey, SkipReason, StoredCheck, Viewer } from './watch-types.js'

/** Refusals that may clear by themselves, tried again this long after they were recorded. */
export const RETRY_SKIPPED_AFTER_MS = 6 * 60 * 60_000
const TEMPORARY: ReadonlySet<SkipReason> = new Set(['unreadable', 'forbidden'])

/** Everything about the configuration and the owner that a decision on this repository depended on. */
export function decisionFingerprint(config: WatchConfig, viewer: Viewer, repo: RepoKey): string {
  const { allowed, settings } = resolveRepo(config, repo)
  return JSON.stringify([
    allowed,
    settings.teams,
    [...config.skipLabels].sort(),
    [...config.skipAuthors].sort(),
    viewer.login.toLowerCase(),
    viewer.teamIds === null ? null : [...viewer.teamIds].sort((a, b) => a - b),
    // only where it is on, so that a configuration without the key keeps the decisions it has
    ...(ownPullRequestsFor(config, repo) === 'off' ? [] : ['own']),
  ])
}

export function needsCheck(
  known: StoredCheck | undefined,
  hitUpdatedAt: string,
  fingerprint: string,
  now: number,
): boolean {
  if (known === undefined || known.verdict === 'pending') return true
  if (known.seenUpdatedAt !== hitUpdatedAt) return true
  if (known.fingerprint !== fingerprint) return true
  // bots' pull requests are reviewed now: a skip stored for one is decided again, and then holds like any other
  if (known.reason === 'bot_author') return true
  return (
    known.reason !== null &&
    TEMPORARY.has(known.reason) &&
    now - known.checkedAt >= RETRY_SKIPPED_AFTER_MS
  )
}
