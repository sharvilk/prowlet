// Everything a question about a pull request is answered from, gathered by PRowlet and never fetched by
// the model. Nothing here asks a question or starts `claude`; `askPrompt.ts` turns the result into text.
//
//   store ────────────► latest review record, outcomes, dismissals, last read of the state, holds, notices
//   clone (repoAccess) ► the diff and the changed paths at the reviewed commits
//   GitHub (guarded) ──► the pull request now, comments, line comments, other reviews, checks
//                          │
//                          ▼
//   cut by ask_diff_chars / ask_conversation_entries / ask_comment_chars, one sentence per cut ──► AskContext
//
// Every GitHub read goes through the request reserve's guard, never the raw client, and none is sent once the
// stop signal has aborted. A read that fails (or is refused by the reserve) is soft: that part is left out and
// a sentence says so. The clone failing is soft the same way. There are two refusals: a pull request with no
// review record (`no_review_record`) and a stop request (`aborted`).

import { holdingFindingsOf, labelsOf } from './findingDismissals.js'
import { requestNowOf } from './requestNow.js'
import { isOwnPull } from './publication-policy.js'
import type { RequestNow } from './requestNow.js'
import type { FindingLabel } from './findingDismissals.js'
import type { HoldSettings } from './earlierFindings.js'
import { getPullWithText } from './github-api.js'
import { readCheckRuns, readConversationComments, readLineComments } from './askReads.js'
import type { CheckSummary } from './askReads.js'
import { scanAskInputs } from './askPrompt.js'
import type { AskScan } from './askPrompt.js'
import { readReviewList } from './publishFacts.js'
import type { Limits } from './limits.js'
import type { Reserve } from './reserve.js'
import type { PullCommits, RepoReader } from './repoPort.js'
import { USER_LOGIN, splitRepoKey } from './github-parse.js'
import type {
  GithubHttp,
  StoredApprovalHold,
  StoredDismissal,
  StoredOutcome,
  StoredReviewRecord,
  WatchStore,
} from './watch-ports.js'
import type { PullState } from './watch-ports.js'
import type { RepoKey, RequestedVia } from './watch-types.js'

/** The store reads the context needs. */
export type AskStore = Pick<
  WatchStore,
  | 'getLatestReviewRecord'
  | 'listOutcomes'
  | 'listDismissals'
  | 'pullSince'
  | 'listOpenApprovalHolds'
  | 'newestChangeRequest'
  | 'listPullNotifications'
  | 'listPullJobs'
  | 'getState'
>

export type AskContextDeps = {
  store: AskStore
  /** The read-only GitHub port; every read is made through `reserve.guard` of it. */
  http: GithubHttp
  reserve: Pick<Reserve, 'guard'>
  repos: RepoReader
  limits: Pick<Limits, 'askDiffChars' | 'askConversationEntries' | 'askCommentChars'>
  /** The repository's settings that decide which findings the findings view lists, so the context numbers them as it does. */
  holdSettings: HoldSettings
}

/** The sentences PRowlet itself notes about a pull request, newest first; a notice's text is PRowlet's own, cleaned. */
export type AskNotice = { kind: string; summary: string | null; at: number }

export type ConversationEntry = {
  /** `c-1`, `c-2`, ... for comments and line comments; `r-1`, `r-2`, ... for reviews. */
  id: string
  kind: 'comment' | 'line_comment' | 'review'
  login: string | null
  /** Milliseconds since 1970; null when GitHub gave none. */
  at: number | null
  url: string
  path: string | null
  line: number | null
  /** A review's state (`APPROVED`, `COMMENTED`, ...); null for a comment. */
  state: string | null
  /** The text, cut by `ask_comment_chars` when that is set. */
  text: string
}

/** The pull request as GitHub says it is now. */
export type LivePull = {
  title: string
  body: string
  state: 'open' | 'closed'
  merged: boolean
  draft: boolean
  author: string
  headSha: string
  requestedUsers: readonly string[]
  requestedTeams: number
}

