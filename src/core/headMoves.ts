// What to do about pull requests PRowlet spoke on, when the head moved, the owner told it to stop, or the
// pull request was closed. Pure: it takes the stored outcomes and the facts read just now, and returns
// decisions. It never writes anything itself; the only decision that asks for a write on GitHub is `withdraw`,
// and the write it asks for names only the stored review id, the repository and the number (like every
// decision it also carries the record it came from). The head-move pass applies it.
//
// The input is checked field by field before any rule runs (see the guards below), so a wrongly
// typed value is never read as if it were right: a malformed record or facts entry fails closed to
// `needs_you`, a malformed review proves nothing, a facts entry with no usable repo and number is
// skipped as if absent, and a wrong top-level shape, or a throw while reading the input, gives no
// decisions.

import { asciiLower, readMarker } from './marker.js'
import type { WithdrawReason } from './withdraw.js'

export type HeadMoveRecordKind = 'approved' | 'needs_you' | 'draft' | 'posted'

/** One stored outcome. `reviewId` may be null only for `needs_you`, which writes nothing to GitHub. */
export type HeadMoveRecord = {
  repositoryId: string
  repo: string
  number: number
  kind: HeadMoveRecordKind
  reviewId: number | null
  postedHead: string
  /** The base branch the review was made against; absent or empty counts as unknown. */
  baseRef?: string
  /** An approval of this record already ended with a move of the base branch. */
  baseEnded?: boolean
  /** ISO time; used only to order records of one pull request. */
  postedAt: string
}

export type HeadMoveReview = {
  id: number
  authorLogin: string | null
  state: string
  /** Null counts as a body with no marker. */
  body: string | null
}

export type HeadMoveFacts = {
  repositoryId: string
  repo: string
  number: number
  state: 'open' | 'closed' | 'merged'
  isDraft: boolean
  headSha: string
  /** The pull request's base branch now; absent counts as unknown. A renamed branch reads as another one. */
  baseRef?: string
  reviews: HeadMoveReview[]
  /**
   * The owner told PRowlet to stop approving this pull request (a `no-ai-approve` or skip label, a skipped author,
   * or the repository no longer approving). Absent counts as false.
   */
  stop?: boolean
  /**
   * The owner's `[rereview] on_new_commits` is on: a moved head brings the pull request back whatever the outcome was,
   * once `headSettled`. Absent counts as false, which keeps a posted or draft outcome waiting for a re-request.
   */
  onNewCommits?: boolean
  /** With `onNewCommits`: the current head has been the head, as PRowlet saw it, for the quiet period. Absent counts as false. */
  headSettled?: boolean
}

/** The expected shape. `decideHeadMoves` takes `unknown` and checks it, so a caller's types are not trusted. */
export type HeadMoveInput = {
  records: HeadMoveRecord[]
  facts: HeadMoveFacts[]
  viewerLogin: string
}

export type HeadMoveNoneReason =
  | 'head_unchanged'
  | 'already_dismissed'
  | 'draft_waits_for_re_request'
  | 'posted_waits_for_re_request'
  | 'new_head_in_quiet_period'
  | 'superseded_by_newer_record'
  | 'duplicate_record'

export type HeadMoveNeedsYouReason =
  | 'facts_missing'
  | 'facts_mismatch'
  | 'state_unknown'
  | 'stored_head_malformed'
  | 'current_head_malformed'
  | 'approval_review_missing'
  | 'approval_review_ambiguous'
  | 'approval_author_not_viewer'
  | 'approval_state_unexpected'
  | 'approval_marker_mismatch'
  | 'approval_review_malformed'
  | 'facts_malformed'
  | 'viewer_unknown'

export type HeadMoveMalformedReason = 'record_malformed' | 'record_kind_unknown'

/** A stored record that failed the shape check; it is reported as it came, and no rule ran on it. */
export type HeadMoveMalformedDecision = {
  kind: 'needs_you'
  reason: HeadMoveMalformedReason
  record: unknown
}

