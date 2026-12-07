// Turns the publication policy's decision into a review on GitHub, through the writer port and nothing
// else: a private pending draft, or (for a `comment` decision) the same pending review submitted as a
// Comment. It never submits an approval or a request for changes and never deletes a review.
//
//   decision ─► checks on the live pull request ─► createPendingReview ─► draft:   stop (the owner sends it)
//                                                                       └ comment: re-check, then submit COMMENT
//
// The publish step (publishStep.ts) calls it. Every outcome is one of a closed set with a fixed sentence; no text from the
// model or from the pull request is ever put into an outcome.

import type { Finding } from './findings.js'
import { CATEGORIES, SEVERITIES, isAboveNit, scrubText } from './findings.js'
import { USER_LOGIN } from './github-parse.js'
import { markerFor } from './marker.js'
import type { Decision } from './publication-types.js'
import type { CommentWriter, ReviewComment, WriteFailureKind } from './review-writer-types.js'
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
  /** Findings above a nit that the cross-examination disputed and the verifier could not disprove; always shown, worded as questions. */
  dropped: readonly CleanedFinding[]
  nits: readonly CleanedFinding[]
}

/** Fixed sentences about the pull request's state: all of them, and the ones that stop an approval. */
export type StateNotes = {
  lines: readonly string[]
  blocking: readonly string[]
}

/** Why a Comment that was decided was not submitted; the review stays a private draft. */
export type NotPostedWhy = 'head_moved' | 'paused' | 'setting_changed' | 'unreadable'

/** The answer of the check made right before a Comment is submitted. */
export type StillWanted = { ok: true } | { ok: false; why: Exclude<NotPostedWhy, 'head_moved'> }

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
  /** Required files the review did not open in full (hash-only lockfiles, files no Read covered). */
  notOpened: readonly string[]
  /** Deleted files and exempt binary files, which are never opened; the footer says which they are. */
  deleted?: readonly string[]
  binary?: readonly string[]
  /** The owner's login, for the footer. */
  ownerLogin: string
  /** The signed-in account. */
  viewerLogin: string
  /** The pull request's state lines, read at publish time; empty when nothing needs saying. */
  stateNotes?: StateNotes
  /**
   * Set when the owner was asked only through a team: the team's slug as cleaned, or null when it could
   * not be read. The body says so in one fixed line.
   */
  team?: { slug: string | null }
  /** Whether a Comment may still be submitted (not paused, the repository still posts); asked right before the submit. */
  stillWanted?: () => Promise<StillWanted>
  readPull: PullReader
  writer: CommentWriter
}

export type PublishOutcome =
  | { kind: 'drafted'; reviewId: number; inline: number; inBody: number; sentence: string }
  | { kind: 'posted'; reviewId: number; inline: number; inBody: number; sentence: string }
  | { kind: 'kept_as_draft'; reviewId: number; why: NotPostedWhy; sentence: string }
  | { kind: 'submit_failed'; reviewId: number; failure: WriteFailureKind; sentence: string }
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
  posted: 'a Comment review was posted for the owner',
  kept_as_draft: {
    head_moved:
      'the Comment was not posted: the pull request moved before it could be sent, so the review stays a private draft',
    paused:
      'the Comment was not posted: PRowlet was paused before it could be sent, so the review stays a private draft',
    setting_changed:
      'the Comment was not posted: the repository no longer posts, so the review stays a private draft',
    unreadable:
      'the Comment was not posted: the check right before sending could not be made, so the review stays a private draft',
  },
  submit_failed: 'the Comment could not be submitted, so the review stays a private draft',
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

type Fixed = 'drafted' | 'posted' | 'kept_as_draft' | 'submit_failed' | 'write_failed'

