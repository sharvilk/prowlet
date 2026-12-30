// When a pull request that was decided is looked at again. A decision holds while the search hit
// is unchanged, nothing the decision depended on changed, and (for a refusal that may be
// temporary) not too long has passed. A skip for a retired reason is decided again once.

import type { WatchConfig } from './watch-scope.js'
import { ownPullRequestsFor, resolveRepo } from './watch-scope.js'
import { RULE_SKIPS } from './watch-types.js'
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

/**
 * The rule that alone had left this pull request out, when nothing has happened on it since, so that only the rule can
 * have changed; null otherwise. Accepted now, it waits for the owner's say-so: a setting that is lifted, or a rule a new
 * version drops, would otherwise start a review of every old one at once. While the pull request waits to be read its
 * row carries the rule, so a read that fails does not lose it, and any news since does.
 */
export function ruleThatWent(
  known: StoredCheck | undefined,
  hitUpdatedAt: string,
): SkipReason | null {
  if (known === undefined || known.verdict === 'accepted') return null
  if (known.reason === null || !RULE_SKIPS.has(known.reason)) return null
  return known.seenUpdatedAt === hitUpdatedAt ? known.reason : null
}