/** The check runs on the pull request's current head, which is not the reviewed commit when the head has moved. */
export type LiveChecks = CheckSummary

/** What PRowlet's own record says about how the review of the reviewed head came to be asked for. */
export type RequestRecord = {
  via: RequestedVia
  /** The owner was on GitHub's requested list when the job was queued, or asked for the review. */
  ownerRequested: boolean
  /** An earlier review took the owner off GitHub's list (a Comment or an approval), so the list no longer shows the request. */
  requestSpent: boolean
  /** The owner opened the pull request: nobody had to ask for the review. */
  own: boolean
}

export type AskContext = {
  repo: RepoKey
  number: number
  /** The commits the record was made at: the diff and the files are those. */
  headSha: string
  baseSha: string
  record: StoredReviewRecord
  outcomes: StoredOutcome[]
  dismissals: StoredDismissal[]
  /** What each finding of the record is called, by the id the record stored: the number `prowlet findings` shows, or `U1`... for one it does not list. */
  labels: ReadonlyMap<string, FindingLabel>
  /** What PRowlet last read of the pull request's state, and when; null when it never has. */
  lastRead: { head: string; state: PullState | null; at: number } | null
  /** null when the pull request could not be read now. */
  live: LivePull | null
  /** The live head differs from the reviewed one; null when the pull request could not be read. */
  headMoved: boolean | null
  /** null when the pull request or its check runs could not be read. */
  liveChecks: LiveChecks | null
  /** From the job that made the record; null when that job is no longer among the pull request's newest 50. */
  request: RequestRecord | null
  holds: StoredApprovalHold[]
  /** Where PRowlet's own request for changes on the pull request stands, from the request ledger (newest row); null when PRowlet never wrote one there. */
  changeRequest: RequestNow | null
  notices: AskNotice[]
  /** The clone's folder at the reviewed commits, for the checkout; null when it could not be made. */
  repoDir: string | null
  /** null when it could not be read or is past the read bound. */
  diff: string | null
  /**
   * What the model may read. `changed_files` carries the paths as git lists them (never cut): the checkout is
   * made with exactly these. `none` means no checkout at all, because the clone or the list could not be read;
   * a caller must not turn it into a checkout of the whole tree.
   */
  checkout: { kind: 'changed_files'; only: string[] } | { kind: 'none' }
  /** null when no conversation read worked. */
  conversation: ConversationEntry[] | null
  /** One sentence for everything cut, left out or unreadable, in the order they happen. */
  notes: string[]
  /** Something the model was not given in full: a read failed or a cut was made (not a head that moved or a closed pull request). */
  incomplete: boolean
  /** The pre-trust scan over the uncut texts. */
  scan: AskScan
}

export type AskContextResult =
  | {
      ok: true
      context: AskContext
      /** Gives the clone back (its refs and its use); call it once, after the checkout is done with `repoDir`. */
      release: () => Promise<void>
    }
  | { ok: false; kind: 'no_review_record' | 'aborted' }

const MAX_NOTICES = 5
/** Notices asked of the store before keeping those of the reviewed head: reminders for other heads must not push them out. */
const NOTICES_ASKED = 200
const JOBS_ASKED = 50
const KNOWN_REVIEW_STATES = ['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED', 'DISMISSED']
const number = (n: number): string => n.toLocaleString('en-US')

/** `text` cut to at most `max` characters, never between the two halves of one character. */
export function cutAt(text: string, max: number): string {
  if (text.length <= max) return text
  const end = max > 0 && /[\uD800-\uDBFF]/.test(text.charAt(max - 1)) ? max - 1 : max
  return text.slice(0, end)
}

/** The diff cut to `max` characters, back to the end of its last whole line when there is one. */
function cutDiff(diff: string, max: number): string {
  const cut = cutAt(diff, max)
  const lineEnd = cut.lastIndexOf('\n')
  return lineEnd > 0 && cut.length < diff.length ? cut.slice(0, lineEnd + 1) : cut
}

type Raw = Omit<ConversationEntry, 'id' | 'text'> & { text: string }

