// What a review's findings came to when it was written up: the same fold and the same sections the publisher uses, run
// over the findings the review record kept, so the page, the owner's notice and the posted Comment give one count.
//
//   record findings ─► sections: standing (blocking, or a nit), not disproved (a question), refuted
//                  └─► examiner's "same problem" links ─► foldLists (the publisher's fold)
//                                   └─► per finding: listed, question, folded into another, or refuted
//
// A finding the examiner linked to another is not listed twice: the one that ranks first is listed, with where the others
// point ("also found at ..."), and the highest severity of the set. An unsure finding is a question. A refuted finding
// is counted only when the review was written as a private draft, the way the owner's notice counts it.

import type { OutsideDiff } from './outsideDiff.js'
import { outsideOf } from './outsideDiff.js'
import { foldLists, isQuestionVerdict } from './foldDuplicates.js'
import type { Foldable, SamePair } from './foldDuplicates.js'
import { SEVERITIES, isSecurityFinding } from './findings.js'
import type { Severity } from './findings.js'
import { dismissalReach, keyOfKept } from './earlierFindings.js'
import type { KeptFinding, PostedKind, StoredDismissal, StoredReviewRecord } from './watch-ports.js'

export type PostedRole = 'listed' | 'question' | 'folded' | 'refuted' | 'dismissed' | 'set-aside'

export type PostedFinding = {
  role: PostedRole
  /** The severity it was written up with: a question is `question`, an entry that absorbed another takes the set's highest. */
  severity: string
  /** For a folded finding: the id of the one that was listed. */
  foldedInto: string | null
  /** For a listed finding: where the findings folded into it point. */
  alsoAt: { file: string; line: number | null; outside?: OutsideDiff }[]
}

export type PostedView = {
  /** The severity counts the owner's notice shows: the listed entries, and `question` for the unsure ones. */
  counts: Record<string, number>
  /** The number of entries listed (the sum of `counts`). */
  total: number
  /** The findings that stand, by severity (an unsure one as `question`): `counts` without the refuted ones a draft lists. The page's strip, its outcome line and the "why it needs you" card all read this. */
  standing: Record<string, number>
  /** How many standing findings stop an approval in every mode: a blocker or a major, a question of that rating included. */
  blocking: { blocker: number; major: number }
  /** How many of `blocking` are questions (unsure findings of that rating) and not findings. */
  blockingQuestions: { blocker: number; major: number }
  /** How many findings the owner dismissed since the review. */
  dismissed: number
  byId: ReadonlyMap<string, PostedFinding>
}

type Item = Foldable & { readonly kept: KeptFinding }

const isSeverity = (value: string): value is Severity =>
  (SEVERITIES as readonly string[]).includes(value)

const itemOf = (finding: KeptFinding): Item => ({
  id: finding.id,
  severity: isSeverity(finding.severity) ? finding.severity : 'nit',
  anchor: finding.line === null ? 'general' : 'inline',
  line: finding.line,
  kept: finding,
})

/**
 * The record's findings as the publisher would have listed them. `fold` is the repository's `fold_duplicates` setting;
 * `kind` is what the review became (a Comment or approval never lists a refuted finding; a draft does).
 */
