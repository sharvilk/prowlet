// Posts findings that are the same problem once. Pure: it reads the cleaned lists, the panel's groups and the
// cross-examiner's "same problem" pairs, and returns shorter lists.
//
//   PublishFindings + groups + sameAs pairs ──► within one group, findings the examiner linked (either direction,
//                                               transitively) are one set; the member that ranks first stays,
//                                               in its own section, unchanged. The others are not posted, and
//                                               `folded` lists them under the kept id so the publisher can name
//                                               where they point.
//
// Overlapping lines alone never fold anything: two lenses can report different bugs in one range, and posting
// only one of them would hide a real issue. A finding the examiner did not link to another member of its group is
// posted as it is, and with no examiner (a panel of nits only) nothing folds.
//
// The kept entry is the member with the best section (blocking, questions, nits, refuted), then the highest
// severity, then an inline anchor with a line over a general one, then the lowest F-number, so a member only ever
// folds into an equal or higher section. A refuted member is folded silently and never named; a set that is all
// refuted is one refuted entry. The verdict's counts are made from every finding before this runs and are never
// changed by it.

import type { FindingGroup } from './panelResult.js'
import { SEVERITIES } from './findings.js'
import type { CleanedFinding, PublishFindings } from './publisher.js'

const SECTIONS = ['blocking', 'questions', 'nits', 'dropped'] as const
type Section = (typeof SECTIONS)[number]
const REFUTED = SECTIONS.indexOf('dropped')

type Member = { finding: CleanedFinding; section: number }

/** The examiner's claim that finding `from` reports the same problem as finding `to`. */
export type SamePair = readonly [from: string, to: string]

export type FoldResult = {
  lists: PublishFindings
  /** For each kept id that absorbed others: the absorbed findings that are not refuted, to be named. */
  folded: Record<string, CleanedFinding[]>
}

const idNumber = (finding: CleanedFinding): number => Number(finding.id.slice(1))
const hasLine = (finding: CleanedFinding): boolean =>
  finding.anchor === 'inline' && finding.line !== null

/** Negative when `a` is the one to keep. */
function rank(a: Member, b: Member): number {
  return (
    a.section - b.section ||
    SEVERITIES.indexOf(b.finding.severity) - SEVERITIES.indexOf(a.finding.severity) ||
    Number(hasLine(b.finding)) - Number(hasLine(a.finding)) ||
    idNumber(a.finding) - idNumber(b.finding)
  )
}

/** The members split into sets of findings linked by a pair, in either direction, through any chain. */
function linkedSets(present: readonly Member[], pairs: readonly SamePair[]): Member[][] {
  const parent = new Map<string, string>(present.map((m) => [m.finding.id, m.finding.id]))
  const root = (id: string): string => {
    let at = id
    while (parent.get(at) !== at) at = parent.get(at) as string
    return at
  }
  for (const [from, to] of pairs) {
    if (parent.has(from) && parent.has(to)) parent.set(root(from), root(to))
  }
  const sets = new Map<string, Member[]>()
  for (const member of present) {
    const key = root(member.finding.id)
    sets.set(key, [...(sets.get(key) ?? []), member])
  }
  return [...sets.values()]
}

export function foldDuplicates(
  findings: PublishFindings,
  groups: readonly FindingGroup[],
  pairs: readonly SamePair[],
): FoldResult {
  const members = new Map<string, Member>()
  SECTIONS.forEach((name: Section, section) => {
    for (const finding of findings[name]) members.set(finding.id, { finding, section })
  })
  const gone = new Set<string>()
  const folded: Record<string, CleanedFinding[]> = {}
  for (const group of groups) {
    const present = group.members.flatMap((id) => members.get(id) ?? [])
    for (const set of linkedSets(present, pairs)) {
      if (set.length < 2) continue
      const [keep, ...rest] = [...set].sort(rank) as [Member, ...Member[]]
      for (const member of rest) gone.add(member.finding.id)
      const named = rest.filter((member) => member.section !== REFUTED)
      if (named.length > 0) {
        folded[keep.finding.id] = named.map((member) => member.finding)
      }
    }
  }
  const keepOnly = (list: readonly CleanedFinding[]): CleanedFinding[] =>
    list.filter((finding) => !gone.has(finding.id))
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