export type HeadMoveRuleDecision =
  | { kind: 'none'; reason: HeadMoveNoneReason; record: HeadMoveRecord }
  | { kind: 'forget'; reason: 'closed_or_merged'; record: HeadMoveRecord }
  | { kind: 'needs_you'; reason: HeadMoveNeedsYouReason; record: HeadMoveRecord }
  | { kind: 'wait'; reason: 'pull_request_is_draft'; record: HeadMoveRecord }
  | {
      kind: 'withdraw'
      reason: WithdrawReason
      record: HeadMoveRecord
      reviewId: number
      repo: string
      number: number
    }
  | {
      kind: 're_review'
      reason: 'head_moved' | 'base_moved'
      record: HeadMoveRecord
      head: string
    }

export type HeadMoveDecision = HeadMoveRuleDecision | HeadMoveMalformedDecision

const SHA = /^[0-9a-f]{40}$/
const KIND_RANK: Record<HeadMoveRecordKind, number> = {
  needs_you: 2,
  approved: 1,
  draft: 0,
  posted: 0,
}
const KIND_ORDER: Record<HeadMoveRuleDecision['kind'], number> = {
  forget: 0,
  needs_you: 1,
  none: 2,
  withdraw: 3,
  wait: 4,
  re_review: 5,
}

function validSha(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const lower = asciiLower(value)
  return SHA.test(lower) ? lower : null
}

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/
const KINDS: readonly string[] = ['approved', 'needs_you', 'draft', 'posted']
const REPO_NAME = /^[^/\s]+\/[^/\s]+$/

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value)
}

function isPositiveInt(value: unknown): value is number {
  return isSafeInt(value) && value > 0
}

type RecordCheck =
  { ok: true; record: HeadMoveRecord } | { ok: false; reason: HeadMoveMalformedReason }

/** Every field of a stored record against its declared type; the record is returned only if all fit. */
function checkRecord(raw: unknown): RecordCheck {
  const bad: RecordCheck = { ok: false, reason: 'record_malformed' }
  if (!isObject(raw)) return bad
  const { repositoryId, repo, number, kind, reviewId, postedHead, postedAt, baseRef } = raw
  if (baseRef !== undefined && typeof baseRef !== 'string') return bad
  const { baseEnded } = raw
  if (baseEnded !== undefined && typeof baseEnded !== 'boolean') return bad
  if (typeof repositoryId !== 'string' || repositoryId === '') return bad
  if (typeof repo !== 'string' || !REPO_NAME.test(repo)) return bad
  if (!isPositiveInt(number)) return bad
  if (typeof postedHead !== 'string' || typeof postedAt !== 'string') return bad
  if (typeof kind !== 'string') return bad
  if (!KINDS.includes(kind)) return { ok: false, reason: 'record_kind_unknown' }
  if (reviewId === null ? kind !== 'needs_you' : !isPositiveInt(reviewId)) return bad
  const id = isPositiveInt(reviewId) ? reviewId : null
  return {
    ok: true,
    record: {
      repositoryId,
      repo,
      number,
      kind: kind as HeadMoveRecordKind,
      reviewId: id,
      postedHead,
      postedAt,
      ...(baseRef === undefined ? {} : { baseRef }),
      ...(baseEnded === true ? { baseEnded } : {}),
    },
  }
}

function checkReview(raw: unknown): HeadMoveReview | null {
  if (!isObject(raw)) return null
  const { id, authorLogin, state, body } = raw
  if (!isSafeInt(id)) return null
  if (authorLogin !== null && typeof authorLogin !== 'string') return null
  if (typeof state !== 'string') return null
  if (body !== null && typeof body !== 'string') return null
  return { id, authorLogin, state, body }
}

/** Facts whose fields all fit, plus the ids of reviews that did not (they prove nothing). */
type CheckedFacts = Omit<HeadMoveFacts, 'state' | 'stop' | 'onNewCommits' | 'headSettled'> & {
  state: string
  stop: boolean
  onNewCommits: boolean
  headSettled: boolean
  badReviewIds: ReadonlySet<number>
}

type FactsCheck = { key: string; facts: CheckedFacts | null }

/**
 * A facts entry with no usable repo and number belongs to no pull request and is skipped. One with a
 * usable key but any wrong field poisons that pull request: `facts` is null and its records fail closed.
 */
