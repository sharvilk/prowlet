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

const SECTIONS = ['blocking', 'questions', 'nits', 'dropped'] as const
type Section = (typeof SECTIONS)[number]
const REFUTED = SECTIONS.indexOf('dropped')
const QUESTION = SECTIONS.indexOf('questions')

/** A finding the verifier could not disprove (verdict `unsure`) is posted as a question, whatever else is said of it. */
export const isQuestionVerdict = (verdict: string): boolean => verdict === 'unsure'

/** What the fold reads of a finding: enough to rank it and to raise its severity. */
export type Foldable = {
  readonly id: string
  readonly severity: Severity
  readonly anchor: 'inline' | 'general'
  readonly line: number | null
}

type Member<T extends Foldable = CleanedFinding> = { finding: T; section: number }

/** The examiner's claim that finding `from` reports the same problem as finding `to`. */
export type SamePair = readonly [from: string, to: string]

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

const idNumber = (finding: Foldable): number => Number(finding.id.slice(1))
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
 * The members split into sets of findings linked by a pair, in either direction, through any chain. Only links
 * between members that are not refuted join sets: a refuted finding is a loose claim, and letting it bridge two
 * confirmed findings would hide one of them. A refuted member linked to a set is attached to it (when linked to
 * several, to the set of its first link by F-number, and the sets stay apart); refuted members linked only to each
 * other form a set of their own.
 */
function linkedSets<T extends Foldable>(
  present: readonly Member<T>[],
  pairs: readonly SamePair[],
): Member<T>[][] {
  const byId = new Map(present.map((m) => [m.finding.id, m]))
  const live = (id: string): boolean => {
    const member = byId.get(id)
    return member !== undefined && member.section !== REFUTED
  }
  const unionFind = (ids: readonly string[], joins: readonly SamePair[]) => {
    const parent = new Map<string, string>(ids.map((id) => [id, id]))
    const root = (id: string): string => {
      let at = id
      while (parent.get(at) !== at) at = parent.get(at) as string
      return at
    }
    for (const [from, to] of joins) {
      if (parent.has(from) && parent.has(to)) parent.set(root(from), root(to))
    }
    return root
  }
  const confirmed = present.filter((m) => m.section !== REFUTED)
  const refuted = present.filter((m) => m.section === REFUTED)
  // The examiner links before the verifier has ruled, so a link can join a question to a finding that stands; it
  // never does here, in either direction or through a chain: a question is its own entry, and questions may fold
  // with each other.
  const asked = (id: string): boolean => byId.get(id)?.section === QUESTION
  const rootOf = unionFind(
    confirmed.map((m) => m.finding.id),
    pairs.filter(([from, to]) => live(from) && live(to) && asked(from) === asked(to)),
  )
  const sets = new Map<string, Member<T>[]>()
  for (const member of confirmed) {
    const key = rootOf(member.finding.id)
    sets.set(key, [...(sets.get(key) ?? []), member])
  }
  // A refuted member joins the set of its first link (lowest F-number); one linked only to a refuted member that
  // already joined follows that one, so repeat until nothing more attaches.
  const home = new Map<string, Member<T>[]>()
  for (const member of confirmed)
    home.set(member.finding.id, sets.get(rootOf(member.finding.id)) as Member<T>[])
  let loose = [...refuted].sort((a, b) => idNumber(a.finding) - idNumber(b.finding))
  for (let moved = true; moved;) {
    moved = false
    for (const member of loose) {
      const id = member.finding.id
      const target = pairs
        .flatMap(([from, to]) => (from === id ? [to] : to === id ? [from] : []))
        .filter((other) => home.has(other))
        .sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))[0]
      if (target === undefined) continue
      const set = home.get(target) as Member<T>[]
      set.push(member)
      home.set(id, set)
      moved = true
    }
    loose = loose.filter((member) => !home.has(member.finding.id))
  }
  const refutedRoot = unionFind(
    loose.map((m) => m.finding.id),
    pairs,
  )
  const refutedSets = new Map<string, Member<T>[]>()
  for (const member of loose) {
    const key = refutedRoot(member.finding.id)
    refutedSets.set(key, [...(refutedSets.get(key) ?? []), member])
  }
  return [...sets.values(), ...refutedSets.values()]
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
