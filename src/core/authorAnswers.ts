// Which findings the pull request's author, or somebody who works on the repository, has already answered, and
// whether a finding of the present review says one of them again. An answer stops a repeated comment and nothing
// else: no verdict, approval, request, hold or count reads this. What a reply says is never read.
//
//   line comments (threadReads.ts) + stored reviews + the account + the pull request's author
//        │
//        ▼  answeredPoints: PRowlet's own comment, with a reply that counts, matched to the finding it was written for
//   AnsweredPoint[] ──► repeatsAnswered(finding): the same file, category and title (its own, or those of a finding
//                       linked to it as the same problem), one point only, no more severe than it was answered at,
//                       and not one to fix before merging
//
// Everything that is not clear counts as not answered: the review then says it as it always did.

import { keyOfKept } from './earlierFindings.js'
import { SEVERITIES } from './findings.js'
import type { Severity } from './findings.js'
import { titleInComment } from './reviewText.js'
import type { ThreadComment } from './threadReads.js'
import type { StoredReviewRecord } from './watch-ports.js'

/** Who answered, by their part in the pull request. */
export type AnswerRole = 'author' | 'owner' | 'member' | 'collaborator'

export type AnsweredPoint = {
  /** The fingerprint of the stored finding: path, category and title. */
  key: string
  /** The highest severity it was answered at. */
  severity: Severity
  path: string
  /** The ids of the comments that start the answered threads, newest answer first: `#discussion_r<id>`. */
  threadUrlIds: number[]
  /** Who gave the newest answer. */
  by: AnswerRole
  /** The fingerprints a stored review links to this one as the same problem; absent when none does. */
  linkedKeys?: string[]
}

/** A finding as far as its fingerprint needs: where it is and what it is called. */
export type FindingName = {
  path: string
  /** The name the file had before, when this change renames it. */
  previousPath?: string
  category: string
  title: string
}

/** A finding of the present review, as much of it as deciding takes. */
export type PresentFinding = FindingName & {
  /** The findings this review links to it as the same problem (the follow-up check's or the cross-examiner's). */
  linked?: readonly FindingName[]
  severity: Severity
  /** It must be fixed before merging, or a request for changes rests on it. */
  fixFirst: boolean
}

/** The most answered threads that are used, the newest answers first. */
export const MAX_ANSWERED_THREADS = 100
/** The most threads one point links to. */
export const MAX_LINKS = 5

type Reviews = readonly Pick<StoredReviewRecord, 'reviewId' | 'findings'>[]

const ASSOCIATIONS: Readonly<Record<string, AnswerRole>> = {
  OWNER: 'owner',
  MEMBER: 'member',
  COLLABORATOR: 'collaborator',
}
/** GitHub's stand-in for a deleted account. */
const DELETED = 'ghost'

/** The ids of the reviews PRowlet wrote on the pull request. With none there is nothing to read. */
export function postedReviewIds(reviews: Reviews): Set<number> {
  return new Set(reviews.flatMap((review) => (review.reviewId === null ? [] : [review.reviewId])))
}

/** The role a reply counts with, or null when it is not an answer. */
function roleOf(reply: ThreadComment, viewer: string, author: string): AnswerRole | null {
  const login = reply.login?.toLowerCase()
  if (login === undefined || login === DELETED) return null
  if (login === author) return 'author'
  // The account PRowlet posts as answers only as the author; a bot likewise.
  if (login === viewer || reply.isBot || login.endsWith('[bot]')) return null
  return Object.hasOwn(ASSOCIATIONS, reply.association)
    ? (ASSOCIATIONS[reply.association] as AnswerRole)
    : null
}

type Answer = { id: number; at: number; by: AnswerRole }

const newer = (a: Answer, b: Answer): number => b.at - a.at || b.id - a.id

/** The newest answer under each thread, whatever order the comments came in. */
function newestAnswers(
  comments: readonly ThreadComment[],
  viewer: string,
  author: string,
): Map<number, Answer> {
  const answers = new Map<number, Answer>()
  for (const reply of comments) {
    if (reply.replyTo === null) continue
    const by = roleOf(reply, viewer, author)
    if (by === null) continue
    const answer = { id: reply.id, at: reply.at ?? 0, by }
    const held = answers.get(reply.replyTo)
    if (held === undefined || newer(answer, held) < 0) answers.set(reply.replyTo, answer)
  }
  return answers
}

type Kept = Reviews[number]['findings'][number]

/** Where a finding stands whatever its category, which a comment does not say: its file and title. */
const placeOf = (file: string, text: string): string =>
  keyOfKept({ file, category: 'correctness', text })

/** A review's findings by file and title, so each is normalised once however many threads there are. */
function byPlace(review: Reviews[number]): Map<string, Kept[]> {
  const places = new Map<string, Kept[]>()
  for (const kept of review.findings) {
    // A finding outside the diff never had a comment.
    if (kept.outside !== undefined) continue
    const place = placeOf(kept.file, kept.text)
    const there = places.get(place)
    if (there === undefined) places.set(place, [kept])
    else there.push(kept)
  }
  return places
}

