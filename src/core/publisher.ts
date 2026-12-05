// Turns the publication policy's decision into a private draft review, through the writer port and
// nothing else. It drafts and flags only: it never submits an approval and never deletes a review.
// The publish step (publishStep.ts) calls it. Every outcome is one of a closed set with a fixed sentence; no text from the
// model or from the pull request is ever put into an outcome.

import type { Finding } from './findings.js'
import { CATEGORIES, SEVERITIES, isAboveNit, scrubText } from './findings.js'
import { USER_LOGIN } from './github-parse.js'
import { markerFor } from './marker.js'
import type { Decision } from './publication-types.js'
import type { DraftWriter, ReviewComment, WriteFailureKind } from './review-writer-types.js'
import { MAX_COMMENTS } from './review-writer-types.js'
import type { PullFacts as LivePullFacts } from './watch-types.js'

const isText = (value: unknown): value is string => typeof value === 'string' && value !== ''
const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

declare const cleanedBrand: unique symbol

/** A finding whose text went through the validator's cleaning and was checked again here. */
export type CleanedFinding = Finding & { readonly [cleanedBrand]: true }

const vouched = new WeakSet<object>()

/**
 * The finding as a `CleanedFinding`, or null when any of its text would change if the validator's
 * cleaning ran over it again (raw model text), or its severity, category or anchor is not one of the
 * known values, or its location is not a plain line number. The
 * publisher takes nothing but what this returns, and checks that again before it writes.
 */
export function asCleanedFinding(finding: Finding): CleanedFinding | null {
  const f: Record<string, unknown> = { ...finding }
  const stable = (text: string, kind: 'line' | 'prose' | 'code'): boolean => {
    const done = scrubText(text, kind)
    return done !== null && done.text === text
  }
  if (!(SEVERITIES as readonly unknown[]).includes(f.severity)) return null
  if (!(CATEGORIES as readonly unknown[]).includes(f.category)) return null
  if (f.anchor !== 'inline' && f.anchor !== 'general') return null
  if (!isText(f.id) || !isRecord(f.source) || !isRecord(f.signals)) return null
  if (!isText(f.title) || !isText(f.body) || !isText(f.path)) return null
  if (!stable(f.title, 'line') || !stable(f.body, 'prose')) return null
  for (const extra of [f.evidence, f.suggestion]) {
    if (extra !== null && (typeof extra !== 'string' || !stable(extra, 'code'))) return null
  }
  for (const n of [f.line, f.endLine]) {
    if (n !== null && !isCount(n)) return null
  }
  const copy = Object.freeze(f) as unknown as CleanedFinding
  vouched.add(copy)
  return copy
}

export type PublishFindings = {
  /** Findings above a nit that stand. */
  blocking: readonly CleanedFinding[]
  /** Findings above a nit that the verifier dropped; always shown in a draft. */
  dropped: readonly CleanedFinding[]
  nits: readonly CleanedFinding[]
}

/** The pull request as GitHub shows it now. `null` from the reader means it no longer exists. */
export type LivePull = Pick<
  LivePullFacts,
  'repo' | 'number' | 'state' | 'merged' | 'draft' | 'headSha' | 'labels' | 'author'
>

export type PullReader = (repo: string, number: number) => Promise<LivePull | null>

export type PublishInput = {
  decision: Decision
  /** The commit the review read: 40 lower-case hex digits (or 64). */
  reviewedHead: string
  job: { repo: string; number: number; head: string }
  findings: PublishFindings
  lensesRan: readonly string[]
  /** Files the review did not open (binaries, hash-only lockfiles). */
  notOpened: readonly string[]
  /** The owner's login, for the footer. */
  ownerLogin: string
  /** The signed-in account. */
  viewerLogin: string
  readPull: PullReader
  writer: DraftWriter
}

