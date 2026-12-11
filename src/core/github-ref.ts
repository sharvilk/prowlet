// Reads the pull request and repository references people type or paste, so every command takes the same forms.
//
//   pull request   acme/api#12    https://github.com/acme/api/pull/12/files#discussion_r1    github.com/acme/api/pull/12
//                  acme/api/pull/12    https://api.github.com/repos/acme/api/pulls/12    <...> and "..." around any of them
//   repository     acme/api    https://github.com/acme/api.git    https://github.com/acme/api/tree/main
//                  github.com/acme/api    git@github.com:acme/api.git    ssh://git@github.com/acme/api.git
//
// Owner and repository names follow `repoKey`; the key comes back lower case. Nothing here reads a file or the
// network, and no failure carries any of the text it was given.

import { repoKey } from './github-parse.js'
import type { PullRef } from './github-parse.js'

export type PullRefResult =
  { ok: true; ref: PullRef } | { ok: false; why: 'issue' | 'host' | 'other' }

export type RepoRefResult =
  { ok: true; repo: string } | { ok: false; why: 'pull' | 'host' | 'other' }

/** What a user sees when the text is a link to an issue. */
export const ISSUE_LINK_REFUSED = 'that is a link to an issue, not a pull request'
/** What a user sees when the text is on a host other than github.com. */
export const HOST_REFUSED = 'PRowlet reviews pull requests on github.com only'
/** What a user sees when a repository was asked for and a pull request link was given. */
export const PULL_LINK_FOR_REPO_REFUSED =
  'that is a pull request link; give the repository instead, as owner/repo'

/** The accepted pull request forms, in one line, for a usage error. */
export const PULL_FORMS = '<owner/repo#N | a github.com pull request link>'