const byTime = (a: Raw, b: Raw): number => (a.at ?? 0) - (b.at ?? 0)

/**
 * Builds the context for one pull request. The reads run one after another, so the reserve's guard
 * sees each of them. `signal` ends the clone's git calls and is checked before every GitHub request, so a stop
 * request at any point, including one that landed during a git call or a GitHub read, makes no further request and
 * returns `{ ok: false, kind: 'aborted' }`.
 */
export async function buildAskContext(
  deps: AskContextDeps,
  repo: RepoKey,
  prNumber: number,
  signal?: AbortSignal,
): Promise<AskContextResult> {
  // The clone is taken by `prepare` inside the read below. A read that ends without a context (a stop request,
  // a throw) gives it back here; a context carries its own release for the caller.
  const taken: { pull: PullCommits | null } = { pull: null }
  const tracked: AskContextDeps = {
    ...deps,
    repos: {
      ...deps.repos,
      async prepare(pull, stop) {
        const prepared = await deps.repos.prepare(pull, stop)
        if (prepared.ok) taken.pull = pull
        return prepared
      },
    },
  }
  let read: ReadContext
  try {
    read = await readAskContext(tracked, repo, prNumber, signal)
  } catch (error) {
    if (taken.pull !== null) await deps.repos.release(taken.pull).catch(() => undefined)
    throw error
  }
  const pull = taken.pull
  if (!read.ok) {
    if (pull !== null) await deps.repos.release(pull).catch(() => undefined)
    return read
  }
  return {
    ...read,
    release: pull === null ? async () => undefined : () => deps.repos.release(pull),
  }
}

type ReadContext =
  { ok: true; context: AskContext } | { ok: false; kind: 'no_review_record' | 'aborted' }

