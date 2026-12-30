// Which findings the pull request's author, or somebody who works on the repository, has already answered, and
// whether an entry of the present review only repeats one of them word for word. An answer stops a repeated comment
// and nothing else: no verdict, approval, request, hold or count reads this. What a reply says is never read.
//
//   line comments (threadReads.ts) + stored reviews + the account + the pull request's author
//        │
//        ▼  answeredPoints: PRowlet's own comment, with a reply that counts, matched to the finding it was written for
//   AnsweredPoint[]  (what the comment stood for: that finding and those folded into it)
//        │
//        ▼  answeredFor(entry and the findings folded into it): the entry says word for word what the comment was written
//           for, each folded one what the comment stood for; none more severe or to fix before merging, no more of
//           them than then, none settled as fixed since
//
// Everything that is not clear counts as not answered: the review then says it as it always did.

import { fingerprintOf } from './earlierFindings.js'
import { SEVERITIES } from './findings.js'
import type { Severity } from './findings.js'
import { isQuestionVerdict } from './foldDuplicates.js'
import { isBotAccount } from './github-parse.js'
import { postedView } from './postedFindings.js'
import { titleInComment } from './reviewText.js'
import type { ThreadComment } from './threadReads.js'
import type { KeptCoverage, PostedKind, StoredReviewRecord } from './watch-ports.js'

/** A finding's words as a record stores them: its file, its title and body, and the sentence that says what to change. */
export type Said = { file: string; text: string; fix?: string | undefined }

/** A finding of the present review, as much of it as deciding takes. */
export type PresentFinding = Said & {
  /** The name the file had before, when this change renames it. */
  previousFile?: string
  severity: Severity
  /** It must be fixed before merging, or a request for changes rests on it. */
  fixFirst: boolean
}

export type AnsweredPoint = {
  /** The comment that starts the answered thread: `#discussion_r<id>`. */
  thread: number
  /** The severity the comment showed. */
  severity: Severity
  /** The `saidKey` of the finding the comment was written for: its words are the ones the comment holds. */
  words: string
  /** What the comment stood for, by `saidKey`: the severity it had then, and how many findings had these words. */
  said: ReadonlyMap<string, { severity: Severity; times: number }>
  /** The files and titles a follow-up check settled as fixed since that review. */
  fixed: ReadonlySet<string>
}

/** The most answered threads that are used, the newest answers first. */
export const MAX_ANSWERED_THREADS = 100

/** A stored review as far as this reads it. */
export type AnsweringReview = Pick<StoredReviewRecord, 'reviewId' | 'findings'> & {
  postedKind?: PostedKind
  coverage?: Pick<KeptCoverage, 'foldDuplicates' | 'answeredFixed'>
}

const ASSOCIATIONS: ReadonlySet<string> = new Set(['OWNER', 'MEMBER', 'COLLABORATOR'])
/** GitHub's stand-in for a deleted account. */
const DELETED = 'ghost'

/** The ids of the reviews PRowlet wrote on the pull request. With none there is nothing to read. */
export function postedReviewIds(reviews: readonly AnsweringReview[]): Set<number> {
  return new Set(reviews.flatMap((review) => (review.reviewId === null ? [] : [review.reviewId])))
}

/** Whether a reply is an answer: from the author, or from somebody who works on the repository. */
function counts(reply: ThreadComment, viewer: string, author: string): boolean {
  const login = reply.login?.toLowerCase()
  if (login === undefined || login === DELETED) return false
  if (login === author) return true
  // The account PRowlet posts as answers only as the author; a bot likewise.
  if (login === viewer || reply.isBot || isBotAccount(login)) return false
  return ASSOCIATIONS.has(reply.association)
}

type Answer = { id: number; at: number }

const newer = (a: Answer, b: Answer): number => b.at - a.at || b.id - a.id

/** The newest answer under each thread, whatever order the comments came in. */
function newestAnswers(
  comments: readonly ThreadComment[],
  viewer: string,
  author: string,
): Map<number, Answer> {
  const answers = new Map<number, Answer>()
  for (const reply of comments) {
    if (reply.replyTo === null || !counts(reply, viewer, author)) continue
    const answer = { id: reply.id, at: reply.at ?? 0 }
    const held = answers.get(reply.replyTo)
    if (held === undefined || newer(answer, held) < 0) answers.set(reply.replyTo, answer)
  }
  return answers
}

type Kept = AnsweringReview['findings'][number]