const SHORT_PULL = /^([^/#\s]+)\/([^/#\s]+)#([1-9][0-9]{0,8})$/
const NUMBER = /^[1-9][0-9]{0,8}$/
const SCHEME = /^https?:\/\//i
const WEB_HOSTS = new Set(['github.com', 'www.github.com'])
const API_HOST = 'api.github.com'
// Pages under a repository that still name just that repository.
const REPO_PAGES = new Set(['tree', 'blob', 'pulls', 'issues'])

/** Removes whitespace, one pair of angle brackets and one pair of matching quotes around a pasted reference. */
function unwrap(text: string): string {
  let t = text.trim()
  if (t.startsWith('<') && t.endsWith('>')) t = t.slice(1, -1).trim()
  const first = t[0]
  if (t.length >= 2 && (first === '"' || first === "'") && t.endsWith(first))
    t = t.slice(1, -1).trim()
  return t
}

const hasForbidden = (t: string): boolean =>
  [...t].some(
    (c) =>
      c.charCodeAt(0) <= 32 ||
      c.charCodeAt(0) === 127 ||
      c === '<' ||
      c === '>' ||
      c === '"' ||
      c === "'",
  )

type Located =
  | { kind: 'github'; segments: string[] }
  | { kind: 'api'; segments: string[] }
  | { kind: 'other-host' }

/** Splits a link or a host-less path into its host kind and path segments, without query or fragment. */
function locate(text: string): Located | null {
  let rest = text
  const scheme = SCHEME.exec(rest)
  if (scheme !== null) rest = rest.slice(scheme[0].length)
  // An owner never holds a dot, a colon or an at sign, so such a first part is a host (or a user and host).
  const isHost = scheme !== null || /[.:@]/.test(rest.split(/[/?#]/, 1)[0] as string)
  // A query and a fragment belong to a link; on a bare path they stay, and fail the name rules.
  if (isHost) {
    const cut = rest.search(/[?#]/)
    if (cut >= 0) rest = rest.slice(0, cut)
  }
  const slash = rest.indexOf('/')
  const head = slash < 0 ? rest : rest.slice(0, slash)
  let path = rest
  if (isHost) {
    const host = head.toLowerCase()
    if (host === API_HOST) {
      path = slash < 0 ? '' : rest.slice(slash + 1)
      return { kind: 'api', segments: split(path) }
    }
    if (!WEB_HOSTS.has(host)) return { kind: 'other-host' }
    path = slash < 0 ? '' : rest.slice(slash + 1)
  }
  return { kind: 'github', segments: split(path) }
}

function split(path: string): string[] {
  const segments = path.split('/')
  if (segments[segments.length - 1] === '') segments.pop()
  return segments
}

/** A pull request reference in any accepted form, or why it was refused. */
export function parsePullReference(text: string): PullRefResult {
  const t = unwrap(text)
  if (t === '' || hasForbidden(t)) return { ok: false, why: 'other' }
  const short = SHORT_PULL.exec(t)
  if (short !== null) {
    const repo = repoKey(short[1] as string, short[2] as string)
    return repo === null
      ? { ok: false, why: 'other' }
      : { ok: true, ref: { repo, number: Number(short[3]) } }
  }
  const at = locate(t)
  if (at === null) return { ok: false, why: 'other' }
  if (at.kind === 'other-host') return { ok: false, why: 'host' }
  const s = at.segments
  const offset = at.kind === 'api' ? 1 : 0
  if (at.kind === 'api' && s[0] !== 'repos') return { ok: false, why: 'other' }
  const repo =
    s[offset] === undefined || s[offset + 1] === undefined
      ? null
      : repoKey(s[offset] as string, s[offset + 1] as string)
  const word = s[offset + 2]
  const number = s[offset + 3]
  if (repo === null || number === undefined || !NUMBER.test(number))
    return { ok: false, why: 'other' }
  if (word === 'issues' && (at.kind === 'api' ? s.length === 5 : true))
    return { ok: false, why: 'issue' }
  const pullWord = at.kind === 'api' ? 'pulls' : 'pull'
  if (word !== pullWord) return { ok: false, why: 'other' }
  if (at.kind === 'api' && s.length !== 5) return { ok: false, why: 'other' }
  if (s.slice(offset + 4).includes('')) return { ok: false, why: 'other' }
  return { ok: true, ref: { repo, number: Number(number) } }
}

/** A repository in any accepted form, or why it was refused. */
export function parseRepoReference(text: string): RepoRefResult {
  const t = unwrap(text)
  if (t === '' || hasForbidden(t)) return { ok: false, why: 'other' }
  const scp = /^git@github\.com:([^/]+)\/([^/]+)$/i.exec(t)
  if (scp !== null) return fromParts(scp[1] as string, scp[2] as string)
  if (SHORT_PULL.test(t)) return { ok: false, why: 'pull' }
  const ssh = /^ssh:\/\/(?:git@)?github\.com\/([^/]+)\/([^/]+?)\/?$/i.exec(t)
  if (ssh !== null) return fromParts(ssh[1] as string, ssh[2] as string)
  if (/^ssh:\/\//i.test(t)) return { ok: false, why: 'host' }
  const at = locate(t)
  if (at === null) return { ok: false, why: 'other' }
  if (at.kind === 'other-host') return { ok: false, why: 'host' }
  if (at.kind === 'api') return { ok: false, why: 'other' }
  const [owner, name, page, ...more] = at.segments
  if (owner === undefined || name === undefined) return { ok: false, why: 'other' }
  if (page === undefined) return fromParts(owner, name)
  if (page === 'pull' && more[0] !== undefined && NUMBER.test(more[0]))
    return { ok: false, why: 'pull' }
  if (!REPO_PAGES.has(page)) return { ok: false, why: 'other' }
  return fromParts(owner, name)
}

function fromParts(owner: string, name: string): RepoRefResult {
  const bare = name.toLowerCase().endsWith('.git') ? name.slice(0, -4) : name
  const repo = repoKey(owner, bare)
  return repo === null ? { ok: false, why: 'other' } : { ok: true, repo }
}
