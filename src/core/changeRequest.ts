// Which findings may ask for changes. Pure: it reads findings and per-repository levels and nothing else.
//
//   finding ──kindOf──► security | intent | other        (what it is about, in that order)
//      │
//      └─ requests(levels) ─► verdict is `confirmed`  AND  the kind's level is not `never`
//                              AND  severity is at least the level          (a minor or a nit never does)
//                              AND  the verifier answered "it must be fixed before merging"
//
// MAKING a request needs that "yes": no answer is no. A request that already stands is judged the other way round
// (changeRequests.ts): a problem it lists is let go on that ground only by the answer "it can follow" (`canFollow`),
// so a finding nobody answered for keeps it standing.
//
// Only a finding the verifier checked and confirmed counts. A finding that was never put to the verifier
// (`unverified`), one it was unsure of, one it refuted, and one whose verdict this version does not know do not.
// An unknown severity or category does not either: a request is the one direction where a guess must fail closed.

import { CATEGORIES, isIntentOrClaimFinding, isSecurityFinding, SEVERITIES } from './findings.js'

/** The lowest severity of a kind that may ask for changes, or `never`. Nothing below major is allowed. */
export type RequestLevel = 'major' | 'blocker' | 'never'

export type RequestLevels = { security: RequestLevel; intent: RequestLevel; other: RequestLevel }

export const DEFAULT_REQUEST_LEVELS: RequestLevels = {
  security: 'major',
  intent: 'blocker',
  other: 'blocker',
}

/** The values a level setting accepts, in the order a sentence names them. */
export const REQUEST_LEVEL_VALUES: readonly RequestLevel[] = ['major', 'blocker', 'never']

export type FindingKind = 'security' | 'intent' | 'other'

/** What a decision reads of a finding: a reviewed `PanelFinding` and a stored `KeptFinding` both fit. */
export type Candidate = {
  id: string
  severity: string
  category: string
  lens?: string | undefined
  claim?: boolean | undefined
  verdict: string
  /** The answer to "must this be fixed before merging?"; absent or null when nobody gave one. */
  mustFix?: { must: boolean } | null | undefined
}

/** Whether the verifier answered that this finding can follow after the merge. No answer is not that. */
export const canFollow = (finding: Pick<Candidate, 'mustFix'>): boolean =>
  finding.mustFix?.must === false

/** What a finding is about: a security finding first (by category or lens, whatever pass found it), then an intent finding, then the rest. */
export function kindOf(finding: Pick<Candidate, 'category' | 'lens' | 'claim'>): FindingKind {
  if (isSecurityFinding(finding.category, finding.lens)) return 'security'
  return isIntentOrClaimFinding(finding.lens, finding.claim) ? 'intent' : 'other'
}

const rank = (severity: string): number =>
  SEVERITIES.findIndex((candidate) => candidate === severity)

/** Whether this one finding may ask for changes under these levels. */
export function requests(finding: Candidate, levels: RequestLevels): boolean {
  if (finding.verdict !== 'confirmed') return false
  if (finding.mustFix?.must !== true) return false
  if (!CATEGORIES.some((category) => category === finding.category)) return false
  const level = levels[kindOf(finding)]
  // the level is read from a setting: a value the parser would refuse never asks, whatever reached here
  if (!REQUEST_LEVEL_VALUES.includes(level)) return false
  if (level === 'never') return false
  const needed = rank(level)
  const has = rank(finding.severity)
  return needed >= 0 && has >= 0 && has >= needed
}

/**
 * Whether a listed entry may ask for changes: the entry or any finding folded into it does, each by its own kind
 * and level, so a security finding folded into a minor still counts as the security finding it is.
 */
export function entryRequests(members: readonly Candidate[], levels: RequestLevels): boolean {
  return members.some((member) => requests(member, levels))
}

/**
 * The last look before a request is written: whether every entry it was decided on still asks for changes, over what stands now: the levels as the
 * repository's entry says them now, and the findings a live dismissal covers left out. `entries` are the ids of the
 * listed entries that asked, `members` the findings folded into each, and `findings` the reviewed findings by id.
 * An entry with nothing left that asks, or an empty list, is no.
 */
export function stillRequests(input: {
  entries: readonly string[]
  members: (id: string) => readonly string[]
  findings: ReadonlyMap<string, Candidate>
  levels: RequestLevels
  covered: (finding: Candidate) => boolean
}): boolean {
  if (input.entries.length === 0) return false
  return input.entries.every((id) =>
    entryRequests(
      [id, ...input.members(id)].flatMap((member) => {
        const finding = input.findings.get(member)
        return finding === undefined || input.covered(finding) ? [] : [finding]
      }),
      input.levels,
    ),
  )
}
