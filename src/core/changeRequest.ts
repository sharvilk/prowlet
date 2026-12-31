// Which findings may ask for changes. Pure: it reads findings and per-repository levels and nothing else.
//
//   finding ──kindOf──► security | intent | other        (what it is about, in that order)
//      │
//      └─ asksForChanges(levels) ─► verdict is `confirmed`  AND  the kind's level is not `never`
//              │                     AND  severity is at least the level          (a minor or a nit never does)
//              │                     AND  the verifier answered "it must be fixed before merging"
//              │                     AND  the pull request's own text does not name this risk as accepted
//              │
//              └─ mayBeRequested ─► AND  a second, separate check agreed (`confirmedTwice`)
//
// Keeping a request that stands and taking it back go by `holdsRequest`: one check is enough to hold, unless a second
// check of that review refused the finding. Approval goes by `asksForChanges` and never reads the second check.
//
// MAKING a request needs that "yes": no answer is no. A request that already stands is judged the other way round
// (changeRequests.ts): a problem it lists is let go on that ground only by the answer "it can follow" (`canFollow`),
// so a finding nobody answered for keeps it standing.
//
// The title and description are the author's words, and the author may be hostile. A sentence there that names a risk
// as accepted (`namesAcceptedRisk`, checked by code word for word) does one thing: that finding makes no request. It
// lowers nothing, hides nothing, lets no standing request go, and approval never reads it.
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
  /** Present when a sentence of the title or description names this risk as accepted (`text`: the hash of the text that did). */
  acceptedInText?: { text: string } | undefined
  /** A second, separate check agreed that this finding asks for changes. Absent is no. */
  confirmedTwice?: true | undefined
  /** That check judged it and did not agree; see `Finding`. */
  secondAnswer?: 'refused' | 'accepted' | undefined
}

/** Whether the verifier answered that this finding can follow after the merge. No answer is not that. */
export const canFollow = (finding: Pick<Candidate, 'mustFix'>): boolean =>
  finding.mustFix?.must === false

/** The shortest and longest sentence, whitespace folded, that can count as naming an accepted risk. */
const ACCEPTED_MIN_CHARS = 15
const ACCEPTED_MAX_CHARS = 300

const folded = (text: string): string => text.replace(/\s+/g, ' ').trim()

/**
 * Whether what the model copied as the sentence that accepts a risk really stands, word for word and in the same case,
 * in the title or in the description the review was given. Whitespace alone may differ.
 */
export function namesAcceptedRisk(
  quote: string | undefined,
  title: string,
  description: string | undefined,
): boolean {
  if (quote === undefined) return false
  const said = folded(quote)
  if (said.length < ACCEPTED_MIN_CHARS || said.length > ACCEPTED_MAX_CHARS) return false
  return [title, description ?? ''].some((text) => folded(text).includes(said))
}

/** What the owner is told when a request was not made for this reason alone. */
export const ACCEPTED_RISK_SENTENCE =
  'PRowlet did not ask for changes because the description says a serious risk is accepted, so that is your call.'

/** What the owner is told when the second check alone kept a request from being made. */
export const SECOND_CHECK_REFUSED_SENTENCE =
  'PRowlet did not ask for changes because a second check did not agree, so that is your call.'
export const SECOND_CHECK_UNFINISHED_SENTENCE =
  'PRowlet did not ask for changes because a second check did not finish, so that is your call.'

/** Every sentence that says why one thing alone kept a request from being made. */
export const NOT_ASKED_SENTENCES: readonly string[] = [
  ACCEPTED_RISK_SENTENCE,
  SECOND_CHECK_REFUSED_SENTENCE,
  SECOND_CHECK_UNFINISHED_SENTENCE,
]

/** What a finding is about: a security finding first (by category or lens, whatever pass found it), then an intent finding, then the rest. */
export function kindOf(finding: Pick<Candidate, 'category' | 'lens' | 'claim'>): FindingKind {
  if (isSecurityFinding(finding.category, finding.lens)) return 'security'
  return isIntentOrClaimFinding(finding.lens, finding.claim) ? 'intent' : 'other'
}

const rank = (severity: string): number =>
  SEVERITIES.findIndex((candidate) => candidate === severity)

/** A finding the second check is to judge, and the severity it must still give it for the two checks to agree. */
export type AskingFinding = { id: string; level: Exclude<RequestLevel, 'never'> }

/** Whether this one finding asks for changes under these levels, on one check. */
export function asksForChanges(finding: Candidate, levels: RequestLevels): boolean {
  if (finding.verdict !== 'confirmed') return false
  if (finding.mustFix?.must !== true) return false
  if (finding.acceptedInText !== undefined) return false
  if (!CATEGORIES.some((category) => category === finding.category)) return false
  const level = levels[kindOf(finding)]
  // the level is read from a setting: a value the parser would refuse never asks, whatever reached here
  if (!REQUEST_LEVEL_VALUES.includes(level)) return false
  if (level === 'never') return false
  const needed = rank(level)
  const has = rank(finding.severity)
  return needed >= 0 && has >= 0 && has >= needed
}

/** Whether a request may be made for this finding: it asks for changes and a second check agreed. */
export function mayBeRequested(finding: Candidate, levels: RequestLevels): boolean {
  return asksForChanges(finding, levels) && finding.confirmedTwice === true
}

/**
 * Whether this finding keeps a standing request of PRowlet's standing: it asks for changes on one check, and no second
 * check of its review refused it. A check that did not run, did not finish or gave no usable answer for it refused
 * nothing, so a request is never let go because nobody looked. A sentence that accepts the risk only stops a new
 * request, so it lets nothing go here.
 */
export function holdsRequest(finding: Candidate, levels: RequestLevels): boolean {
  if (finding.secondAnswer === 'refused') return false
  return asksForChanges({ ...finding, acceptedInText: undefined }, levels)
}

/**
 * Whether a listed entry asks for changes: the entry or any finding folded into it does, each by its own kind
 * and level, so a security finding folded into a minor still counts as the security finding it is.
 */
export function entryAsks(members: readonly Candidate[], levels: RequestLevels): boolean {
  return members.some((member) => asksForChanges(member, levels))
}

/** Whether a request may be made for a listed entry: one of the findings it stands for carries both checks itself. */
export function entryMayBeRequested(members: readonly Candidate[], levels: RequestLevels): boolean {
  return members.some((member) => mayBeRequested(member, levels))
}

/**
 * The last look before a request is written: whether a request may still be made for every entry it was decided on, over what stands now: the levels as the
 * repository's entry says them now, and the findings a live dismissal covers left out. `entries` are the ids of the
 * listed entries a request rests on, `members` the findings folded into each, and `findings` the reviewed findings by id.
 * An entry with nothing left that may be requested, or an empty list, is no.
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
    entryMayBeRequested(
      [id, ...input.members(id)].flatMap((member) => {
        const finding = input.findings.get(member)
        return finding === undefined || input.covered(finding) ? [] : [finding]
      }),
      input.levels,
    ),
  )
}
