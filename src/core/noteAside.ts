// A finding set aside by one of the owner's notes, under fixed rules that code checks and a model never decides.
//
//   finder reports a finding at its true severity and cites the note's id in `note`
//        │
//        ▼  verifier, cross-examination and tie-break run as always and never see the citation
//   blocking / dropped / nits ──setAsideByNotes──► each finding that holds and cites a note is checked:
//        id well formed ─► id was shown to this review ─► an owner's note (never the repository's files)
//        ─► written for this repository (never the personal file) ─► not security, and not linked to security
//        ─► inside the note's own categories and paths
//        every check passes ─► the finding leaves its list and is recorded with the note's id
//        any check fails    ─► the finding holds as it did, and the refusal is counted
//
// The next review reads the record: a finding marked with a note that still exists stays set aside without being asked
// about; once the note is removed (or no longer fits) it holds again (`splitNoteAsideEarlier`).
//
// What a note can never do is in the types as well as the checks: the function takes only `ShownNote` values, which
// only an owner's note can be, so the repository's own files cannot be passed to it.
//
// One predicate, `mayCover`, holds every rule that depends on the note and the finding. A finding cited in this review
// and a finding carried from an earlier one both go through it, so the two cannot drift apart.

import { carriedFinding, filterLists, HELD_OF_KIND } from './earlierFindings.js'
import type { EarlierFinding, ReviewLists } from './earlierFindings.js'
import { isAttackPath } from './fileKinds.js'
import { isSecurityFinding } from './findings.js'
import { NOTE_ID_PATTERN } from './memory.js'
import type { OwnerNote } from './memory.js'
import type {
  FindingGroup,
  NoteAsideFinding,
  NoteRefusal,
  NoteRefusalReason,
  PanelFinding,
  PanelResult,
} from './panelResult.js'
import { heldByNoteConsequence, loweredNitsHold } from './publication-policy.js'

/**
 * One of the owner's notes as a review was given it. `scope` says where the note was written: `repository` is the
 * owner's notes for this repository, `personal` is the owner's notes about everything, which only inform. Only
 * a `ShownNote` can set a finding aside: a note read from the repository's own files has a different type.
 */
export type ShownNote = OwnerNote & {
  readonly kind: 'owner-note'
  readonly scope: 'repository' | 'personal'
  /** The repository the note was written for, as `owner/name` in lower case. */
  readonly repo: string
}

/** An owner's note given to a review, made at the one place notes are loaded. */
export function shownNote(note: OwnerNote, scope: ShownNote['scope'], repo: string): ShownNote {
  return { ...note, kind: 'owner-note', scope, repo }
}

/** Whether one name (no `/`) matches a pattern in which `*` is any run of characters and `?` is one character. */
function nameMatches(pattern: string, name: string): boolean {
  let p = 0
  let n = 0
  let star = -1
  let resume = 0
  while (n < name.length) {
    const c = pattern.charAt(p)
    if (p < pattern.length && c === '*') {
      star = p
      resume = n
      p += 1
    } else if (p < pattern.length && (c === '?' || c === name.charAt(n))) {
      p += 1
      n += 1
    } else if (star >= 0) {
      p = star + 1
      resume += 1
      n = resume
    } else return false
  }
  while (pattern.charAt(p) === '*') p += 1
  return p === pattern.length
}

/**
 * Whether a file path matches a glob a note names: `*` stays inside one folder name, `?` is one character, a whole
 * `**` folder name matches any number of folders (none included), and a glob with no `/` matches in any folder. Works
 * on folder names with a table of what was already tried, so no path or glob can make it slow.
 */
export function globMatches(glob: string, path: string): boolean {
  const pattern = (glob.includes('/') ? glob : `**/${glob}`).split('/')
  const names = path.split('/')
  const memo = new Map<number, boolean>()
  const from = (i: number, j: number): boolean => {
    const key = i * (names.length + 1) + j
    const known = memo.get(key)
    if (known !== undefined) return known
    let result: boolean
    const part = pattern[i]
    if (part === undefined) result = j === names.length
    else if (part === '**') result = from(i + 1, j) || (j < names.length && from(i, j + 1))
    else result = j < names.length && nameMatches(part, names[j] as string) && from(i + 1, j + 1)
    memo.set(key, result)
    return result
  }
  return from(0, 0)
}

/** Whether a note's own categories and paths (when it names any) cover a finding. */
export function noteCovers(
  note: Pick<OwnerNote, 'categories' | 'paths'>,
  finding: { category: string; path: string },
): boolean {
  if (note.categories !== undefined && !note.categories.some((c) => c === finding.category)) {
    return false
  }
  return note.paths === undefined || note.paths.some((glob) => globMatches(glob, finding.path))
}

