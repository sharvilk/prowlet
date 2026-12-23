// Which findings are one problem. Pure: it reads where each finding stands and the "same problem" pairs, and returns
// the sets. Posting (foldDuplicates.ts) and the next review's earlier findings (earlierFindings.ts) both use it, so
// they join by the same rules: a link is followed either way and through a chain; a question never joins a finding
// that stands; a refuted finding never joins two sets.

import type { Severity } from './findings.js'

/** Where a finding stands, best first: the index of its section here. */
export const SECTIONS = ['blocking', 'questions', 'nits', 'dropped'] as const
export type Section = (typeof SECTIONS)[number]
export const REFUTED = SECTIONS.indexOf('dropped')
const QUESTION = SECTIONS.indexOf('questions')

/** What the fold reads of a finding: enough to rank it and to raise its severity. */
export type Foldable = {
  readonly id: string
  readonly severity: Severity
  readonly anchor: 'inline' | 'general'
  readonly line: number | null
}

export type Member<T extends Foldable> = { finding: T; section: number }

/** The claim that finding `from` reports the same problem as finding `to`. */
export type SamePair = readonly [from: string, to: string]

export const idNumber = (finding: { id: string }): number => Number(finding.id.slice(1))

/**
 * The members split into sets of findings linked by a pair, in either direction, through any chain. Only links
 * between members that are not refuted join sets: a refuted finding is a loose claim, and letting it bridge two
 * confirmed findings would hide one of them. A refuted member linked to a set is attached to it (when linked to
 * several, to the set of its first link by F-number, and the sets stay apart); refuted members linked only to each
 * other form a set of their own.
 */
export function linkedSets<T extends Foldable>(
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