export type PublishOutcome =
  | { kind: 'drafted'; reviewId: number; inline: number; inBody: number; sentence: string }
  | { kind: 'silent'; sentence: string }
  | { kind: 'needs_you_no_write'; sentence: string }
  | { kind: 'approval_not_enabled'; sentence: string }
  | { kind: 'own_pull_request'; sentence: string }
  | { kind: 're_review_needed'; sentence: string }
  | { kind: 'closed'; sentence: string }
  | { kind: 'now_a_draft'; sentence: string }
  | { kind: 'pull_request_gone'; sentence: string }
  | { kind: 'facts_failed'; sentence: string }
  | { kind: 'pending_review_exists'; sentence: string }
  | { kind: 'review_too_long'; sentence: string }
  | { kind: 'write_failed'; failure: WriteFailureKind; retryAfterMs?: number; sentence: string }
  | { kind: 'bad_input'; sentence: string }

export const SENTENCES = {
  drafted: 'a private draft review was left for the owner to check and send',
  silent: 'nothing was written: the policy decided to stay silent',
  needs_you_no_write:
    'nothing was written: this pull request needs the owner, and no draft is allowed',
  approval_not_enabled: 'nothing was written: approving is not switched on',
  own_pull_request: "nothing was written: the pull request is the owner's own",
  re_review_needed:
    'nothing was written: the pull request moved since it was reviewed, so it needs a new review',
  closed: 'nothing was written: the pull request is closed or merged',
  now_a_draft: 'nothing was written: the pull request is a draft now',
  pull_request_gone: 'nothing was written: the pull request could not be found',
  facts_failed: 'nothing was written: the pull request could not be read again before writing',
  pending_review_exists:
    "nothing was written: a pending review already exists on this pull request and may be the owner's own, so it needs the owner",
  review_too_long:
    'nothing was written: the review is too long to post even with every finding shown by title',
  write_failed: 'the draft could not be written',
  bad_input: 'nothing was written: the publisher was given input it does not accept',
} as const

/** GitHub refuses a review text over 65,536 characters; the body stays well under it. */
const MAX_BODY_CHARS = 60_000
const MAX_LISTED_FILES = 50
const MAX_SHOWN_CHARS = 200

function outcome<K extends Exclude<PublishOutcome['kind'], 'drafted' | 'write_failed'>>(
  kind: K,
): Extract<PublishOutcome, { kind: K }> {
  return { kind, sentence: SENTENCES[kind] } as Extract<PublishOutcome, { kind: K }>
}

// Everything that renders as nothing, every control character (line breaks and tabs too) and the line
// and paragraph separators: what a one-line title's cleaning removes or turns into a space (a body keeps
// its line breaks, tabs and separators).
const INVISIBLE = /[\p{Default_Ignorable_Code_Point}\p{Cc}\u{2028}\u{2029}\u{fff9}-\u{fffb}]/gu

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g

