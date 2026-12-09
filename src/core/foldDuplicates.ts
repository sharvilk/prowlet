// Posts the findings of one group (the same issue, reported by different lenses on overlapping lines of one path)
// as one entry. Pure: it reads the cleaned lists and the panel's groups and returns shorter lists.
//
//   PublishFindings + groups ──► the member that ranks first stays, in its own section, unchanged
//                                the others are not posted; where they point at lines outside the kept
//                                entry's range, one sentence is added to its body:
//                                "The same problem also shows at `a.ts:40`, `a.ts:77` and 2 more places."
//
// The kept entry is the member with the best section (blocking, questions, nits, refuted), then the highest severity,
// then an inline anchor with a line over a general one, then the lowest F-number. A finding in no group is untouched.
// The verdict's counts are made from every finding before this runs and are never changed by it; the sentence names
// no lens, pass or model text.

import type { FindingGroup } from './panelResult.js'
import { SEVERITIES, scrubText } from './findings.js'
import { asCleanedFinding } from './publisher.js'
import type { CleanedFinding, PublishFindings } from './publisher.js'

const SECTIONS = ['blocking', 'questions', 'nits', 'dropped'] as const
type Section = (typeof SECTIONS)[number]

/** The most extra locations the sentence names; the rest are counted. */
const MAX_NAMED = 3

type Member = { finding: CleanedFinding; section: number }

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

const last = (finding: CleanedFinding): number | null =>
  finding.line === null ? null : (finding.endLine ?? finding.line)

/** Whether `other` lies wholly inside the lines `kept` already points at. */
function insideKept(kept: CleanedFinding, other: CleanedFinding): boolean {
  const keptLast = last(kept)
  const otherLast = last(other)
  if (kept.line === null || keptLast === null || other.line === null || otherLast === null) {
    return false
  }
  return other.line >= kept.line && otherLast <= keptLast
}

/** The sentence naming where the others point, or null when there is nothing to add. */
function alsoShows(kept: CleanedFinding, others: readonly CleanedFinding[]): string | null {
  const places: string[] = []
  for (const other of others) {
    if (other.line === null || insideKept(kept, other)) continue
    const place = `\`${other.path}:${other.line}\``
    if (!places.includes(place)) places.push(place)
  }
  if (places.length === 0) return null
  const named = places.slice(0, MAX_NAMED)
  const more = places.length - named.length
  const list =
    more > 0
      ? `${named.join(', ')} and ${more} more ${more === 1 ? 'place' : 'places'}`
      : named.length === 1
        ? (named[0] as string)
        : `${named.slice(0, -1).join(', ')} and ${named[named.length - 1] as string}`
  const text = scrubText(`The same problem also shows at ${list}.`, 'prose')
  return text === null ? null : text.text
}

/** The kept finding with the sentence in its body; the finding as it was when the longer text would not clean. */
function withSentence(kept: CleanedFinding, sentence: string | null): CleanedFinding {
  if (sentence === null) return kept
  return asCleanedFinding({ ...kept, body: `${kept.body}\n\n${sentence}` }) ?? kept
}

export function foldDuplicates(
  findings: PublishFindings,
  groups: readonly FindingGroup[],
): PublishFindings {
  const members = new Map<string, Member>()
  SECTIONS.forEach((name: Section, section) => {
    for (const finding of findings[name]) members.set(finding.id, { finding, section })
  })
  const dropped = new Set<string>()
  const replaced = new Map<string, CleanedFinding>()
  for (const group of groups) {
    const present = group.members.flatMap((id) => members.get(id) ?? [])
    if (present.length < 2) continue
    const [keep, ...rest] = [...present].sort(rank) as [Member, ...Member[]]
    for (const member of rest) dropped.add(member.finding.id)
    const sentence = alsoShows(
      keep.finding,
      rest.map((member) => member.finding),
    )
    if (sentence !== null) replaced.set(keep.finding.id, withSentence(keep.finding, sentence))
  }
  const fold = (list: readonly CleanedFinding[]): CleanedFinding[] =>
    list
      .filter((finding) => !dropped.has(finding.id))
      .map((finding) => replaced.get(finding.id) ?? finding)
  return {
    blocking: fold(findings.blocking),
    questions: fold(findings.questions),
    dropped: fold(findings.dropped),
    nits: fold(findings.nits),
  }
}