export function postedView(
  findings: readonly KeptFinding[],
  kind: PostedKind,
  fold = true,
): PostedView {
  // A finding the owner had dismissed, or one of the owner's notes set aside, is in the record but in no list the
  // publisher wrote: it is not counted and never folded into a standing finding.
  const gone = findings.filter((f) => f.dismissed === true || f.noteAside !== undefined)
  findings = findings.filter((f) => f.dismissed !== true && f.noteAside === undefined)
  const standing = findings.filter((f) => f.kept).map(itemOf)
  const lists = {
    blocking: standing.filter((i) => i.severity !== 'nit'),
    nits: standing.filter((i) => i.severity === 'nit'),
    questions: findings.filter((f) => !f.kept && isQuestionVerdict(f.verdict)).map(itemOf),
    dropped: findings.filter((f) => !f.kept && !isQuestionVerdict(f.verdict)).map(itemOf),
  }
  const pairs: SamePair[] = findings.flatMap((f) =>
    f.sameAs === undefined ? [] : [[f.id, f.sameAs] as const],
  )
  const result = fold
    ? foldLists(lists, pairs, (item, severity) => ({ ...item, severity }))
    : { lists, folded: {} as Record<string, Item[]> }
  const byId = new Map<string, PostedFinding>()
  const note = (list: readonly Item[], role: PostedRole): void => {
    for (const item of list) {
      const absorbed = result.folded[item.id] ?? []
      byId.set(item.id, {
        role,
        severity: role === 'question' ? 'question' : item.severity,
        foldedInto: null,
        alsoAt: absorbed
          // two findings about one file outside the diff, which have no line, point at one place
          .filter((a) => !(a.kept.outside && item.kept.outside && a.kept.file === item.kept.file))
          .map((a) => ({
            file: a.kept.file,
            line: a.kept.line,
            ...outsideOf(a.kept.outside),
          })),
      })
    }
  }
  note(result.lists.blocking, 'listed')
  note(result.lists.nits, 'listed')
  note(result.lists.questions, 'question')
  note(result.lists.dropped, 'refuted')
  for (const [into, absorbed] of Object.entries(result.folded)) {
    for (const a of absorbed) {
      byId.set(a.id, { role: 'folded', severity: a.severity, foldedInto: into, alsoAt: [] })
    }
  }
  // a refuted finding folded away silently is still a refuted one
  for (const f of findings) {
    if (!byId.has(f.id)) {
      byId.set(f.id, {
        role: f.kept ? 'folded' : 'refuted',
        severity: f.severity,
        foldedInto: null,
        alsoAt: [],
      })
    }
  }
  for (const f of gone) {
    byId.set(f.id, {
      role: f.dismissed === true ? 'dismissed' : 'set-aside',
      severity: f.severity,
      foldedInto: null,
      alsoAt: [],
    })
  }
  const counts: Record<string, number> = {}
  const count = (severity: string): void => {
    counts[severity] = (counts[severity] ?? 0) + 1
  }
  for (const item of [...result.lists.blocking, ...result.lists.nits]) count(item.severity)
  for (let i = 0; i < result.lists.questions.length; i++) count('question')
  const standingCounts = { ...counts }
  if (kind === 'draft' || kind === 'nothing') {
    for (const item of result.lists.dropped) count(item.severity)
  }
  const stops = [...result.lists.blocking, ...result.lists.questions]
  return {
    counts,
    total: Object.values(counts).reduce((a, b) => a + b, 0),
    standing: standingCounts,
    blocking: {
      blocker: stops.filter((i) => i.severity === 'blocker').length,
      major: stops.filter((i) => i.severity === 'major').length,
    },
    blockingQuestions: {
      blocker: result.lists.questions.filter((i) => i.severity === 'blocker').length,
      major: result.lists.questions.filter((i) => i.severity === 'major').length,
    },
    dismissed: gone.filter((f) => f.dismissed === true).length,
    byId,
  }
}

/**
 * The record's findings with the dismissed ones marked. A record made since the mark carries it; an older one is
 * matched against the pull request's dismissals by fingerprint: a finding the owner dismissed before the review was
 * kept (and had not undone by then), and rated no higher than the dismissed one, was left out of that review.
 */
export function withDismissals(
  findings: readonly KeptFinding[],
  dismissals: readonly StoredDismissal[],
  reviewedAt: number,
): KeptFinding[] {
  const standing = dismissals.filter(
    (d) => d.dismissedAt <= reviewedAt && (d.revokedAt === null || d.revokedAt > reviewedAt),
  )
  return findings.map((f) => {
    if (f.dismissed === true || standing.length === 0) return f
    const key = keyOfKept(f)
    const severity = isSeverity(f.severity) ? f.severity : 'nit'
    const security = isSecurityFinding(f.category, f.lens)
    const reached = standing.some(
      (d) => d.fingerprint === key && dismissalReach(d, { severity, security }) === 'covers',
    )
    return reached ? { ...f, dismissed: true as const } : f
  })
}

/**
 * What the posted Comment shows of a review record, as the owner's page and `prowlet findings` both read it: the
 * findings with the dismissals made before the review was kept applied, written up with the setting the record kept
 * (or `fallback`, the repository's setting now, for an older record; on when neither is known). One function, so the
 * page's entries and the "same problem" marks cannot differ.
 */
export function postedViewOfRecord(
  record: Pick<StoredReviewRecord, 'findings' | 'createdAt' | 'postedKind'> & {
    coverage?: Pick<StoredReviewRecord['coverage'], 'foldDuplicates'>
  },
  dismissals: readonly StoredDismissal[],
  fallback?: boolean,
): { all: KeptFinding[]; posted: PostedView } {
  const all = withDismissals(record.findings, dismissals, record.createdAt)
  const posted = postedView(
    all,
    record.postedKind,
    record.coverage?.foldDuplicates ?? fallback ?? true,
  )
  return { all, posted }
}