function outcome<K extends Exclude<PublishOutcome['kind'], Fixed>>(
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

function heading(finding: CleanedFinding, question = false): string {
  const label = question ? `Question (${finding.severity})` : finding.severity
  return `**${inert(`${label}: ${finding.title}`)}**`
}

/** The fixed sentence that opens a disputed finding's text, so it reads as a question. */
const QUESTION_LEAD =
  'A cross-check disputed this and PRowlet could not rule it out. Could you confirm whether it is a problem?'

const questionBody = (finding: CleanedFinding): string =>
  `${QUESTION_LEAD}\n\n${inert(finding.body)}`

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

function listItem(finding: CleanedFinding, full: boolean, question = false): string {
  const head = `- ${place(finding)} ${heading(finding, question)}`
  const body = question ? questionBody(finding) : inert(finding.body)
  return full ? `${head}\n\n${indent(body)}` : head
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

/** Said when approval is not the reason a Comment is not an approval: approving is not switched on. */
export const NOT_SWITCHED_ON = 'approving is not switched on in PRowlet'

/** A state line as the tail of a sentence: `Not approvable until...` reads as `not approvable until...`. */
const asReason = (line: string): string =>
  line.replace(/^(Not|The|Checks|Whether) /, (word) => word.toLowerCase()).replace(/\.$/, '')

/** The reason a clean Comment gives for not approving: the state's own blockers, else the fixed one. */
export function notApprovedReason(notes: StateNotes): string {
  return notes.blocking.length === 0 ? NOT_SWITCHED_ON : notes.blocking.map(asReason).join('; ')
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`

/**
 * The findings counted by severity, highest first, then questions and nits: `2 minor findings and
 * 1 question`, `1 major finding`, or `no findings`.
 */
export function countLine(findings: PublishFindings): string {
  const parts: string[] = []
  for (const severity of ['blocker', 'major', 'minor'] as const) {
    const n = findings.blocking.filter((f) => f.severity === severity).length
    if (n > 0) parts.push(plural(n, `${severity} finding`, `${severity} findings`))
  }
  if (findings.dropped.length > 0)
    parts.push(plural(findings.dropped.length, 'question', 'questions'))
  if (findings.nits.length > 0) parts.push(plural(findings.nits.length, 'nit', 'nits'))
  if (parts.length === 0) return 'no findings'
  const last = parts.pop() as string
  return parts.length === 0 ? last : `${parts.join(', ')} and ${last}`
}

function footerLines(input: ReadInput): string[] {
  const lenses =
    input.lensesRan.length === 0 ? 'none' : input.lensesRan.map((lens) => shown(lens)).join(', ')
  const all = [
    ...input.notOpened.map((file) => shown(file)),
    ...input.deleted.map((file) => `${shown(file)} (deleted)`),
    ...input.binary.map((file) => `${shown(file)} (binary, not opened)`),
  ]
  const listed = all.slice(0, MAX_LISTED_FILES)
  const more = all.length - listed.length
  const files =
    all.length === 0 ? 'none' : `${listed.join(', ')}${more > 0 ? ` and ${more} more` : ''}`
  const first =
    input.decision.kind === 'comment'
      ? `Posted by PRowlet for @${input.ownerLogin} · reviewed at ${input.reviewedHead}`
      : `Drafted with PRowlet, checked and sent by @${input.ownerLogin} · reviewed at ${input.reviewedHead}`
  return [first, `Lenses that ran: ${lenses}.`, `Reviewed from the diff only: ${files}.`]
}

const TITLES_ONLY_NOTICE = (n: number): string =>
  `${n} ${n === 1 ? 'finding is' : 'findings are'} shown by title only because the review is too long.`

/** The one line that says why a review was made for a request that came through a team. */
function teamLine(team: { slug: string | null }): string {
  const named = team.slug === null ? 'a team you are on' : `the ${shown(team.slug)} team`
  return `Reviewed because ${named} was asked for review.`
}

/** The summary's first line: what was found, or for a short Comment, that nothing blocks and why it is not approved. */
function firstLines(input: ReadInput, sections: Sections): string[] {
  const where = `comments on the changed lines: ${sections.inlineCount}, and the rest are listed below.`
  const { blocking, dropped, nits } = input.findings
  if (input.decision.kind === 'comment' && blocking.length === 0 && dropped.length === 0) {
    const lines = [
      `No blocking findings. Not approved because: ${notApprovedReason(input.stateNotes)}.`,
    ]
    if (nits.length > 0) lines.push(`${plural(nits.length, 'nit', 'nits')}; ${where}`)
    return lines
  }
  return [`PRowlet found ${countLine(input.findings)}; ${where}`]
}

/** Which findings are shown in full; every other one is listed by its title. */
function render(
  input: ReadInput,
  sections: Sections,
  marker: string,
  full: ReadonlySet<CleanedFinding>,
  titleOnly: number,
): string {
  const lines: string[] = firstLines(input, sections)
  if (titleOnly > 0) lines.push('', TITLES_ONLY_NOTICE(titleOnly))
  if (input.team !== undefined) lines.push('', teamLine(input.team))
  if (input.stateNotes.lines.length > 0) {
    lines.push('', ...input.stateNotes.lines.map((line) => `- ${line}`))
  }
  const group = (title: string, items: readonly CleanedFinding[], question = false): void => {
    if (items.length === 0) return
    lines.push('', `**${title}**`, '')
    lines.push(items.map((item) => listItem(item, full.has(item), question)).join('\n\n'))
  }
  group('Questions, listed here', sections.dropped, true)
  group('Findings, listed here', sections.blocking)
  group('Nits, listed here', sections.nits)
  lines.push('', ...footerLines(input))
  // The marker comes last, after every other line, so that it is the last non-blank line.
  const text = lines.join('\n').replace(/<!--/g, '&lt;!--')
  return `${text}\n\n${marker}`
}

/**
 * The review body that fits GitHub's limit, or null when even titles alone do not. Full text when
 * everything fits; otherwise as many full items as fit (questions first, then findings, then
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
    const question = sections.dropped.includes(item)
    const extra = listItem(item, true, question).length - listItem(item, false, question).length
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
type ReadInput = Omit<
  PublishInput,
  'decision' | 'writer' | 'deleted' | 'binary' | 'stateNotes' | 'stillWanted'
> & {
  decision: { kind: Decision['kind']; draftAllowed: boolean }
  deleted: readonly string[]
  binary: readonly string[]
  stateNotes: StateNotes
  stillWanted: () => Promise<StillWanted>
  /** The writer's create call, read once at the check and bound to its writer. */
  create: CommentWriter['createPendingReview']
  /** The writer's submit-as-Comment call, read once and bound; null unless the decision is a comment. */
  submit: CommentWriter['submitComment'] | null
}

const DECISION_KINDS: readonly string[] = ['silent', 'needs-you', 'draft', 'comment', 'approve']

const MAX_NOTE_CHARS = 400

/** The state notes tested the same way, or null. */
function readNotes(value: unknown): StateNotes | null {
  if (value === undefined) return { lines: [], blocking: [] }
  if (!isRecord(value)) return null
  const lines = stringList(value.lines)
  const blocking = stringList(value.blocking)
  if (lines === null || blocking === null) return null
  if ([...lines, ...blocking].some((line) => line.length > MAX_NOTE_CHARS)) return null
  return { lines, blocking }
}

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
      deleted,
      binary,
      stateNotes,
      team,
      stillWanted,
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
    const submit = kind === 'comment' ? writer.submitComment : null
    if (kind === 'comment' && (typeof submit !== 'function' || typeof stillWanted !== 'function')) {
      return null
    }
    const lenses = stringList(lensesRan)
    const skipped = stringList(notOpened)
    const gone = deleted === undefined ? [] : stringList(deleted)
    const media = binary === undefined ? [] : stringList(binary)
    const notes = readNotes(stateNotes)
    if (gone === null || media === null || notes === null) return null
    let teamNote: { slug: string | null } | undefined
    if (team !== undefined) {
      if (!isRecord(team) || (team.slug !== null && typeof team.slug !== 'string')) return null
      teamNote = { slug: team.slug }
    }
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
      deleted: gone,
      binary: media,
      stateNotes: notes,
      ...(teamNote === undefined ? {} : { team: teamNote }),
      stillWanted: (stillWanted ??
        (() => Promise.resolve({ ok: true }))) as () => Promise<StillWanted>,
      ownerLogin,
      viewerLogin,
      readPull: readPull as PullReader,
      create: (create as CommentWriter['createPendingReview']).bind(writer),
      submit: submit === null ? null : (submit as CommentWriter['submitComment']).bind(writer),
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
 * Leaves one pending review pinned to the reviewed commit, or writes nothing and says why. For a
 * `comment` decision it then submits that review as a Comment, after one more look: the pull
 * request's head is the reviewed one, and the caller still wants it posted. It never submits an
 * approval or a request for changes and never deletes.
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
    const done = { reviewId: result.reviewId, inline: attempt.comments.length, inBody }
    if (input.submit === null) return { kind: 'drafted', ...done, sentence: SENTENCES.drafted }
    return submitComment(input, input.submit, result.reviewId, done)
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

/** Looks once more, then submits the pending review as a Comment; anything doubtful leaves it a draft. */
async function submitComment(
  input: ReadInput,
  submit: NonNullable<ReadInput['submit']>,
  reviewId: number,
  done: { reviewId: number; inline: number; inBody: number },
): Promise<PublishOutcome> {
  const kept = (why: NotPostedWhy): PublishOutcome => ({
    kind: 'kept_as_draft',
    reviewId,
    why,
    sentence: SENTENCES.kept_as_draft[why],
  })
  let wanted: StillWanted
  try {
    wanted = await input.stillWanted()
  } catch {
    return kept('unreadable')
  }
  if (!isRecord(wanted) || wanted.ok !== true) {
    const why = isRecord(wanted) ? wanted.why : undefined
    return kept(why === 'paused' || why === 'setting_changed' ? why : 'unreadable')
  }
  let answer: unknown
  try {
    const readPull = input.readPull
    answer = await readPull(input.job.repo, input.job.number)
  } catch {
    return kept('unreadable')
  }
  const live = readLive(answer)
  if (live === null) return kept('unreadable')
  if (live.state !== 'open' || live.merged || live.draft || live.headSha !== input.reviewedHead) {
    return kept('head_moved')
  }
  try {
    const sent = await submit({ repo: input.job.repo, number: input.job.number, reviewId })
    if (sent.ok) return { kind: 'posted', ...done, sentence: SENTENCES.posted }
    return {
      kind: 'submit_failed',
      reviewId,
      failure: sent.kind,
      sentence: SENTENCES.submit_failed,
    }
  } catch {
    return {
      kind: 'submit_failed',
      reviewId,
      failure: 'internal',
      sentence: SENTENCES.submit_failed,
    }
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
