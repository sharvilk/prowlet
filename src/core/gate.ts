// The gate: whether one pull request, read fresh from GitHub, is to be reviewed. A pure function
// with one reason per refusal, so the queue can say why a pull request was left alone.

import { ownPullRequestsFor, resolveRepo } from './watch-scope.js'
import type { WatchConfig } from './watch-scope.js'
import type { GateVerdict, PullFacts, Viewer } from './watch-types.js'

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

/**
 * Whether GitHub still lists the viewer as a requested reviewer, directly or through one of their teams.
 * Teams that cannot be listed cannot prove a team request is gone, so by default any requested team counts as asking.
 * With `teamsMustBeListed` a team counts only when the viewer's teams are known and include it: a review that stands on
 * the request must not be carried by a team nobody can tie to the owner.
 */
export function stillRequested(
  pull: Pick<PullFacts, 'requestedUsers' | 'requestedTeamIds'>,
  viewer: Viewer,
  teamsMustBeListed = false,
): boolean {
  if (pull.requestedUsers.some((u) => same(u, viewer.login))) return true
  const teams = viewer.teamIds
  if (teams === null) return !teamsMustBeListed && pull.requestedTeamIds.length > 0
  return pull.requestedTeamIds.some((id) => teams.includes(id))
}

/**
 * The owner's own pull request passes where `own_pull_requests` is not `off`, or with `ownAsked` (the owner asked for
 * this review by hand), past the rules that are about who wrote it and who was asked; a draft and a skip label still
 * hold it.
 */
export function gate(
  pull: PullFacts,
  viewer: Viewer,
  config: WatchConfig,
  { ownAsked = false }: { ownAsked?: boolean } = {},
): GateVerdict {
  const { allowed, settings } = resolveRepo(config, pull.repo)
  if (!allowed) return { ok: false, reason: 'repo_not_allowed' }
  if (pull.state !== 'open' || pull.merged) return { ok: false, reason: 'not_open' }
  const own = same(pull.author.login, viewer.login)
  if (own && !ownAsked && ownPullRequestsFor(config, pull.repo) === 'off') {
    return { ok: false, reason: 'own_pull_request' }
  }
  if (!own && pull.author.isBot) return { ok: false, reason: 'bot_author' }
  if (!own && config.skipAuthors.some((a) => same(a, pull.author.login))) {
    return { ok: false, reason: 'author_skipped' }
  }
  if (pull.draft) return { ok: false, reason: 'draft' }
  if (pull.labels.some((l) => config.skipLabels.some((s) => same(s, l)))) {
    return { ok: false, reason: 'skip_label' }
  }

  if (own) return { ok: true, via: 'user' }

  const direct = pull.requestedUsers.some((u) => same(u, viewer.login))
  const team =
    viewer.teamIds !== null && pull.requestedTeamIds.some((id) => viewer.teamIds?.includes(id))
  if (direct) return { ok: true, via: team ? 'both' : 'user' }
  if (team) return settings.teams ? { ok: true, via: 'team' } : { ok: false, reason: 'teams_off' }
  if (viewer.teamIds === null && pull.requestedTeamIds.length > 0) {
    return { ok: false, reason: 'teams_unreadable' }
  }
  return { ok: false, reason: 'not_requested' }
}
