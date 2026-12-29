// Which of a review's comments on lines only repeat a point that was answered, for the publisher: those comments are
// left out and the review's text lists the finding with a link to the thread. Nothing else reads this, so no verdict,
// approval, request, hold or count changes with an answer.
//
//   the findings that would get a comment + what PRowlet marks to fix first + the threads read (threadReads.ts)
//        ──► answeredPoints / answeredFor (authorAnswers.ts) ──► finding ─► the thread's address

import { answeredFor, answeredPoints } from './authorAnswers.js'
import type { FindingName } from './authorAnswers.js'
import type { CleanedFinding, PublishFindings } from './publisher.js'
import type { ThreadRead } from './threadReads.js'
import type { StoredReviewRecord } from './watch-ports.js'

/** What deciding takes beside the review itself. */
export type Answers = {
  /** Reads the pull request's line comments; the caller gives it a time limit and reads at most once. */
  read: () => Promise<ThreadRead>
  /** The stored reviews of this pull request, newest first. */
  reviews: readonly Pick<StoredReviewRecord, 'reviewId' | 'findings'>[]
  /** For a file this change renames: the name it had, by the name it has. */
  renames: ReadonlyMap<string, string>
  /** For a finding of this review: the findings linked to it as the same problem. */
  links: ReadonlyMap<string, readonly FindingName[]>
}

/** A comment left out: which finding it was, and the comment that starts the answered thread. */
export type AnsweredMark = { id: string; thread: number }

/** `owner/name`, as GitHub allows the two to be written. */
const REPO = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/

/** The address of a thread on a line, made of the job's own repository and numbers only. */
export const threadAddress = (repo: string, number: number, id: number): string =>
  `https://github.com/${repo}/pull/${number}#discussion_r${id}`

/** Whether PRowlet marks a finding as one to fix before merging, in any way: such a point always gets its comment. */
function isFixFirst(findings: PublishFindings, finding: CleanedFinding): boolean {
  return (
    finding.severity === 'blocker' ||
    finding.mustFix?.must === true ||
    findings.fixFirst?.includes(finding.id) === true ||
    findings.requesting?.includes(finding.id) === true
  )
}

/** The findings, of those that would get a comment, that an answer could take the comment from. */
export const mayBeAnswered = (
  findings: PublishFindings,
  commented: ReadonlySet<CleanedFinding>,
): boolean => [...commented].some((finding) => !isFixFirst(findings, finding))

/**
 * For each commented finding that repeats an answered point: the thread. Threads that could not be read, or not all of
 * them, answer nothing.
 */
export function answeredThreads(input: {
  answers: Answers
  threads: ThreadRead
  repo: string
  /** The account PRowlet posts as, and the pull request's author. */
  viewer: string
  author: string
  findings: PublishFindings
  commented: ReadonlySet<CleanedFinding>
}): Map<CleanedFinding, number> {
  const out = new Map<CleanedFinding, number>()
  const { answers, threads, findings } = input
  if (!threads.known || !threads.complete || !REPO.test(input.repo)) return out
  const points = answeredPoints({
    comments: threads.comments,
    reviews: answers.reviews,
    viewer: input.viewer,
    author: input.author,
  })
  if (points.length === 0) return out
  const named = (finding: FindingName): FindingName => {
    const previousPath = answers.renames.get(finding.path)
    return {
      path: finding.path,
      ...(previousPath === undefined ? {} : { previousPath }),
      category: finding.category,
      title: finding.title,
    }
  }
  for (const finding of input.commented) {
    const folded = findings.folded?.[finding.id] ?? []
    const point = answeredFor(
      {
        ...named(finding),
        linked: [...folded, ...(answers.links.get(finding.id) ?? [])].map(named),
        severity: finding.severity,
        fixFirst: isFixFirst(findings, finding),
      },
      points,
    )
    const thread = point?.threadUrlIds[0]
    if (thread !== undefined) out.set(finding, thread)
  }
  return out
}
