// Chooses the public pull requests for the replays, with read-only `gh` calls, and writes the manifest the
// driver reads. Every call is a GET: `gh search prs ...` or `gh api PATH` with no method, field or input
// flag. `assertReadOnly` (gh-guard.mjs) refuses anything else before it reaches `gh`, and a test pins that this
// file and select.mjs contain no token that could write.
//
//   search (later-fixed group)  public merged pull requests whose title says Revert and names an earlier #N
//   search (ordinary group)     public merged pull requests in the window, per language
//   per candidate               an excluded owner is dropped before any call; repos/O/R is read first and anything
//                               not exactly `private: false` stops there (no pulls/ call, and the name is never
//                               recorded: only counts are kept); then pulls/N, pulls/N/files, /commits, /reviews, /comments
//   filters                     public repository under the size limit, merged in the window, not by an excluded
//                               author or owner, at most 400 changed lines and 10 files, only text source, test and
//                               documentation files, no CI, manifest or lock files
//   later-fixed                 the original named by a revert's title (the human-flagged defect is the revert's own words)
//   ordinary                    at least one human review comment, at most two human reviews
//
// Limits (stated in the README): the "no follow-up fix naming it after 30 days" test for the ordinary group and the
// "fixes a regression from #N" forms of the later-fixed group are not searched here; the manifest marks them
// `laterFixChecked: false` for the owner's veto read.

import { assertReadOnly } from './gh-guard.mjs'

const SOURCE =
  /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|py|go|rs|java|kt|rb|php|c|h|cc|cpp|hpp|cs|swift|scala|md|rst)$/
const NOT_ORDINARY =
  /(^|\/)(package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.toml|Cargo\.lock|go\.mod|go\.sum|pyproject\.toml|poetry\.lock|Gemfile(\.lock)?|Dockerfile|Makefile|requirements[^/]*\.txt)$|(^|\/)\.(github|circleci|buildkite)\//

export const DEFAULTS = {
  from: '2026-07-01',
  to: '2026-10-31',
  languages: ['typescript', 'python', 'go'],
  maxLines: 400,
  maxFiles: 10,
  maxRepoKb: 200_000,
  perGroup: 3,
  searchLimit: 50,
  maxCandidates: 60,
}

export function fileProblem(file) {
  if (file.status === 'removed') return `removed file ${file.filename}`
  if (typeof file.patch !== 'string') return `no text diff for ${file.filename}`
  if (NOT_ORDINARY.test(file.filename)) return `not an ordinary file: ${file.filename}`
  if (!SOURCE.test(file.filename)) return `not a source, test or docs file: ${file.filename}`
  return null
}

const isBot = (user) =>
  user === null || user === undefined || user.type === 'Bot' || /\[bot\]$/.test(user.login ?? '')

/** @param gh async (args: string[]) => stdout text; every call goes through assertReadOnly */
export function makeReader(gh) {
  const read = async (args) => {
    assertReadOnly(args)
    return JSON.parse(await gh(args))
  }
  const pages = async (path) => (await read(['api', path, '--paginate', '--slurp'])).flat()
  return { read, pages, infos: new Map() }
}

const ownerOf = (repo) => repo.split('/')[0].toLowerCase()
const SAFE_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const isSafeRepo = (repo) =>
  typeof repo === 'string' &&
  SAFE_NAME.test(repo) &&
  repo.split('/').every((part) => part.replaceAll('.', '') !== '')

/**
 * The repository's own record, read once per repository, and only for a repository that is not from an excluded
 * owner. Returns null unless GitHub says `private` is exactly false: a missing or odd field counts as private.
 */
async function publicInfo(reader, repo, options, counts) {
  if (!isSafeRepo(repo) || options.excludeOwners.includes(ownerOf(repo))) {
    counts.excludedOwner++
    return null
  }
  if (!reader.infos.has(repo)) reader.infos.set(repo, await reader.read(['api', `repos/${repo}`]))
  const info = reader.infos.get(repo)
  const notPublic =
    info === null ||
    typeof info !== 'object' ||
    info.private !== false ||
    (info.visibility !== undefined && info.visibility !== 'public')
  if (notPublic) {
    counts.notPublic++
    return null
  }
  return info
}

async function judge(reader, repo, number, options, group, counts) {
  const { read, pages } = reader
  const info = await publicInfo(reader, repo, options, counts)
  if (info === null) return { ok: false, hidden: true }
  const pull = await read(['api', `repos/${repo}/pulls/${number}`])
  const why = (reason) => ({ ok: false, repo, number, why: reason })
  if (pull.merged_at === null || pull.merged_at === undefined) return why('not merged')
  const day = pull.merged_at.slice(0, 10)
  if (day < options.from || day > options.to) return why(`merged ${day}, outside the window`)
  const login = pull.user?.login ?? ''
  if (options.excludeAuthors.includes(login.toLowerCase())) return why('excluded author')
  if (isBot(pull.user)) return why('author is a bot')
  if (pull.additions + pull.deletions > options.maxLines) return why('too many changed lines')
  if (pull.changed_files > options.maxFiles) return why('too many files')
  if (info.size > options.maxRepoKb) return why('repository too large to clone')
  const files = await pages(`repos/${repo}/pulls/${number}/files`)
  for (const file of files) {
    const problem = fileProblem(file)
    if (problem !== null) return why(problem)
  }
  const reviews = (await pages(`repos/${repo}/pulls/${number}/reviews`)).filter(
    (r) => !isBot(r.user) && r.user.login !== login,
  )
  const comments = (await pages(`repos/${repo}/pulls/${number}/comments`)).filter(
    (c) => !isBot(c.user) && c.user.login !== login,
  )
  if (group === 'ordinary' && (comments.length === 0 || reviews.length > 2)) {
    return why('needs a human review comment and at most two human reviews')
  }
  const commits = await pages(`repos/${repo}/pulls/${number}/commits`)
  return {
    ok: true,
    entry: {
      repo,
      number,
      group,
      title: pull.title,
      body: pull.body ?? '',
      commitMessages: commits.map((c) => c.commit.message),
      baseSha: pull.base.sha,
      headSha: pull.head.sha,
      mergedAt: pull.merged_at,
      additions: pull.additions,
      deletions: pull.deletions,
      changedFiles: pull.changed_files,
      language: info.language ?? null,
      files: files.map((f) => f.filename),
      humanFlags: comments
        .slice(0, 20)
        .map((c) => ({ path: c.path, body: String(c.body).slice(0, 1000) })),
      laterFixChecked: false,
    },
  }
}

