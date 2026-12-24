// Posts findings that are the same problem once. Pure: it reads the cleaned lists and the cross-examiner's "same
// problem" pairs, and returns shorter lists.
//
//   PublishFindings + sameAs pairs ──► findings the examiner linked (either direction, transitively) are one set,
//                                      in one file or in several; the member that ranks first stays, in its own
//                                      section, unchanged. The others are not posted, and `folded` lists them
//                                      under the kept id so the publisher can name every place they point to.
//
// Overlapping lines alone never fold anything: two lenses can report different bugs in one range, and posting
// only one of them would hide a real issue. A finding the examiner did not link to another is posted as it is,
// and with no examiner (a panel of nits only) nothing folds. A link needs one root cause: the same mechanism and
// the same fix, which is what the examiner is asked to mean by it.
//
// A question (a finding the verifier could not settle) is never in one set with a finding that stands, a blocking
// one or a nit: the examiner links before the verifier rules, so a link can point either way, and a question folded
// into a finding would vanish from the review. Such a link, and any chain through it, joins nothing; questions may
// still fold with each other.
//
// The kept entry is the member with the best section (blocking, questions, nits, refuted), then the highest
// severity, then an inline anchor with a line over a general one, then the lowest F-number, so a member only ever
// folds into an equal or higher section. In a blocking or question entry the posted severity is the highest of the
// set's members that are not refuted; a nit entry keeps its own severity. A refuted member is folded silently and never named; a set that is all
// refuted is one refuted entry. A refuted finding never joins two confirmed ones: it folds silently into the set
// of its first link and the two sets stay separate entries. The verdict's counts of questions, dropped findings and
// nits are made from every finding before this runs; `blocking` and its parts are counted from what is left, so one
// problem weighs once against an approval mode's cap on minors.

import { SEVERITIES } from './findings.js'
import type { Severity } from './findings.js'
import { asCleanedFinding } from './publisher.js'
import type { CleanedFinding, PublishFindings } from './publisher.js'

import { REFUTED, SECTIONS, idNumber, linkedSets } from './linkedSets.js'
import type { Foldable, Member, SamePair, Section } from './linkedSets.js'

export type { Foldable, SamePair } from './linkedSets.js'

/** A finding the verifier could not disprove (verdict `unsure`) is posted as a question, whatever else is said of it. */
export const isQuestionVerdict = (verdict: string): boolean => verdict === 'unsure'

/** The four lists a review is posted from, in the section order the fold ranks by. */
export type FoldLists<T> = {
  blocking: readonly T[]
  questions: readonly T[]
  dropped: readonly T[]
  nits: readonly T[]
}

export type FoldResult = {
  lists: PublishFindings
  /** For each kept id that absorbed others: the absorbed findings that are not refuted, to be named. */
  folded: Record<string, CleanedFinding[]>
}

const highestOf = <T extends Foldable>(members: readonly Member<T>[]): Severity =>
  members.reduce<Severity>(
    (top, m) =>
      m.section !== REFUTED && SEVERITIES.indexOf(m.finding.severity) > SEVERITIES.indexOf(top)
        ? m.finding.severity
        : top,
    'nit',
  )

const hasLine = (finding: Foldable): boolean => finding.anchor === 'inline' && finding.line !== null

/** Negative when `a` is the one to keep. */
function rank<T extends Foldable>(a: Member<T>, b: Member<T>): number {
  return (
    a.section - b.section ||
    SEVERITIES.indexOf(b.finding.severity) - SEVERITIES.indexOf(a.finding.severity) ||
    Number(hasLine(b.finding)) - Number(hasLine(a.finding)) ||
    idNumber(a.finding) - idNumber(b.finding)
  )
}

/**
 * The fold over any findings that can be ranked: the lists that are left and, for each kept id, the absorbed findings
 * that are not refuted. `raise` makes the kept entry's copy at a higher severity (null leaves it as it is).
 */
export function foldLists<T extends Foldable>(
  findings: FoldLists<T>,
  pairs: readonly SamePair[],
  raise: (finding: T, severity: Severity) => T | null,
): { lists: FoldLists<T>; folded: Record<string, T[]> } {
  const members = new Map<string, Member<T>>()
  SECTIONS.forEach((name: Section, section) => {
    for (const finding of findings[name]) members.set(finding.id, { finding, section })
  })
  const gone = new Set<string>()
  const shown = new Map<string, T>()
  const folded: Record<string, T[]> = {}
  for (const set of linkedSets([...members.values()], pairs)) {
    if (set.length < 2) continue
    const [keep, ...rest] = [...set].sort(rank) as [Member<T>, ...Member<T>[]]
    for (const member of rest) gone.add(member.finding.id)
    const named = rest.filter((member) => member.section !== REFUTED)
    if (keep.section < SECTIONS.indexOf('nits')) {
      const top = highestOf([keep, ...rest])
      if (SEVERITIES.indexOf(top) > SEVERITIES.indexOf(keep.finding.severity)) {
        const raised = raise(keep.finding, top)
        if (raised !== null) shown.set(keep.finding.id, raised)
      }
    }
    if (named.length > 0) {
      folded[keep.finding.id] = named.map((member) => member.finding)
    }
  }
  const keepOnly = (list: readonly T[]): T[] =>
    list
      .filter((finding) => !gone.has(finding.id))
      .map((finding) => shown.get(finding.id) ?? finding)
  return {
    lists: {
      blocking: keepOnly(findings.blocking),
      questions: keepOnly(findings.questions),
      dropped: keepOnly(findings.dropped),
      nits: keepOnly(findings.nits),
    },
    folded,
  }
}

export function foldDuplicates(findings: PublishFindings, pairs: readonly SamePair[]): FoldResult {
  return foldLists(findings, pairs, (finding, severity) =>
    asCleanedFinding({ ...finding, severity }),
  )
}
