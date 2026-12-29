// Which of a review's comments on lines only repeat a point that was answered, for the publisher: those comments are
// left out and the review's text lists the finding with a link to the thread. Nothing else reads this, so no verdict,
// approval, request, hold or count changes with an answer.
//
//   the findings that would get a comment + what PRowlet marks to fix first + the threads read (threadReads.ts)
//        ──► answeredPoints / answeredFor (authorAnswers.ts) ──► finding ─► the thread's address

import { answeredFor, answeredPoints, timesSaid } from './authorAnswers.js'
import type { AnsweringReview, PresentFinding } from './authorAnswers.js'
import { cleanForRecord, fixedKeysOf, recordedWords } from './keptReview.js'
import { isQuestionVerdict } from './foldDuplicates.js'
import type { PanelResult } from './panelResult.js'
import type { CleanedFinding, PublishFindings } from './publisher.js'
import type { ThreadRead } from './threadReads.js'

/** What deciding takes beside the review itself. */
export type Answers = {
  /** Reads the pull request's line comments; the caller gives it a time limit and reads at most once. */
  read: () => Promise<ThreadRead>
  /** The stored reviews of this pull request, newest first. */
  reviews: readonly AnsweringReview[]
  /** For a file this change renames: the name it had, by the name it has. */
  renames: ReadonlyMap<string, string>
  /** This review as its record will keep it, for the words of its findings. */
  panel: PanelResult
}

/** A comment left out: which finding it was, and the comment that starts the answered thread. */
export type AnsweredMark = { id: string; thread: number }

/** `owner/name`, as GitHub allows the two to be written. */
const REPO = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/

/** The address of a thread on a line, made of the job's own repository and numbers only. */
export const threadAddress = (repo: string, number: number, id: number): string =>
  `https://github.com/${repo}/pull/${number}#discussion_r${id}`

/** Whether PRowlet marks a finding as one to fix before merging, in any way: such a point always gets its comment. */
function isFixFirst(
  findings: PublishFindings,
  finding: { id: string; severity: string; mustFix?: { must: boolean } | undefined },
): boolean {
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

/** Every finding this review holds, by id, with its words as its record will store them. */
function present(answers: Answers, findings: PublishFindings): Map<string, PresentFinding> {
  const { panel, renames } = answers
  const questions = panel.dropped.filter((finding) => isQuestionVerdict(finding.verdict))
  return new Map(
    [...panel.blocking, ...panel.nits, ...questions].map((finding) => {
      const before = renames.get(finding.path)
      const said: PresentFinding = {
        file: cleanForRecord(finding.path),
        ...(before === undefined ? {} : { previousFile: cleanForRecord(before) }),
        ...recordedWords(finding),
        severity: finding.severity,
        fixFirst: isFixFirst(findings, finding),
      }
      return [finding.id, said]
    }),
  )
}

/**
 * For each commented finding that only repeats an answered point: the thread. Threads that could not be read, or not
 * all of them, answer nothing.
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
    fixedNow: fixedKeysOf(answers.panel),
  })
  if (points.length === 0) return out
  const said = present(answers, findings)
  const now = timesSaid([...said.values()])
  for (const finding of input.commented) {
    const stoodFor = [finding, ...(findings.folded?.[finding.id] ?? [])]
    const parts = stoodFor.flatMap((one) => said.get(one.id) ?? [])
    if (parts.length !== stoodFor.length || isFixFirst(findings, finding)) continue
    const point = answeredFor({ severity: finding.severity, parts }, points, now)
    if (point !== null) out.set(finding, point.thread)
  }
  return out
}