/** A name or path from outside, safe to show in a code span on one line: no breaks, no tags, no backticks. */
function shown(text: string): string {
  const flat = text
    .replace(LONE_SURROGATE, '\uFFFD')
    .replace(INVISIBLE, ' ')
    .replace(/`/g, "'")
    .replace(/</g, '&lt;')
    .trim()
  const chars = [...flat]
  const cut =
    chars.length > MAX_SHOWN_CHARS ? `${chars.slice(0, MAX_SHOWN_CHARS).join('')}...` : flat
  return `\`${cut === '' ? '?' : cut}\``
}

/** Text that is not PRowlet's own (a cleaned finding's words) with any HTML comment opening made inert. */
function inert(text: string): string {
  return text.replace(/<!--/g, '&lt;!--')
}

function place(finding: CleanedFinding): string {
  if (finding.line === null) return shown(finding.path)
  const end =
    finding.endLine !== null && finding.endLine > finding.line ? `-${finding.endLine}` : ''
  return shown(`${finding.path}:${finding.line}${end}`)
}

function heading(finding: CleanedFinding): string {
  return `**${inert(`${finding.severity}: ${finding.title}`)}**`
}

function anchored(finding: CleanedFinding): boolean {
  return finding.anchor === 'inline' && finding.line !== null
}

function asComment(finding: CleanedFinding): ReviewComment {
  const line = finding.line ?? 1
  const end = finding.endLine
  const base: ReviewComment = {
    path: finding.path,
    line: end !== null && end > line ? end : line,
    side: 'RIGHT',
    body: `${heading(finding)}\n\n${inert(finding.body)}`,
  }
  return end !== null && end > line ? { ...base, startLine: line, startSide: 'RIGHT' } : base
}

function listItem(finding: CleanedFinding, full: boolean): string {
  const head = `- ${place(finding)} ${heading(finding)}`
  return full ? `${head}\n\n${indent(inert(finding.body))}` : head
}

function indent(text: string): string {
  return text
    .split('\n')
    .map((line) => (line === '' ? '' : `  ${line}`))
    .join('\n')
}

type Sections = {
  blocking: readonly CleanedFinding[]
  dropped: readonly CleanedFinding[]
  nits: readonly CleanedFinding[]
  inlineCount: number
}

function footerLines(input: ReadInput): string[] {
  const lenses =
    input.lensesRan.length === 0 ? 'none' : input.lensesRan.map((lens) => shown(lens)).join(', ')
  const listed = input.notOpened.slice(0, MAX_LISTED_FILES).map((file) => shown(file))
  const more = input.notOpened.length - listed.length
  const files =
    input.notOpened.length === 0
      ? 'none'
      : `${listed.join(', ')}${more > 0 ? ` and ${more} more` : ''}`
  return [
    `Drafted with PRowlet, checked and sent by @${input.ownerLogin} · reviewed at ${input.reviewedHead}`,
    `Lenses that ran: ${lenses}.`,
    `Files not opened: ${files}.`,
    'An approval given earlier stands until the next poll.',
  ]
}

const TITLES_ONLY_NOTICE = (n: number): string =>
  `${n} ${n === 1 ? 'finding is' : 'findings are'} shown by title only because the review is too long.`

/** Which findings are shown in full; every other one is listed by its title. */
function render(
  input: ReadInput,
  sections: Sections,
  marker: string,
  full: ReadonlySet<CleanedFinding>,
  titleOnly: number,
): string {
  const lines: string[] = []
  const count = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`
  const { blocking, dropped, nits } = input.findings
  lines.push(
    `PRowlet found ${count(blocking.length, 'blocking finding', 'blocking findings')}, ${count(dropped.length, 'dropped finding', 'dropped findings')} and ${count(nits.length, 'nit', 'nits')}; comments on the changed lines: ${sections.inlineCount}, and the rest are listed below.`,
  )
  if (titleOnly > 0) lines.push('', TITLES_ONLY_NOTICE(titleOnly))
  const group = (title: string, items: readonly CleanedFinding[]): void => {
    if (items.length === 0) return
    lines.push('', `**${title}**`, '')
    lines.push(items.map((item) => listItem(item, full.has(item))).join('\n\n'))
  }
  group('Blocking, listed here', sections.blocking)
  group('Dropped by the verifier, shown so none is lost', sections.dropped)
  group('Nits, listed here', sections.nits)
  lines.push('', ...footerLines(input))
  // The marker comes last, after every other line, so that it is the last non-blank line.
  const text = lines.join('\n').replace(/<!--/g, '&lt;!--')
  return `${text}\n\n${marker}`
}

/**
 * The review body that fits GitHub's limit, or null when even titles alone do not. Full text when
 * everything fits; otherwise as many full items as fit (dropped findings first, then blocking, then
 * nits), the rest by title, and a fixed line saying how many are title-only. Nothing is cut silently.
 */
function bodyFor(input: ReadInput, sections: Sections, marker: string): string | null {
  const all = [...sections.dropped, ...sections.blocking, ...sections.nits]
  const everything = render(input, sections, marker, new Set(all), 0)
  if (everything.length <= MAX_BODY_CHARS) return everything
  // The notice for every finding is the longest it can be, so a budget made with it always holds.
  let room = MAX_BODY_CHARS - render(input, sections, marker, new Set(), all.length).length
  if (room < 0) return null
  const chosen = new Set<CleanedFinding>()
  for (const item of all) {
    const extra = listItem(item, true).length - listItem(item, false).length
    if (extra <= room) {
      chosen.add(item)
      room -= extra
    }
  }
  const body = render(input, sections, marker, chosen, all.length - chosen.size)
  return body.length <= MAX_BODY_CHARS ? body : null
}

function plan(
  input: ReadInput,
  allInBody: boolean,
): { comments: ReviewComment[]; sections: Sections } {
  const wanted = [...input.findings.blocking, ...input.findings.nits]
  const inline: CleanedFinding[] = []
  const rest: CleanedFinding[] = []
  for (const finding of wanted) {
    if (!allInBody && anchored(finding) && inline.length < MAX_COMMENTS) inline.push(finding)
    else rest.push(finding)
  }
  return {
    comments: inline.map(asComment),
    sections: {
      blocking: rest.filter((f) => isAboveNit(f.severity)),
      dropped: input.findings.dropped,
      nits: rest.filter((f) => !isAboveNit(f.severity)),
      inlineCount: inline.length,
    },
  }
}

/** What `publish` keeps of its input after the one check: its own copy of every field it uses. */
type ReadInput = Omit<PublishInput, 'decision' | 'writer'> & {
  decision: { kind: Decision['kind']; draftAllowed: boolean }
  /** The writer's create call, read once at the check and bound to its writer. */
  create: DraftWriter['createPendingReview']
}

const DECISION_KINDS: readonly string[] = ['silent', 'needs-you', 'draft', 'approve']

/** A copy of a list whose entries are all strings, or null. */
function stringList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null
  const copy: unknown[] = [...value]
  return copy.every((entry) => typeof entry === 'string') ? (copy as string[]) : null
}

/** A copy of a list of findings the cleaning guard made, or null. */
function cleanedList(value: unknown): CleanedFinding[] | null {
  if (!Array.isArray(value)) return null
  const copy: unknown[] = [...value]
  return copy.every((entry) => typeof entry === 'object' && entry !== null && vouched.has(entry))
    ? (copy as CleanedFinding[])
    : null
}

/**
 * The input tested field by field against its declared type, each field read once, or null. Nothing
 * else in `publish` runs before this, and nothing after it reads `given` again.
 */
function readInput(given: PublishInput): ReadInput | null {
  try {
    const {
      decision,
      reviewedHead,
      job,
      findings,
      lensesRan,
      notOpened,
      ownerLogin,
      viewerLogin,
      readPull,
      writer,
    } = given as unknown as Record<string, unknown>
    if (!isRecord(decision) || !isRecord(job) || !isRecord(findings) || !isRecord(writer)) {
      return null
    }
    const { kind, reason, summary, draftAllowed, noFindingsDue } = decision
    if (typeof kind !== 'string' || !DECISION_KINDS.includes(kind) || !isText(reason)) return null
    if (kind === 'needs-you' && (!isText(summary) || typeof draftAllowed !== 'boolean')) return null
    if (kind === 'silent' && typeof noFindingsDue !== 'boolean') return null
    const { repo, number, head } = job
    const { blocking, dropped, nits } = findings
    if (!isText(repo) || !isCount(number) || !isText(head)) return null
    if (!isText(reviewedHead) || markerFor(reviewedHead) === null) return null
    if (!isText(ownerLogin) || !USER_LOGIN.test(ownerLogin) || !isText(viewerLogin)) return null
    const create = writer.createPendingReview
    if (typeof readPull !== 'function' || typeof create !== 'function') return null
    const lenses = stringList(lensesRan)
    const skipped = stringList(notOpened)
    const groups = {
      blocking: cleanedList(blocking),
      dropped: cleanedList(dropped),
      nits: cleanedList(nits),
    }
    if (lenses === null || skipped === null) return null
    if (groups.blocking === null || groups.dropped === null || groups.nits === null) return null
    if (
      !groups.blocking.every((f) => isAboveNit(f.severity)) ||
      !groups.dropped.every((f) => isAboveNit(f.severity)) ||
      !groups.nits.every((f) => !isAboveNit(f.severity))
    ) {
      return null
    }
    return {
      decision: { kind: kind as Decision['kind'], draftAllowed: draftAllowed === true },
      reviewedHead,
      job: { repo, number, head },
      findings: { blocking: groups.blocking, dropped: groups.dropped, nits: groups.nits },
      lensesRan: lenses,
      notOpened: skipped,
      ownerLogin,
      viewerLogin,
      readPull: readPull as PullReader,
      create: (create as DraftWriter['createPendingReview']).bind(writer),
    }
  } catch {
    return null
  }
}

/** The reader's answer tested the same way, with its own copy of what is used, or null. */
function readLive(answer: unknown): LivePull | null {
  try {
    if (!isRecord(answer)) return null
    const { repo, number, state, merged, draft, headSha, labels, author } = answer
    if (!isRecord(author)) return null
    const { login, isBot } = author
    const names = stringList(labels)
    if (!isText(repo) || !isCount(number) || (state !== 'open' && state !== 'closed')) return null
    if (typeof merged !== 'boolean' || typeof draft !== 'boolean' || !isText(headSha)) return null
    if (names === null || !isText(login) || typeof isBot !== 'boolean') return null
    return {
      repo: repo as LivePull['repo'],
      number,
      state,
      merged,
      draft,
      headSha,
      labels: names,
      author: { login, isBot },
    }
  } catch {
    return null
  }
}

/**
 * Leaves one private pending review pinned to the reviewed commit, or writes nothing and says why.
 * It never calls submit or delete on the writer.
 */
export async function publish(given: PublishInput): Promise<PublishOutcome> {
  const input = readInput(given)
  if (input === null) return outcome('bad_input')
  switch (input.decision.kind) {
    case 'silent':
      return outcome('silent')
    case 'approve':
      return outcome('approval_not_enabled')
    case 'needs-you':
      if (!input.decision.draftAllowed) return outcome('needs_you_no_write')
      break
    default:
      break
  }

  const marker = markerFor(input.reviewedHead)
  if (marker === null) return outcome('bad_input')

  let answer: unknown
  try {
    const readPull = input.readPull
    answer = await readPull(input.job.repo, input.job.number)
  } catch {
    return outcome('facts_failed')
  }
  if (answer === null) return outcome('pull_request_gone')
  const live = readLive(answer)
  if (live === null) return outcome('facts_failed')
  if (
    live.repo.toLowerCase() !== input.job.repo.toLowerCase() ||
    live.number !== input.job.number
  ) {
    return outcome('facts_failed')
  }
  if (live.state !== 'open' || live.merged) return outcome('closed')
  if (live.draft) return outcome('now_a_draft')
  if (live.headSha !== input.reviewedHead || input.job.head !== input.reviewedHead) {
    return outcome('re_review_needed')
  }
  if (live.author.login.toLowerCase() === input.viewerLogin.toLowerCase()) {
    return outcome('own_pull_request')
  }

  let attempt = plan(input, false)
  let result = await write(input, attempt, marker)
  if (!result.ok && result.kind === 'line_not_in_diff' && attempt.comments.length > 0) {
    attempt = plan(input, true)
    result = await write(input, attempt, marker)
  }
  if (result.ok) {
    const inBody =
      attempt.sections.blocking.length +
      attempt.sections.dropped.length +
      attempt.sections.nits.length
    return {
      kind: 'drafted',
      reviewId: result.reviewId,
      inline: attempt.comments.length,
      inBody,
      sentence: SENTENCES.drafted,
    }
  }
  if (result.kind === 'too_long') return outcome('review_too_long')
  if (result.kind === 'pending_review_exists') return outcome('pending_review_exists')
  return {
    kind: 'write_failed',
    failure: result.kind,
    ...(result.retryAfterMs === undefined ? {} : { retryAfterMs: result.retryAfterMs }),
    sentence: SENTENCES.write_failed,
  }
}

type Written =
  | { ok: true; reviewId: number }
  | { ok: false; kind: WriteFailureKind | 'too_long'; retryAfterMs?: number }

async function write(
  input: ReadInput,
  attempt: { comments: ReviewComment[]; sections: Sections },
  marker: string,
): Promise<Written> {
  const body = bodyFor(input, attempt.sections, marker)
  if (body === null) return { ok: false, kind: 'too_long' }
  try {
    const res = await input.create({
      repo: input.job.repo,
      number: input.job.number,
      commitId: input.reviewedHead,
      body,
      comments: attempt.comments,
    })
    if (res.ok) return { ok: true, reviewId: res.reviewId }
    return {
      ok: false,
      kind: res.kind,
      ...(res.retryAfterMs === undefined ? {} : { retryAfterMs: res.retryAfterMs }),
    }
  } catch {
    return { ok: false, kind: 'internal' }
  }
}