const REVERT_REF = /#(\d+)/g

/**
 * @returns { entries, rejected } entries have ids P1..Pn: the later-fixed group first, then the ordinary one
 */
export async function selectPrs({ gh, options: given }) {
  const options = { ...DEFAULTS, ...given }
  if (!options.excludeOwners?.length)
    throw new Error(
      'give at least one --exclude-owner (a repository owner whose pull requests must not be used)',
    )
  options.excludeOwners = options.excludeOwners.map((s) => s.toLowerCase())
  options.excludeAuthors = (options.excludeAuthors ?? []).map((s) => s.toLowerCase())
  const reader = makeReader(gh)
  const rejected = []
  // repositories never looked at (an excluded owner) or not public: counted, never named
  const counts = { excludedOwner: 0, notPublic: 0 }
  const chosen = { 'later-fixed': [], ordinary: [] }
  const seen = new Set()
  let looked = 0

  const reverts = await reader.read([
    'search',
    'prs',
    'Revert',
    'is:public',
    '--match',
    'title',
    '--merged',
    '--merged-at',
    `${options.from}..${options.to}`,
    '--limit',
    String(options.searchLimit),
    '--json',
    'repository,number,title',
  ])
  for (const rev of reverts) {
    if (chosen['later-fixed'].length >= options.perGroup || looked >= options.maxCandidates) break
    const repo = rev.repository.nameWithOwner
    if ((await publicInfo(reader, repo, options, counts)) === null) continue
    const refs = [...rev.title.matchAll(REVERT_REF)].map((m) => Number(m[1]))
    const original = refs.at(-1)
    if (original === undefined) {
      rejected.push({ repo, number: rev.number, why: 'revert title names no earlier #N' })
      continue
    }
    const key = `${repo}#${original}`
    if (seen.has(key)) continue
    seen.add(key)
    looked++
    const r = await judge(reader, repo, original, options, 'later-fixed', counts)
    if (!r.ok) {
      if (!r.hidden) rejected.push(r)
      continue
    }
    r.entry.laterFix = { kind: 'revert', number: rev.number, title: rev.title }
    chosen['later-fixed'].push(r.entry)
  }

  for (const language of options.languages) {
    const found = await reader.read([
      'search',
      'prs',
      'is:public',
      '--merged',
      '--merged-at',
      `${options.from}..${options.to}`,
      '--language',
      language,
      '--limit',
      String(options.searchLimit),
      '--json',
      'repository,number,title',
    ])
    for (const c of found) {
      if (chosen.ordinary.length >= options.perGroup || looked >= options.maxCandidates) break
      const repo = c.repository.nameWithOwner
      const key = `${repo}#${c.number}`
      if (seen.has(key) || /^revert/i.test(c.title)) continue
      seen.add(key)
      if (!isSafeRepo(repo) || options.excludeOwners.includes(ownerOf(repo))) {
        counts.excludedOwner++
        continue
      }
      looked++
      const r = await judge(reader, repo, c.number, options, 'ordinary', counts)
      if (!r.ok) {
        if (!r.hidden) rejected.push(r)
      } else chosen.ordinary.push(r.entry)
    }
  }
  const entries = [...chosen['later-fixed'], ...chosen.ordinary].map((entry, i) => ({
    id: `P${i + 1}`,
    ...entry,
  }))
  return {
    entries,
    rejected,
    counts,
    short: {
      'later-fixed': chosen['later-fixed'].length < options.perGroup,
      ordinary: chosen.ordinary.length < options.perGroup,
    },
  }
}

/** A readable table of what was chosen and why, for the owner's veto read. */
export function manifestMarkdown(result) {
  const rows = result.entries.map(
    (e) =>
      `| ${e.id} | ${e.group} | ${e.repo}#${e.number} | ${e.additions + e.deletions} lines, ${e.changedFiles} files | ${e.humanFlags.length} human comments | ${e.laterFix === undefined ? '-' : `revert #${e.laterFix.number}`} |`,
  )
  return [
    '| id | group | pull request | size | human flags | later fix |',
    '| --- | --- | --- | --- | --- | --- |',
    ...rows,
    '',
    `Rejected candidates: ${result.rejected.length}`,
    `Skipped without a look (excluded owner): ${result.counts.excludedOwner}; skipped as not public: ${result.counts.notPublic}`,
    '',
  ].join('\n')
}