/** A finding's words in a file, to compare word for word. */
export const saidKey = ({ file, text, fix }: Said): string =>
  JSON.stringify([file, text, fix ?? ''])

/**
 * Where a finding stands whatever its category, which a comment does not say: its file and title. A stored title was
 * cleaned when the finding was read, so it is not cleaned again here; a title where that would still change something
 * matches no thread, and its finding gets a comment.
 */
const placeOf = (file: string, text: string): string =>
  fingerprintOf(file, 'correctness', text.split('\n', 1)[0] ?? '')

/** A fingerprint (`file|category|title`) as the same place without its category. */
function placeOfKey(key: string): string {
  const title = key.lastIndexOf('|')
  const category = key.lastIndexOf('|', title - 1)
  return `${key.slice(0, category)}|correctness${key.slice(title)}`
}

const severityOf = (word: string): Severity | undefined => SEVERITIES.find((one) => one === word)

/** What one stored review posted: its comments by place, what each stood for, and how often each was said. */
type Index = {
  /** By file and title, the findings that had a comment. */
  comments: Map<string, Kept[]>
  folded: Map<string, Kept[]>
  shown: Map<string, string>
  times: Map<string, number>
}

function indexOf(review: AnsweringReview): Index {
  // A record that does not say counts as not folded: a comment then stood for its own finding only.
  const { byId } = postedView(
    review.findings,
    review.postedKind ?? 'comment',
    review.coverage?.foldDuplicates === true,
  )
  const index: Index = {
    comments: new Map(),
    folded: new Map(),
    shown: new Map(),
    times: new Map(),
  }
  const add = <T>(map: Map<string, T[]>, key: string, value: T): void => {
    const there = map.get(key)
    if (there === undefined) map.set(key, [value])
    else there.push(value)
  }
  for (const kept of review.findings) {
    const posted = byId.get(kept.id)
    if (posted === undefined || !(kept.kept || isQuestionVerdict(kept.verdict))) continue
    if (posted.role === 'dismissed' || posted.role === 'set-aside') continue
    const words = saidKey({ file: kept.file, text: kept.text, fix: kept.fix })
    index.times.set(words, (index.times.get(words) ?? 0) + 1)
    if (posted.foldedInto !== null) add(index.folded, posted.foldedInto, kept)
    // Outside the diff, carried without a line or answered already: it had no comment.
    if (posted.role !== 'listed' || kept.outside !== undefined) continue
    if (kept.line === null || kept.answered === true) continue
    index.shown.set(kept.id, posted.severity)
    add(index.comments, placeOf(kept.file, kept.text), kept)
  }
  return index
}

/**
 * What the comments answered at one place of one review stood for, or null when it is not clear: other words under one
 * title, or fewer answered threads than comments there could be.
 */
function pointAt(
  index: Index,
  place: string,
  threads: number,
): Pick<AnsweredPoint, 'severity' | 'words' | 'said'> | null {
  const [root, ...others] = index.comments.get(place) ?? []
  if (root === undefined || threads < others.length + 1) return null
  const words = saidKey({ file: root.file, text: root.text, fix: root.fix })
  if (others.some((o) => saidKey({ file: o.file, text: o.text, fix: o.fix }) !== words)) return null
  const severity = severityOf(index.shown.get(root.id) ?? '')
  if (severity === undefined || severityOf(root.severity) === undefined) return null
  // Of several findings with these words, which one a thread is for is not known: none stands for the others' folds.
  const members = others.length === 0 ? [root, ...(index.folded.get(root.id) ?? [])] : [root]
  const said = new Map<string, { severity: Severity; times: number }>()
  for (const kept of members) {
    const own = severityOf(kept.severity)
    const key = saidKey({ file: kept.file, text: kept.text, fix: kept.fix })
    if (own !== undefined) said.set(key, { severity: own, times: index.times.get(key) ?? 0 })
  }
  return { severity, words, said }
}

const rank = (severity: Severity): number => SEVERITIES.indexOf(severity)

