// Synthetic GitHub payloads, shaped from GitHub's public REST documentation (pull requests,
// notifications, search, teams). Every owner, repository and person here is made up. They carry
// extra fields on purpose, as the real ones do, so the parsers are shown to ignore what they do
// not need.

export const OWNER = 'riley-owner'
export const TEAM_CORE = 4101
export const TEAM_OTHER = 4202

export const sha = (n: number): string => n.toString(16).padStart(40, '0')

export type PullOptions = {
  repo?: string
  number?: number
  title?: string
  author?: string
  authorType?: 'User' | 'Bot'
  state?: 'open' | 'closed'
  merged?: boolean
  draft?: boolean
  labels?: string[]
  users?: string[]
  teams?: number[]
  head?: string
  base?: string
  baseRef?: string
  createdAt?: string
  /** The base repository's numeric id; default 5001. */
  repoId?: number
  /** GitHub's author association; default MEMBER. */
  association?: string
  /** Where the head lives: the base repository (default), a fork, or nowhere (a deleted fork). */
  headRepo?: 'same' | 'fork' | 'gone'
  body?: string | null
  /** The pull request's own count of its commits; default 1. */
  commits?: number
}

export function pullJson(o: PullOptions = {}): unknown {
  const repo = o.repo ?? 'acme/api'
  const number = o.number ?? 1
  const ownerName = repo.split('/')[0] ?? 'acme'
  const repoId = o.repoId ?? 5001
  const baseRepo = { id: repoId, full_name: repo, fork: false, owner: { login: ownerName, id: 3 } }
  const headRepo =
    o.headRepo === 'gone'
      ? null
      : o.headRepo === 'fork'
        ? {
            id: repoId + 1,
            full_name: `sam-author/${repo.split('/')[1] ?? 'api'}`,
            fork: true,
            owner: { login: 'sam-author', id: 7 },
          }
        : baseRepo
  return {
    url: `https://api.github.com/repos/${repo}/pulls/${number}`,
    id: 1000 + number,
    node_id: 'PR_kwDOexample',
    html_url: `https://github.com/${repo}/pull/${number}`,
    number,
    state: o.state ?? 'open',
    locked: false,
    title: o.title ?? 'Add the retry helper',
    user: {
      login: o.author ?? 'sam-author',
      id: 7,
      type: o.authorType ?? 'User',
      site_admin: false,
    },
    body: o.body === undefined ? 'Adds a retry helper.' : o.body,
    author_association: o.association ?? 'MEMBER',
    commits: o.commits ?? 1,
    labels: (o.labels ?? []).map((name, i) => ({ id: i, name, color: 'ededed', default: false })),
    created_at: o.createdAt ?? '2026-11-25T09:30:00Z',
    draft: o.draft ?? false,
    merged: o.merged ?? false,
    requested_reviewers: (o.users ?? [OWNER]).map((login) => ({ login, id: 1, type: 'User' })),
    requested_teams: (o.teams ?? []).map((id) => ({ id, slug: `team-${id}`, name: `Team ${id}` })),
    head: {
      label: 'acme:feature',
      ref: 'feature',
      sha: o.head ?? sha(0xa1),
      repo: headRepo,
    },
    base: {
      label: 'acme:main',
      ref: o.baseRef ?? 'main',
      sha: o.base ?? sha(0xb1),
      repo: baseRepo,
    },
    additions: 10,
    deletions: 2,
    changed_files: 1,
  }
}

export type ThreadOptions = {
  id?: string
  repo?: string
  number?: number
  reason?: string
  type?: string
  url?: string
  updatedAt?: string
}

export function threadJson(o: ThreadOptions = {}): unknown {
  const repo = o.repo ?? 'acme/api'
  const number = o.number ?? 1
  return {
    id: o.id ?? String(900 + number),
    unread: true,
    reason: o.reason ?? 'review_requested',
    updated_at: o.updatedAt ?? '2026-11-25T10:00:00Z',
    last_read_at: null,
    subject: {
      title: 'Add the retry helper',
      url: o.url ?? `https://api.github.com/repos/${repo}/pulls/${number}`,
      latest_comment_url: `https://api.github.com/repos/${repo}/issues/comments/1`,
      type: o.type ?? 'PullRequest',
    },
    repository: { id: 5, full_name: repo, private: true },
    url: `https://api.github.com/notifications/threads/${o.id ?? 900 + number}`,
  }
}

export type HitOptions = { repo?: string; number: number; updatedAt?: string; issue?: boolean }

export function searchJson(
  hits: HitOptions[],
  extra: { total?: number; incomplete?: boolean } = {},
): unknown {
  return {
    total_count: extra.total ?? hits.length,
    incomplete_results: extra.incomplete ?? false,
    items: hits.map((h) => {
      const repo = h.repo ?? 'acme/api'
      return {
        url: `https://api.github.com/repos/${repo}/issues/${h.number}`,
        repository_url: `https://api.github.com/repos/${repo}`,
        number: h.number,
        title: 'Add the retry helper',
        updated_at: h.updatedAt ?? '2026-11-25T10:00:00Z',
        state: 'open',
        ...(h.issue === true
          ? {}
          : { pull_request: { url: `https://api.github.com/repos/${repo}/pulls/${h.number}` } }),
      }
    }),
  }
}

export function teamsJson(ids: number[]): unknown {
  return ids.map((id) => ({
    id,
    slug: `team-${id}`,
    name: `Team ${id}`,
    organization: { login: 'acme' },
  }))
}

export const viewerJson = (login = OWNER): unknown => ({ login, id: 1, type: 'User' })