function checkFacts(raw: unknown): FactsCheck | null {
  if (!isObject(raw)) return null
  const {
    repositoryId,
    repo,
    number,
    state,
    isDraft,
    headSha,
    reviews,
    stop,
    onNewCommits,
    headSettled,
    baseRef,
  } = raw
  if (typeof repo !== 'string' || !isPositiveInt(number)) return null
  const key = `${asciiLower(repo)}#${number}`
  if (
    typeof repositoryId !== 'string' ||
    typeof state !== 'string' ||
    typeof isDraft !== 'boolean' ||
    typeof headSha !== 'string' ||
    !Array.isArray(reviews) ||
    (baseRef !== undefined && typeof baseRef !== 'string') ||
    (stop !== undefined && typeof stop !== 'boolean') ||
    (onNewCommits !== undefined && typeof onNewCommits !== 'boolean') ||
    (headSettled !== undefined && typeof headSettled !== 'boolean')
  ) {
    return { key, facts: null }
  }
  const good: HeadMoveReview[] = []
  const badReviewIds = new Set<number>()
  for (const item of reviews as unknown[]) {
    const checked = checkReview(item)
    if (checked !== null) good.push(checked)
    else if (isObject(item) && isSafeInt(item['id'])) badReviewIds.add(item['id'])
  }
  return {
    key,
    facts: {
      repositoryId,
      repo,
      number,
      state,
      isDraft,
      headSha,
      ...(baseRef === undefined ? {} : { baseRef }),
      reviews: good,
      stop: stop === true,
      onNewCommits: onNewCommits === true,
      headSettled: headSettled === true,
      badReviewIds,
    },
  }
}