/** The points that were answered, the newest answer first. */
export function answeredPoints(input: {
  comments: readonly ThreadComment[]
  /** The stored reviews of this pull request, newest first. */
  reviews: readonly AnsweringReview[]
  /** The account PRowlet posts as; null when it is not known, and then no comment counts as PRowlet's. */
  viewer: string | null
  /** The pull request's author. */
  author: string
  /** The fingerprints the present review's follow-up check settled as fixed. */
  fixedNow?: readonly string[]
}): AnsweredPoint[] {
  const viewer = input.viewer?.toLowerCase()
  if (viewer === undefined) return []
  // Each review by its id, with what was settled as fixed in the reviews after it and now.
  const byReview = new Map<number, { review: AnsweringReview; fixed: ReadonlySet<string> }>()
  let fixed: ReadonlySet<string> = new Set((input.fixedNow ?? []).map(placeOfKey))
  for (const review of input.reviews) {
    if (review.reviewId !== null && !byReview.has(review.reviewId)) {
      byReview.set(review.reviewId, { review, fixed })
    }
    const settled = review.coverage?.answeredFixed
    if (settled !== undefined) fixed = new Set([...fixed, ...settled.map(placeOfKey)])
  }
  const answers = newestAnswers(input.comments, viewer, input.author.toLowerCase())
  // One entry a thread: a comment posted while the pages were read is listed twice.
  const roots = new Map(input.comments.map((comment) => [comment.id, comment]))
  const threads = [...roots.values()]
    .flatMap((root) => {
      const answer = answers.get(root.id)
      const of = root.reviewId === null ? undefined : byReview.get(root.reviewId)
      const title = titleInComment(root.firstLine)
      const own = root.replyTo === null && root.login?.toLowerCase() === viewer
      if (answer === undefined || of === undefined || title === null || !own) return []
      return root.path === null
        ? []
        : [{ id: root.id, of, place: placeOf(root.path, title), answer }]
    })
    .sort((a, b) => newer(a.answer, b.answer))
    .slice(0, MAX_ANSWERED_THREADS)
  const places = new Map<string, { thread: (typeof threads)[number]; count: number }>()
  for (const thread of threads) {
    const key = JSON.stringify([thread.of.review.reviewId, thread.place])
    const there = places.get(key)
    if (there === undefined) places.set(key, { thread, count: 1 })
    else there.count += 1
  }
  const indexed = new Map<AnsweringReview, Index>()
  return [...places.values()].flatMap(({ thread, count }) => {
    const { review, fixed } = thread.of
    const index = indexed.get(review) ?? indexOf(review)
    indexed.set(review, index)
    const point = pointAt(index, thread.place, count)
    return point === null ? [] : [{ thread: thread.id, fixed, ...point }]
  })
}

/** How often this review says each set of words, under the name its file has now and the one it had. */
export function timesSaid(findings: readonly PresentFinding[]): Map<string, number> {
  const times = new Map<string, number>()
  for (const finding of findings) {
    for (const file of namesOf(finding)) {
      const key = saidKey({ ...finding, file })
      times.set(key, (times.get(key) ?? 0) + 1)
    }
  }
  return times
}

const namesOf = ({ file, previousFile }: PresentFinding): string[] =>
  previousFile === undefined || previousFile === file ? [file] : [file, previousFile]

/** The words under which the comment of an answered point already said this finding, or null when it did not. */
function saidThere(
  finding: PresentFinding,
  point: AnsweredPoint,
  now: ReadonlyMap<string, number>,
): string | null {
  const level = rank(finding.severity)
  if (finding.fixFirst !== false || level < 0) return null
  const names = namesOf(finding)
  if (names.some((file) => point.fixed.has(placeOf(file, finding.text)))) return null
  const said = names.map((file) => saidKey({ ...finding, file }))
  return (
    said.find((key) => {
      const then = point.said.get(key)
      return then !== undefined && level <= rank(then.severity) && (now.get(key) ?? 0) <= then.times
    }) ?? null
  )
}

/**
 * The answered point an entry only repeats, or null when it gets its comment as ever. The entry says what the comment
 * was written for, and every finding folded into it is one that same comment stood for.
 */
export function answeredFor(
  entry: {
    /** The severity its comment would show. */
    severity: Severity
    /** The entry's own finding, then those folded into it. */
    parts: readonly PresentFinding[]
  },
  answered: readonly AnsweredPoint[],
  now: ReadonlyMap<string, number>,
): AnsweredPoint | null {
  const level = rank(entry.severity)
  const [own, ...folded] = entry.parts
  if (level < 0 || own === undefined) return null
  return (
    answered.find(
      (point) =>
        level <= rank(point.severity) &&
        saidThere(own, point, now) === point.words &&
        folded.every((part) => saidThere(part, point, now) !== null),
    ) ?? null
  )
}