/** A finding as the rules see it: a finding of this review, or one carried from an earlier review. */
type Coverable = { id: string; path: string; category: string; lens?: string | undefined }

/** Whether a finding counts as a security finding for the rules about notes: by category or lens, or on a file of an attack kind. */
const securityLike = (finding: Coverable): boolean =>
  isSecurityFinding(finding.category, finding.lens) || isAttackPath(finding.path)

/**
 * The ids of every finding that is a security finding (see `securityLike`) or is tied to one: in the same group, or
 * linked by the cross-examiner's same-as (either way, and through any number of links). Reading links through groups
 * too is wider than each rule alone, on purpose: a model may label a real hole `correctness`.
 */
export function securityLinked(
  all: readonly PanelFinding[],
  groups: readonly FindingGroup[],
): Set<string> {
  const parent = new Map<string, string>()
  const register = (id: string): void => {
    if (!parent.has(id)) parent.set(id, id)
  }
  const find = (id: string): string => {
    let root = id
    // an id nobody registered is its own set
    while (parent.has(root) && parent.get(root) !== root) root = parent.get(root) as string
    return root
  }
  const join = (a: string, b: string): void => {
    register(a)
    register(b)
    parent.set(find(a), find(b))
  }
  for (const finding of all) register(finding.id)
  for (const group of groups) {
    for (const member of group.members.slice(1)) join(group.members[0] as string, member)
  }
  for (const finding of all) {
    const other = finding.examiner?.sameAs
    if (typeof other === 'string') join(finding.id, other)
  }
  const tainted = new Set(all.filter(securityLike).map((finding) => find(finding.id)))
  return new Set(
    all.filter((finding) => tainted.has(find(finding.id))).map((finding) => finding.id),
  )
}

/** The paths of the findings that are security findings or tied to one: a finding on one of them is tied to security too. */
function securityPathsOf(
  findings: readonly PanelFinding[],
  groups: readonly FindingGroup[],
): { linked: Set<string>; paths: Set<string> } {
  const linked = securityLinked(findings, groups)
  return { linked, paths: new Set(findings.filter((f) => linked.has(f.id)).map((f) => f.path)) }
}

/** What the rules know of the review a finding is checked in. */
export type CoverContext = {
  /** The ids of this review's findings that are security findings or tied to one (`securityLinked`). */
  linked?: ReadonlySet<string>
  /** The paths of this review's security findings, new and carried: a finding on one of them is tied to security, new or carried. */
  securityPaths?: ReadonlySet<string>
}

/**
 * Why a note may not set a finding aside, or null when it may: the note is the owner's note for this repository (not
 * the personal file, never another repository's), the finding is not a security finding or on a file of an attack kind,
 * is not tied to one in this review, and is inside the note's own categories and paths. The one place these rules live:
 * a finding cited in this review and one carried from an earlier review are both checked here.
 */
export function mayCover(
  note: ShownNote,
  finding: Coverable,
  repo: string,
  context: CoverContext,
): NoteRefusalReason | null {
  if (note.kind !== 'owner-note') return 'not shown'
  if (note.scope !== 'repository') return 'personal'
  if (note.repo !== repo) return 'other repository'
  if (securityLike(finding)) return 'security'
  if (context.linked?.has(finding.id) === true) return 'linked to security'
  if (context.securityPaths?.has(finding.path) === true) return 'linked to security'
  if (!noteCovers(note, finding)) return 'outside scope'
  return null
}

/**
 * Whether a finding in the dropped list holds the approval and so can be set aside: only one the verifier could not
 * settle (a question). A finding the verifier refuted is never listed as set aside, whatever the repository's settings
 * say about refuted findings holding an approval.
 */
const droppedHolds = (finding: PanelFinding): boolean => finding.verdict === 'unsure'

export type NoteAsideInput = {
  lists: ReviewLists
  /** Every finding of this review, whatever became of it: the findings a finding may be linked to. */
  all: readonly PanelFinding[]
  groups: readonly FindingGroup[]
  /** The notes this review was given. */
  notes: readonly ShownNote[]
  /** The repository under review, as `owner/name` in lower case. */
  repo: string
  /** The repository's `lowered_holds_approval`: a nit the verifier lowered holds an approval only when it is true. */
  loweredHoldsApproval: unknown
}

/**
 * Sets aside the findings that hold and cite a note that may set them aside, and counts each citation that did nothing.
 * Never a security finding, never one linked to a security finding, never by a personal note, a note for another
 * repository or a note this review was not given; always inside the note's own categories and paths.
 */