/** The one stored finding that a thread's first comment was written for; null when there is not exactly one. */
function findingOf(
  root: ThreadComment,
  places: Map<string, Kept[]>,
): { key: string; severity: Severity; path: string } | null {
  const title = titleInComment(root.firstLine)
  if (root.path === null || title === null) return null
  const [kept, second] = places.get(placeOf(root.path, title)) ?? []
  if (kept === undefined || second !== undefined) return null
  const severity = SEVERITIES.find((level) => level === kept.severity)
  return severity === undefined ? null : { key: keyOfKept(kept), severity, path: kept.file }
}

const rank = (severity: Severity): number => SEVERITIES.indexOf(severity)

export function answeredPoints(input: {
  comments: readonly ThreadComment[]
  /** The stored reviews of this pull request, newest first. */
  reviews: Reviews
  /** The account PRowlet posts as; null when it is not known, and then no comment counts as PRowlet's. */
  viewer: string | null
  /** The pull request's author. */
  author: string
}): AnsweredPoint[] {
  const viewer = input.viewer?.toLowerCase()
  if (viewer === undefined) return []
  const byReview = new Map<number, Reviews[number]>()
  for (const review of input.reviews) {
    if (review.reviewId !== null && !byReview.has(review.reviewId)) {
      byReview.set(review.reviewId, review)
    }
  }
  const answers = newestAnswers(input.comments, viewer, input.author.toLowerCase())
  // One entry a thread: a comment posted while the pages were read is listed twice.
  const roots = new Map(input.comments.map((comment) => [comment.id, comment]))
  const threads = [...roots.values()]
    .flatMap((root) => {
      const answer = answers.get(root.id)
      const review = root.reviewId === null ? undefined : byReview.get(root.reviewId)
      const own = root.replyTo === null && root.login?.toLowerCase() === viewer
      return answer !== undefined && review !== undefined && own ? [{ root, review, answer }] : []
    })
    .sort((a, b) => newer(a.answer, b.answer))
    .slice(0, MAX_ANSWERED_THREADS)
  const points = new Map<string, AnsweredPoint>()
  const indexed = new Map<Reviews[number], Map<string, Kept[]>>()
  for (const { root, review, answer } of threads) {
    const places = indexed.get(review) ?? byPlace(review)
    indexed.set(review, places)
    const found = findingOf(root, places)
    if (found === null) continue
    const point = points.get(found.key)
    if (point === undefined) {
      points.set(found.key, { ...found, threadUrlIds: [root.id], by: answer.by })
      continue
    }
    if (rank(found.severity) > rank(point.severity)) point.severity = found.severity
    if (point.threadUrlIds.length < MAX_LINKS) point.threadUrlIds.push(root.id)
  }
  return [...points.values()].map((point) => {
    const linkedKeys = linkedInRecords(point.key, input.reviews)
    return linkedKeys.length === 0 ? point : { ...point, linkedKeys }
  })
}

/** The fingerprints of the findings a stored review links, either way, to one with the fingerprint `key`. */
function linkedInRecords(key: string, reviews: Reviews): string[] {
  const found = new Set<string>()
  for (const review of reviews) {
    const byId = new Map(review.findings.map((kept) => [kept.id, kept]))
    for (const kept of review.findings) {
      const other = kept.sameAs === undefined ? undefined : byId.get(kept.sameAs)
      if (other === undefined) continue
      const [from, to] = [keyOfKept(kept), keyOfKept(other)]
      if (from === key) found.add(to)
      if (to === key) found.add(from)
    }
  }
  found.delete(key)
  return [...found]
}

/** Every fingerprint a finding goes by, under the name its file has now and the one it had. */
const keysOf = (finding: FindingName): string[] =>
  [finding.path, finding.previousPath].flatMap((file) =>
    file === undefined
      ? []
      : [keyOfKept({ file, category: finding.category, text: finding.title })],
  )

/**
 * The answered point a finding says again, or null when the finding gets its comment as ever. A finding that fits more
 * than one answered point fits none: it is not clear which was answered.
 */
export function answeredFor(
  finding: PresentFinding,
  answered: readonly AnsweredPoint[],
): AnsweredPoint | null {
  const level = rank(finding.severity)
  if (finding.fixFirst !== false || level < 0) return null
  const keys = new Set([finding, ...(finding.linked ?? [])].flatMap(keysOf))
  const fitting = answered.filter(
    (point) => keys.has(point.key) || point.linkedKeys?.some((key) => keys.has(key)) === true,
  )
  const [point, second] = fitting
  return point !== undefined && second === undefined && level <= rank(point.severity) ? point : null
}

/** Whether a finding only repeats a point that was answered. */
export const repeatsAnswered = (
  finding: PresentFinding,
  answered: readonly AnsweredPoint[],
): boolean => answeredFor(finding, answered) !== null