function timeOf(iso: string): number {
  if (!ISO_TIME.test(iso)) return Number.NEGATIVE_INFINITY
  const t = Date.parse(iso)
  return Number.isNaN(t) ? Number.NEGATIVE_INFINITY : t
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * The newest record decides the re-review: later `postedAt`, then the larger review id (none counts
 * lowest), then needs_you over approved over draft, then the one stored later in the input.
 */
function newerThan(a: HeadMoveRecord, ai: number, b: HeadMoveRecord, bi: number): boolean {
  const ta = timeOf(a.postedAt)
  const tb = timeOf(b.postedAt)
  if (ta !== tb) return ta > tb
  const ra = a.reviewId ?? -1
  const rb = b.reviewId ?? -1
  if (ra !== rb) return ra > rb
  if (KIND_RANK[a.kind] !== KIND_RANK[b.kind]) return KIND_RANK[a.kind] > KIND_RANK[b.kind]
  return ai > bi
}

type Evaluated = { decision: HeadMoveRuleDecision; moved: boolean; baseMoved?: true }

/** Whether the pull request is now asked to merge into another branch than the one its review was made against. */
function baseMoved(record: HeadMoveRecord, facts: CheckedFacts): boolean {
  return Boolean(record.baseRef) && facts.baseRef !== undefined && facts.baseRef !== record.baseRef
}

function prove(
  record: HeadMoveRecord,
  facts: CheckedFacts,
  viewerLogin: string,
  storedHead: string,
  reason: WithdrawReason = 'head_moved_approval_proven',
): HeadMoveRuleDecision {
  const needs = (reason: HeadMoveNeedsYouReason): HeadMoveRuleDecision => ({
    kind: 'needs_you',
    reason,
    record,
  })
  const id = record.reviewId
  if (id === null) return needs('approval_review_missing')
  if (facts.badReviewIds.has(id)) return needs('approval_review_malformed')
  const matching = facts.reviews.filter((review) => review.id === id)
  if (matching.length === 0) return needs('approval_review_missing')
  const review = matching[0]
  if (matching.length > 1 || review === undefined) return needs('approval_review_ambiguous')
  if (review.authorLogin === null || asciiLower(review.authorLogin) !== asciiLower(viewerLogin)) {
    return needs('approval_author_not_viewer')
  }
  if (review.state === 'DISMISSED') return { kind: 'none', reason: 'already_dismissed', record }
  if (review.state !== 'APPROVED') return needs('approval_state_unexpected')
  if (readMarker(review.body ?? '', review.authorLogin, viewerLogin) !== storedHead) {
    return needs('approval_marker_mismatch')
  }
  return {
    kind: 'withdraw',
    reason,
    record,
    reviewId: id,
    repo: record.repo,
    number: record.number,
  }
}

function evaluate(
  record: HeadMoveRecord,
  facts: CheckedFacts | 'missing' | 'ambiguous' | 'malformed',
  viewerLogin: string | null,
): Evaluated {
  const out = (decision: HeadMoveRuleDecision, moved = false): Evaluated => ({ decision, moved })
  const needs = (reason: HeadMoveNeedsYouReason): Evaluated =>
    out({ kind: 'needs_you', reason, record })

  if (viewerLogin === null) return needs('viewer_unknown')
  if (facts === 'missing') return needs('facts_missing')
  if (facts === 'malformed') return needs('facts_malformed')
  if (facts === 'ambiguous') return needs('facts_mismatch')
  if (facts.repositoryId !== record.repositoryId || facts.number !== record.number) {
    return needs('facts_mismatch')
  }
  if (facts.state === 'merged') return out({ kind: 'forget', reason: 'closed_or_merged', record })
  if (facts.state === 'closed') {
    // An approval on a pull request closed without merging is taken back before the outcome is forgotten.
    const stored = validSha(record.postedHead)
    if (record.kind === 'approved' && stored !== null) {
      const proven = prove(record, facts, viewerLogin, stored, 'closed_approval_proven')
      if (proven.kind === 'withdraw') return out(proven)
    }
    return out({ kind: 'forget', reason: 'closed_or_merged', record })
  }
  if (facts.state !== 'open') return needs('state_unknown')
  const stored = validSha(record.postedHead)
  if (stored === null) return needs('stored_head_malformed')
  const current = validSha(facts.headSha)
  if (current === null) return needs('current_head_malformed')
  if (stored === current) {
    // the base branch is half of the diff: an approval is over once it was found to be another one, even moved back
    if (record.kind === 'approved' && (record.baseEnded === true || baseMoved(record, facts))) {
      const proven = prove(record, facts, viewerLogin, stored, 'base_moved_approval_proven')
      return { decision: proven, moved: true, baseMoved: true }
    }
    if (record.kind === 'approved' && facts.stop) {
      return out(prove(record, facts, viewerLogin, stored, 'stopped_approval_proven'))
    }
    return out({ kind: 'none', reason: 'head_unchanged', record })
  }
  if (record.kind === 'approved') {
    return out(prove(record, facts, viewerLogin, stored), true)
  }
  return out({ kind: 'none', reason: 'superseded_by_newer_record', record }, true)
}

/**
 * Decides, per stored outcome, what a moved head means. Each record gets one decision, and a pull
 * request gets at most one `re_review` (or `wait`), from its newest record. A posted or draft record is
 * re-reviewed only with `facts.onNewCommits`, and with `onNewCommits` every outcome waits (`none`,
 * `new_head_in_quiet_period`) until `facts.headSettled`. For a newest needs-you
 * record it replaces that record's decision; for a newest approved record it is a second entry
 * right after that record's own `withdraw`, `already_dismissed` or `duplicate_record` (the last
 * when an earlier record of the same pull request already withdrew that review id). A `withdraw`
 * only happens when the review with the stored id is the viewer's, still APPROVED, and carries a
 * marker for the stored head. Output is ordered by repository, number, then the record's place in
 * the input; for one record a `withdraw` comes before the `wait` or `re_review` that follows it.
 *
 * The input is checked first. If it is not an object, or `records` or `facts` is not an array,
 * there is nothing to decide on and the result is empty. A malformed record is reported as
 * `needs_you` on its own, after the others, and takes no part in choosing a pull request's newest
 * record. If reading the input throws (only possible from code, not from JSON), the result is
 * empty.
 */
export function decideHeadMoves(raw: unknown): HeadMoveDecision[] {
  try {
    return decide(raw)
  } catch {
    return []
  }
}

function decide(raw: unknown): HeadMoveDecision[] {
  if (!isObject(raw) || !Array.isArray(raw['records']) || !Array.isArray(raw['facts'])) return []
  const rawViewer = raw['viewerLogin']
  const viewerLogin = typeof rawViewer === 'string' && rawViewer !== '' ? rawViewer : null

  const byKey = new Map<string, CheckedFacts[]>()
  const poisoned = new Set<string>()
  for (const item of raw['facts'] as unknown[]) {
    const checked = checkFacts(item)
    if (checked === null) continue
    if (checked.facts === null) poisoned.add(checked.key)
    else byKey.set(checked.key, [...(byKey.get(checked.key) ?? []), checked.facts])
  }
  const factsFor = (r: HeadMoveRecord): CheckedFacts | 'missing' | 'ambiguous' | 'malformed' => {
    const key = `${asciiLower(r.repo)}#${r.number}`
    if (poisoned.has(key)) return 'malformed'
    const found = byKey.get(key) ?? []
    if (found.length === 0) return 'missing'
    const only = found[0]
    return found.length > 1 || only === undefined ? 'ambiguous' : only
  }

  const records: HeadMoveRecord[] = []
  const inputIndex: number[] = []
  const malformed: HeadMoveMalformedDecision[] = []
  for (const [index, item] of (raw['records'] as unknown[]).entries()) {
    const checked = checkRecord(item)
    if (checked.ok) {
      records.push(checked.record)
      inputIndex.push(index)
    } else {
      malformed.push({ kind: 'needs_you', reason: checked.reason, record: item })
    }
  }

  const evaluated = records.map((record) => evaluate(record, factsFor(record), viewerLogin))

  // A second record naming a review id already withdrawn by an earlier one writes nothing twice.
  const seenWithdraw = new Set<string>()
  const entries: { index: number; decision: HeadMoveRuleDecision }[] = []
  evaluated.forEach((e, index) => {
    let decision = e.decision
    if (decision.kind === 'withdraw') {
      const key = `${decision.record.repositoryId}#${decision.number}#${decision.reviewId}`
      if (seenWithdraw.has(key)) {
        decision = { kind: 'none', reason: 'duplicate_record', record: decision.record }
      }
      seenWithdraw.add(key)
    }
    entries.push({ index, decision })
  })

  const newest = new Map<string, number>()
  records.forEach((record, index) => {
    const key = `${record.repositoryId}#${record.number}`
    const at = newest.get(key)
    const current = at === undefined ? undefined : records[at]
    if (at === undefined || current === undefined || newerThan(record, index, current, at)) {
      newest.set(key, index)
    }
  })

  for (const index of newest.values()) {
    const record = records[index]
    const e = evaluated[index]
    if (record === undefined || e === undefined || !e.moved) continue
    const facts = factsFor(record)
    if (typeof facts === 'string') continue
    const waitsForReRequest = record.kind === 'draft' || record.kind === 'posted'
    if (waitsForReRequest && !facts.onNewCommits) {
      const reason =
        record.kind === 'draft' ? 'draft_waits_for_re_request' : 'posted_waits_for_re_request'
      replace(entries, index, { kind: 'none', reason, record })
      continue
    }
    const own = e.decision
    // When the newest record is an approval that could not be proven, the owner settles it and
    // nothing is re-reviewed.
    if (own.kind === 'needs_you') continue
    const head = validSha(facts.headSha)
    if (head === null) continue
    // With follow-ups on, every outcome waits out the quiet period: a burst of pushes is one review, of the last head.
    const follow: HeadMoveRuleDecision = facts.isDraft
      ? { kind: 'wait', reason: 'pull_request_is_draft', record }
      : facts.onNewCommits && !facts.headSettled
        ? { kind: 'none', reason: 'new_head_in_quiet_period', record }
        : {
            kind: 're_review',
            reason: e.baseMoved ? 'base_moved' : 'head_moved',
            record,
            head,
          }
    if (record.kind === 'approved') entries.push({ index, decision: follow })
    else replace(entries, index, follow)
  }

  const sorted: HeadMoveDecision[] = entries
    .sort(
      (a, b) =>
        compareText(asciiLower(rec(a).repo), asciiLower(rec(b).repo)) ||
        compareText(rec(a).repo, rec(b).repo) ||
        rec(a).number - rec(b).number ||
        (inputIndex[a.index] ?? 0) - (inputIndex[b.index] ?? 0) ||
        KIND_ORDER[a.decision.kind] - KIND_ORDER[b.decision.kind],
    )
    .map((entry) => entry.decision)
  return [...sorted, ...malformed]
}

function rec(entry: { decision: HeadMoveRuleDecision }): HeadMoveRecord {
  return entry.decision.record
}

function replace(
  entries: { index: number; decision: HeadMoveRuleDecision }[],
  index: number,
  decision: HeadMoveRuleDecision,
): void {
  const at = entries.findIndex((entry) => entry.index === index)
  if (at >= 0) entries[at] = { index, decision }
}