export function setAsideByNotes(input: NoteAsideInput): {
  lists: ReviewLists
  aside: NoteAsideFinding[]
  refused: NoteRefusal[]
} {
  const aside: NoteAsideFinding[] = []
  const refused: NoteRefusal[] = []
  // The same tie a carried finding gets (`holdAgainBySecurity`), so a finding set aside now is not held again at the next review with nothing changed.
  const security = securityPathsOf(
    [...input.all, ...input.lists.blocking, ...input.lists.dropped, ...input.lists.nits],
    input.groups,
  )
  const context: CoverContext = { linked: security.linked, securityPaths: security.paths }
  const byId = new Map(input.notes.map((note) => [note.id, note]))

  const why = (finding: PanelFinding, cited: string): NoteRefusalReason | ShownNote => {
    if (!NOTE_ID_PATTERN.test(cited)) return 'malformed'
    const note = byId.get(cited)
    if (note === undefined) return 'not shown'
    return mayCover(note, finding, input.repo, context) ?? note
  }

  const lists = filterLists(
    input.lists,
    (finding, held) =>
      held === 'blocking' ||
      (held === 'dropped'
        ? droppedHolds(finding)
        : finding.lowered === true && loweredNitsHold(input.loweredHoldsApproval)),
    (finding, held) => {
      const cited = finding.note
      if (cited === undefined) return false
      const verdict = why(finding, cited)
      if (typeof verdict === 'string') {
        refused.push({ findingId: finding.id, noteId: cited, reason: verdict })
        return false
      }
      aside.push({ finding, held, noteId: verdict.id, carried: false })
      return true
    },
  )
  return { lists, aside, refused }
}

/**
 * Splits the earlier findings into the ones to ask about and the ones a note set aside that it still does: the note is
 * given to this review and `mayCover` still lets it cover the finding. The others, including every one whose note is
 * gone, stay open and hold again. The review checks the ones that stay set aside again against its own findings
 * (`holdAgainBySecurity`).
 */
export function splitNoteAsideEarlier(
  earlier: readonly EarlierFinding[],
  notes: readonly ShownNote[],
  repo: string,
): { open: EarlierFinding[]; aside: NoteAsideFinding[] } {
  const byId = new Map(notes.map((note) => [note.id, note]))
  const open: EarlierFinding[] = []
  const aside: NoteAsideFinding[] = []
  for (const finding of earlier) {
    const note = finding.asideNote === undefined ? undefined : byId.get(finding.asideNote)
    if (note === undefined || mayCover(note, finding, repo, {}) !== null) {
      open.push(finding)
      continue
    }
    aside.push({
      finding: { ...carriedFinding(finding, false), id: `N${aside.length + 1}` },
      held: HELD_OF_KIND[finding.kind],
      noteId: note.id,
      carried: true,
    })
  }
  return { open: open.map((finding, index) => ({ ...finding, id: `E${index + 1}` })), aside }
}

/**
 * Splits the findings carried from earlier reviews that stay set aside into the ones that still do and the ones that
 * hold again because this review has a security finding (new or carried) on the same path, or the note no longer
 * covers them. The carried findings are not among the review's own, so the path is what ties them.
 */
export function holdAgainBySecurity(
  carried: readonly NoteAsideFinding[],
  review: {
    /** Every finding of this review, standing or not, and the ones carried into its lists. */
    findings: readonly PanelFinding[]
    groups: readonly FindingGroup[]
    notes: readonly ShownNote[]
    repo: string
  },
): { stands: NoteAsideFinding[]; again: NoteAsideFinding[] } {
  const { paths: securityPaths } = securityPathsOf(review.findings, review.groups)
  const byId = new Map(review.notes.map((note) => [note.id, note]))
  const stands: NoteAsideFinding[] = []
  const again: NoteAsideFinding[] = []
  for (const one of carried) {
    const note = byId.get(one.noteId)
    const refused =
      note === undefined || mayCover(note, one.finding, review.repo, { securityPaths }) !== null
    ;(refused ? again : stands).push(one)
  }
  return { stands, again }
}

/**
 * What a review's history line says about the owner's notes that set findings aside, and the citations that did
 * nothing. `holds` is the repository's `note_aside_holds_approval`: what follows for the approval depends on it.
 */
export function noteAsideSentence(
  panel: Pick<PanelResult, 'noteAside' | 'noteRefused'>,
  holds: boolean,
): string {
  const aside = panel.noteAside ?? []
  const refused = panel.noteRefused ?? []
  const parts: string[] = []
  if (aside.length > 0) {
    const ids = [...new Set(aside.map((one) => one.noteId))].join(', ')
    parts.push(
      `${aside.length} ${aside.length === 1 ? 'finding was' : 'findings were'} set aside by your ${aside.length === 1 ? 'note' : 'notes'} (${ids}), ${heldByNoteConsequence(holds)}`,
    )
  }
  if (refused.length > 0) {
    parts.push(
      `${refused.length} ${refused.length === 1 ? 'note citation was' : 'note citations were'} refused, so the finding holds`,
    )
  }
  return parts.join('; ')
}