async function readAskContext(
  deps: AskContextDeps,
  repo: RepoKey,
  prNumber: number,
  signal?: AbortSignal,
): Promise<ReadContext> {
  const record = deps.store.getLatestReviewRecord(repo, prNumber)
  if (record === null) return { ok: false, kind: 'no_review_record' }
  const notes: string[] = []
  // Every GitHub read is made through the reserve's guard, and a stop request ends them: none is sent once
  // the signal has aborted, and one in flight is abandoned.
  const guarded = deps.reserve.guard(deps.http)
  const http: GithubHttp = {
    async get(path, options) {
      if (signal?.aborted) throw new Error('stopped')
      return guarded.get(path, signal === undefined ? options : { ...options, signal })
    },
  }
  const { owner, name } = splitRepoKey(repo)

  const outcomes = deps.store.listOutcomes(repo, prNumber)
  const dismissals = deps.store.listDismissals(repo, prNumber)
  const since = deps.store.pullSince(repo, prNumber)
  const holds = deps.store.listOpenApprovalHolds(repo, prNumber)
  const changeRequest = requestNowOf(deps.store.newestChangeRequest(repo, prNumber))
  const job = deps.store.listPullJobs(repo, prNumber, JOBS_ASKED).find((j) => j.id === record.jobId)
  const request: RequestRecord | null =
    job === undefined
      ? null
      : {
          via: job.via,
          ownerRequested: job.ownerRequested,
          requestSpent: job.requestSpent,
          own: isOwnPull(job.author, deps.store.getState().login),
        }
  const notices = deps.store
    .listPullNotifications(repo, prNumber, NOTICES_ASKED)
    .filter((n) => n.headSha === record.headSha)
    .slice(0, MAX_NOTICES)
    .map((n) => ({ kind: n.kind, summary: n.summary, at: n.createdAt }))

  // The files and the diff at the reviewed commits.
  let repoDir: string | null = null
  let diffFull: string | null = null
  let changedPaths: string[] | null = null
  const prepared = await deps.repos.prepare(
    { owner, name, number: prNumber, headSha: record.headSha, baseSha: record.baseSha },
    signal,
  )
  if (prepared.ok) {
    repoDir = prepared.value
    const diff = await deps.repos.diff(repoDir, record.baseSha, record.headSha, null, signal)
    if (diff.ok) diffFull = diff.value
    else if (diff.failure.kind === 'aborted') return { ok: false, kind: 'aborted' }
    else if (diff.failure.kind === 'diff-past-limit') {
      notes.push(
        `The diff is larger than PRowlet reads (${diff.failure.size}), so it is not included.`,
      )
    } else notes.push('The diff could not be read, so it is not included.')
    const paths = await deps.repos.changedFiles(repoDir, record.baseSha, record.headSha, signal)
    if (paths.ok) changedPaths = paths.value
    else if (paths.failure.kind === 'aborted') return { ok: false, kind: 'aborted' }
    else if (paths.failure.kind === 'too-many-files') {
      notes.push(
        'The pull request changes more files than PRowlet lists, so no file list is included.',
      )
    } else notes.push('The list of changed files could not be read, so it is not included.')
  } else if (prepared.failure.kind === 'aborted') {
    return { ok: false, kind: 'aborted' }
  } else {
    notes.push('The files at the reviewed commit are not available.')
  }
  if (signal?.aborted) return { ok: false, kind: 'aborted' }

  // The pull request now, through the guard.
  let live: LivePull | null = null
  const unreadable: string[] = []
  try {
    const got = await getPullWithText(http, repo, prNumber)
    if (got === null) unreadable.push('the pull request')
    else {
      live = {
        title: got.rawTitle,
        body: got.rawBody,
        state: got.pull.state,
        merged: got.pull.merged,
        draft: got.pull.draft,
        author: got.pull.author.login,
        headSha: got.pull.headSha,
        requestedUsers: got.pull.requestedUsers,
        requestedTeams: got.pull.requestedTeamIds.length,
      }
    }
  } catch {
    unreadable.push('the pull request')
  }
  let liveChecks: LiveChecks | null = null
  // The check runs are those of the head as it is now; with no pull request read there is no head to ask for.
  if (live === null) unreadable.push('the checks')
  else {
    try {
      liveChecks = await readCheckRuns(http, repo, live.headSha)
    } catch {
      unreadable.push('the checks')
    }
  }
  if (signal?.aborted) return { ok: false, kind: 'aborted' }

  // The conversation: comments, line comments and the other reviews.
  const raws: Raw[] = []
  let conversationRead = false
  let partial = false
  try {
    const comments = await readConversationComments(http, repo, prNumber)
    conversationRead = true
    partial ||= !comments.complete
    for (const c of comments.entries) {
      raws.push({
        kind: 'comment',
        login: c.login,
        at: c.at,
        url: c.url,
        path: null,
        line: null,
        state: null,
        text: c.body,
      })
    }
  } catch {
    unreadable.push('the comments')
  }
  try {
    const lines = await readLineComments(http, repo, prNumber)
    conversationRead = true
    partial ||= !lines.complete
    for (const c of lines.entries) {
      raws.push({
        kind: 'line_comment',
        login: c.login,
        at: c.at,
        url: c.url,
        path: c.path,
        line: c.line,
        state: null,
        text: c.body,
      })
    }
  } catch {
    unreadable.push('the line comments')
  }
  try {
    const reviews = await readReviewList(http, repo, prNumber)
    if (reviews === null) throw new Error('unreadable')
    conversationRead = true
    partial ||= !reviews.complete
    for (const r of reviews.entries) {
      // A pending review is the owner's own draft, which the record already holds.
      if (r.state === 'PENDING' || r.id === null) continue
      raws.push({
        kind: 'review',
        login: r.login !== null && USER_LOGIN.test(r.login) ? r.login : null,
        at: r.submittedAt,
        url: `https://github.com/${repo}/pull/${prNumber}#pullrequestreview-${r.id}`,
        path: null,
        line: null,
        state: KNOWN_REVIEW_STATES.includes(r.state) ? r.state : 'UNKNOWN',
        text: r.body ?? '',
      })
    }
  } catch {
    unreadable.push('the reviews')
  }
  if (signal?.aborted) return { ok: false, kind: 'aborted' }
  if (unreadable.length > 0) {
    const last = unreadable.pop()
    const list = unreadable.length === 0 ? last : `${unreadable.join(', ')} and ${last}`
    notes.push(
      `GitHub could not be read for ${list}, so ${unreadable.length === 0 ? 'that is' : 'those are'} not in this context.`,
    )
  }
  if (partial) {
    notes.push(
      'The conversation was read only in part: GitHub lists more than the five pages of 100 PRowlet reads, so the newest entries may be missing.',
    )
  }

  // The pre-trust scan reads the texts whole, before any cut.
  const scan = scanAskInputs({
    title: live?.title ?? '',
    body: live?.body ?? '',
    diff: diffFull ?? '',
    texts: raws.map((r) => r.text),
  })

  // The cuts, each with its sentence.
  let diff = diffFull
  const diffMax = deps.limits.askDiffChars
  if (diff !== null && diffMax !== null && diff.length > diffMax) {
    const total = diff.length
    diff = cutDiff(diff, diffMax)
    notes.push(
      `The diff is ${number(total)} characters long; only the first ${number(diff.length)} are included, so ${number(total - diff.length)} characters at the end are left out (your ask_diff_chars is ${number(diffMax)}).`,
    )
  }

  let conversation: ConversationEntry[] | null = null
  if (conversationRead) {
    let shown = [...raws].sort(byTime)
    const entriesMax = deps.limits.askConversationEntries
    if (entriesMax !== null && shown.length > entriesMax) {
      const total = shown.length
      shown = shown.slice(total - entriesMax)
      notes.push(
        `The conversation has ${number(total)} entries; only the newest ${number(entriesMax)} are included, so ${number(total - entriesMax)} older ones are left out (your ask_conversation_entries is ${number(entriesMax)}).`,
      )
    }
    const charsMax = deps.limits.askCommentChars
    let cutCount = 0
    let cutChars = 0
    let comments = 0
    let reviews = 0
    conversation = shown.map((raw) => {
      let text = raw.text
      if (charsMax !== null && text.length > charsMax) {
        const kept = cutAt(text, charsMax)
        cutCount += 1
        cutChars += text.length - kept.length
        text = `${kept}\n[cut here: ${number(text.length - kept.length)} more characters were left out]`
      }
      const id = raw.kind === 'review' ? `r-${++reviews}` : `c-${++comments}`
      return { ...raw, id, text }
    })
    if (charsMax !== null && cutCount > 0) {
      notes.push(
        `${number(cutCount)} ${cutCount === 1 ? 'entry was' : 'entries were'} cut to ${number(charsMax)} characters; ${number(cutChars)} characters in all are left out (your ask_comment_chars is ${number(charsMax)}).`,
      )
    }
  }

  const incomplete = notes.length > 0
  const headMoved = live === null ? null : live.headSha !== record.headSha
  if (headMoved === true) {
    notes.push(
      "The pull request has new commits since PRowlet's review; this is about the reviewed commit.",
    )
  }
  if (live !== null && (live.state === 'closed' || live.merged)) {
    notes.push(live.merged ? 'This pull request is merged.' : 'This pull request is closed.')
  }

  return {
    ok: true,
    context: {
      repo,
      number: prNumber,
      headSha: record.headSha,
      baseSha: record.baseSha,
      record,
      outcomes,
      dismissals,
      labels: labelsOf(record.findings, holdingFindingsOf(record, deps.holdSettings, dismissals)),
      lastRead:
        since.seen === null
          ? null
          : {
              head: since.seen.head,
              state: since.seen.state,
              at: since.seen.stateAt ?? since.seen.lastReadAt,
            },
      live,
      headMoved,
      liveChecks,
      request,
      holds,
      changeRequest,
      notices,
      repoDir,
      diff,
      checkout:
        changedPaths === null ? { kind: 'none' } : { kind: 'changed_files', only: changedPaths },
      conversation,
      notes,
      incomplete,
      scan,
    },
  }
}
