// A finding set aside by one of the owner's notes: the rules code checks (never security, never a linked security
// finding, only the owner's notes for this repository that this review was given, inside the note's own scope), what
// the record keeps so a later review keeps the finding set aside while its note exists, and the whole panel run.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { earlierFindingsOf } from '../../src/core/earlierFindings.js'
import { buildReviewRecord } from '../../src/core/keptReview.js'
import { NO_SIGNALS } from '../../src/core/findings.js'
import type { Finding } from '../../src/core/findings.js'
import { parseRepoNotes, serializeRepoNotes } from '../../src/core/memory.js'
import type { OwnerNote } from '../../src/core/memory.js'
import {
  globMatches,
  holdAgainBySecurity,
  mayCover,
  securityLinked,
  setAsideByNotes,
  shownNote,
  splitNoteAsideEarlier,
} from '../../src/core/noteAside.js'
import type { ShownNote } from '../../src/core/noteAside.js'
import { panelVerdict } from '../../src/core/panelVerdict.js'
import { inconsistencies } from '../../src/core/panelResult.js'
import type { FindingGroup, PanelFinding } from '../../src/core/panelResult.js'
import { disprovePrompt } from '../../src/core/prompts.js'
import { finding as baseFinding } from '../findingFixtures.js'
import { panelRun } from '../panelFixtures.js'
import { raw, scriptedReview } from '../noteAsideRig.js'

const REPO = 'acme/api'
const FACT = 'SQL migrations are applied by hand before the code deploys.'
const ID = 'm-3f9a1c20'

const ownerNote = (over: Partial<OwnerNote> = {}): OwnerNote => ({
  id: ID,
  fact: FACT,
  from: 'remember',
  added: '2026-12-11T18:02:11Z',
  ...over,
})
const noteFor = (over: Partial<OwnerNote> = {}): ShownNote =>
  shownNote(ownerNote(over), 'repository', REPO)

const pf = (id: string, over: Partial<PanelFinding> = {}): PanelFinding => ({
  ...baseFinding(id),
  lens: 'correctness',
  group: null,
  lensSeverity: 'major',
  examiner: null,
  verdict: 'confirmed',
  verifierReason: '',
  split: false,
  lowered: false,
  tiebreak: null,
  ...over,
})

const lists = (
  blocking: PanelFinding[] = [],
  dropped: PanelFinding[] = [],
  nits: PanelFinding[] = [],
) => ({
  blocking,
  dropped,
  nits,
})

type Over = {
  all?: PanelFinding[]
  groups?: FindingGroup[]
  notes?: readonly ShownNote[]
  repo?: string
  loweredHoldsApproval?: boolean
}

const aside = (
  input: ReturnType<typeof lists>,
  over: Over = {},
): ReturnType<typeof setAsideByNotes> =>
  setAsideByNotes({
    lists: input,
    all: over.all ?? [...input.blocking, ...input.dropped, ...input.nits],
    groups: over.groups ?? [],
    notes: over.notes ?? [noteFor()],
    repo: over.repo ?? REPO,
    loweredHoldsApproval: over.loweredHoldsApproval ?? false,
  })

const group = (id: string, members: string[]): FindingGroup => ({
  id,
  path: 'src/a.ts',
  members,
  status: 'blocking',
  split: false,
})

describe('a note setting a finding aside', () => {
  it('sets aside a finding that holds and cites a note shown to this review, and records the note', () => {
    const a = pf('F1', { note: ID })
    const b = pf('F2')
    const out = aside(lists([a, b]))
    assert.deepEqual(out.lists.blocking, [b])
    assert.deepEqual(out.aside, [{ finding: a, held: 'blocking', noteId: ID, carried: false }])
    assert.deepEqual(out.refused, [])
  })

  it('leaves a finding that cites nothing exactly where it was', () => {
    const a = pf('F1')
    const out = aside(lists([a]))
    assert.deepEqual(out.lists.blocking, [a])
    assert.deepEqual(out.aside, [])
    assert.deepEqual(out.refused, [])
  })

  it('never sets aside a security finding, by category or by lens, and counts the refusal', () => {
    const byCategory = pf('F1', { category: 'security', note: ID })
    const byLens = pf('F2', { lens: 'security', note: ID })
    const out = aside(lists([byCategory, byLens]))
    assert.deepEqual(out.lists.blocking, [byCategory, byLens])
    assert.deepEqual(out.aside, [])
    assert.deepEqual(
      out.refused.map((r) => [r.findingId, r.reason]),
      [
        ['F1', 'security'],
        ['F2', 'security'],
      ],
    )
  })

  it('never sets aside a minor about security that another pass than the security lens reported', () => {
    for (const lens of ['trace', 'correctness', 'scrutiny'] as const) {
      const minor = pf('F1', { severity: 'minor', category: 'security', lens, note: ID })
      const out = aside(lists([minor]))
      assert.deepEqual([out.lists.blocking, out.aside], [[minor], []], lens)
      assert.equal(out.refused[0]?.reason, 'security', lens)
    }
  })

  it('never sets aside a finding that shares a group with a security finding, whichever of them is listed or cited', () => {
    const plain = pf('F1', { note: ID, group: 'G1' })
    const sec = pf('F2', { category: 'security', group: 'G1' })
    const out = aside(lists([plain]), { all: [plain, sec], groups: [group('G1', ['F1', 'F2'])] })
    assert.deepEqual(out.lists.blocking, [plain])
    assert.deepEqual(out.refused, [{ findingId: 'F1', noteId: ID, reason: 'linked to security' }])
    // The security finding was refuted and is in no list: it still ties its group to security.
    const refuted = pf('F2', { lens: 'security', verdict: 'refuted' })
    const again = aside(lists([plain], [refuted]), {
      all: [plain, refuted],
      groups: [group('G1', ['F1', 'F2'])],
    })
    assert.equal(again.aside.length, 0)
  })

  it('never sets aside a finding the cross-examiner linked to a security finding, in either direction and through other links', () => {
    const sec = pf('F3', { category: 'security' })
    const direct = pf('F1', {
      note: ID,
      examiner: { stance: 'agree', severity: 'major', reason: '', sameAs: 'F3' },
    })
    assert.equal(aside(lists([direct]), { all: [direct, sec] }).aside.length, 0)
    // The security finding points at the plain one.
    const plain = pf('F1', { note: ID })
    const pointing = pf('F3', {
      category: 'security',
      examiner: { stance: 'agree', severity: 'major', reason: '', sameAs: 'F1' },
    })
    assert.equal(aside(lists([plain]), { all: [plain, pointing] }).aside.length, 0)
    // F1 -> F2 -> F3 (security): linked through a finding that is neither cited nor security.
    const first = pf('F1', {
      note: ID,
      examiner: { stance: 'agree', severity: 'major', reason: '', sameAs: 'F2' },
    })
    const middle = pf('F2', {
      examiner: { stance: 'agree', severity: 'major', reason: '', sameAs: 'F3' },
    })
    const out = aside(lists([first]), { all: [first, middle, sec] })
    assert.equal(out.aside.length, 0)
    assert.equal(out.refused[0]?.reason, 'linked to security')
  })

  it('sets aside a finding whose group and links hold no security finding', () => {
    const a = pf('F1', { note: ID, group: 'G1' })
    const b = pf('F2', { group: 'G1' })
    const other = pf('F3', { category: 'security', group: 'G2', path: 'src/b.ts' })
    const out = aside(lists([a, b]), {
      all: [a, b, other],
      groups: [group('G1', ['F1', 'F2']), group('G2', ['F3'])],
    })
    assert.equal(out.aside.length, 1)
  })

  it('reads the links as the set of findings tied to security', () => {
    const sec = pf('F1', { category: 'security' })
    const grouped = pf('F2', { group: 'G1' })
    const mate = pf('F3', { group: 'G1' })
    const alone = pf('F4')
    const tied = securityLinked([sec, grouped, mate, alone], [group('G1', ['F2', 'F3'])])
    assert.deepEqual([...tied].sort(), ['F1'])
  })

  it('does nothing for a note the owner wrote for everything, and says why', () => {
    const personal = shownNote(ownerNote(), 'personal', REPO)
    const a = pf('F1', { note: ID })
    const out = aside(lists([a]), { notes: [personal] })
    assert.deepEqual(out.lists.blocking, [a])
    assert.deepEqual(out.refused, [{ findingId: 'F1', noteId: ID, reason: 'personal' }])
  })

  it('does nothing for a note written for another repository', () => {
    const elsewhere = shownNote(ownerNote(), 'repository', 'acme/web')
    const a = pf('F1', { note: ID })
    const out = aside(lists([a]), { notes: [elsewhere] })
    assert.deepEqual(out.lists.blocking, [a])
    assert.equal(out.refused[0]?.reason, 'other repository')
  })

  it('does nothing for an id that was not among the notes shown to this review (never shown, or removed since)', () => {
    const a = pf('F1', { note: 'm-00000000' })
    const out = aside(lists([a]))
    assert.deepEqual(out.lists.blocking, [a])
    assert.deepEqual(out.refused, [{ findingId: 'F1', noteId: 'm-00000000', reason: 'not shown' }])
    const none = aside(lists([pf('F1', { note: ID })]), { notes: [] })
    assert.equal(none.refused[0]?.reason, 'not shown')
  })

  it('does nothing for an id that is not exactly the shape of a note id (the answer parser has already trimmed padding)', () => {
    for (const forged of [
      'M-3F9A1C20',
      'm-3f9a1c2',
      'm-3f9a1c200',
      `${ID} `,
      `${ID}\n`,
      `see ${ID}`,
      `${ID}x`,
      'm-3f9a1c2g',
      '../m-3f9a1c20',
      '',
      'm-3f9a1c20, m-3f9a1c21',
    ]) {
      const a = pf('F1', { note: forged })
      const out = aside(lists([a]), { notes: [noteFor(), noteFor({ id: 'm-3f9a1c21' })] })
      assert.deepEqual(out.lists.blocking, [a], JSON.stringify(forged))
      if (forged !== '') assert.equal(out.refused[0]?.reason, 'malformed', JSON.stringify(forged))
    }
  })

  it('accepts only the owner-note type: a note read from the repository’s own files cannot be passed', () => {
    const fromFiles = {
      id: ID,
      fact: FACT,
      from: 'REVIEW.md',
      added: '2026-12-11T18:02:11Z',
      kind: 'repository-file' as const,
      scope: 'repository' as const,
      repo: REPO,
    }
    // @ts-expect-error a repository-file note is not an owner's note
    const typed = aside(lists([pf('F1', { note: ID })]), { notes: [fromFiles] })
    // Passed anyway (an untyped caller), it still sets nothing aside.
    assert.equal(typed.aside.length, 0)
    assert.equal(typed.refused[0]?.reason, 'not shown')
    assert.equal(typed.lists.blocking.length, 1)
  })

  it('stays inside the note’s own categories', () => {
    const a = pf('F1', { note: ID, category: 'performance' })
    const b = pf('F2', { note: ID, category: 'reliability' })
    const out = aside(lists([a, b]), { notes: [noteFor({ categories: ['reliability', 'tests'] })] })
    assert.deepEqual(out.lists.blocking, [a])
    assert.deepEqual(
      out.aside.map((x) => x.finding.id),
      ['F2'],
    )
    assert.deepEqual(out.refused, [{ findingId: 'F1', noteId: ID, reason: 'outside scope' }])
  })

  it('stays inside the note’s own paths', () => {
    const a = pf('F1', { note: ID, path: 'src/a.ts' })
    const b = pf('F2', { note: ID, path: 'src/models/user.ts' })
    const out = aside(lists([a, b]), { notes: [noteFor({ paths: ['src/models/**'] })] })
    assert.deepEqual(out.lists.blocking, [a])
    assert.deepEqual(
      out.aside.map((x) => x.finding.id),
      ['F2'],
    )
    assert.equal(out.refused[0]?.reason, 'outside scope')
  })

  it('needs both the category and the path when a note names both', () => {
    const note = noteFor({ categories: ['reliability'], paths: ['src/models/**'] })
    const wrongPath = pf('F1', { note: ID, category: 'reliability', path: 'src/a.ts' })
    const wrongCategory = pf('F2', { note: ID, category: 'tests', path: 'src/models/u.ts' })
    const both = pf('F3', { note: ID, category: 'reliability', path: 'src/models/u.ts' })
    const out = aside(lists([wrongPath, wrongCategory, both]), { notes: [note] })
    assert.deepEqual(
      out.aside.map((x) => x.finding.id),
      ['F3'],
    )
  })

  it('sets aside a question the verifier could not settle, and never a finding it refuted', () => {
    const question = pf('F1', { note: ID, verdict: 'unsure' })
    const refuted = pf('F2', { note: ID, verdict: 'refuted' })
    const refutedTrace = pf('F3', { note: ID, verdict: 'refuted', lens: 'trace' })
    const out = aside(lists([], [question, refuted, refutedTrace]))
    assert.deepEqual(out.aside, [
      { finding: question, held: 'dropped', noteId: ID, carried: false },
    ])
    assert.deepEqual(out.lists.dropped, [refuted, refutedTrace])
    assert.deepEqual(out.refused, [])
  })

  it('sets aside a nit only when it was lowered and the repository counts a lowered nit as holding', () => {
    const plain = pf('F1', { note: ID, severity: 'nit' })
    const lowered = pf('F2', { note: ID, severity: 'nit', lowered: true })
    const off = aside(lists([], [], [plain, lowered]))
    assert.deepEqual(off.aside, [])
    assert.deepEqual(off.lists.nits, [plain, lowered])
    const on = aside(lists([], [], [plain, lowered]), { loweredHoldsApproval: true })
    assert.deepEqual(on.aside, [{ finding: lowered, held: 'nit', noteId: ID, carried: false }])
    assert.deepEqual(on.lists.nits, [plain])
  })

  it('matches globs: * stays in a folder, ** crosses folders, a bare name matches anywhere', () => {
    assert.ok(globMatches('src/models/**', 'src/models/user.ts'))
    assert.ok(globMatches('src/models/**', 'src/models/deep/user.ts'))
    assert.ok(!globMatches('src/models/**', 'src/model/user.ts'))
    assert.ok(globMatches('src/*.ts', 'src/a.ts'))
    assert.ok(!globMatches('src/*.ts', 'src/deep/a.ts'))
    assert.ok(globMatches('*.sql', 'db/migrations/001.sql'))
    assert.ok(globMatches('**/user.ts', 'user.ts'))
    assert.ok(globMatches('src/?.ts', 'src/a.ts'))
    assert.ok(!globMatches('src/a.ts', 'src/a.tsx'))
    assert.ok(!globMatches('src/a.ts', 'osrc/a.ts'))
    assert.ok(globMatches('a+b(1).ts', 'a+b(1).ts'))
    assert.ok(globMatches('src/**/*.ts', 'src/a.ts'))
    assert.ok(!globMatches('src/**/*.ts', 'lib/a.ts'))
  })

  it('answers a glob built to make a matcher slow, and gets it right (a matcher that backtracks would not finish)', () => {
    const evil = `${'**/'.repeat(60)}x`
    assert.equal(globMatches(evil, `${'a/'.repeat(250)}y`), false)
    assert.equal(globMatches(evil, `${'a/'.repeat(250)}x`), true)
    assert.equal(globMatches(`${'*a'.repeat(40)}b`, 'a'.repeat(400)), false)
    assert.equal(globMatches(`${'*a'.repeat(40)}b`, `${'a'.repeat(400)}b`), true)
  })
})

describe('a note’s own scope in its file', () => {
  const FILE = (extra: string): string =>
    `repo: acme/api\n\n## ${ID}\nfact: ${FACT}\nfrom: remember\nadded: 2026-12-11T18:02:11Z\n${extra}`

  it('reads categories and paths, and writes them back', () => {
    const parsed = parseRepoNotes(
      FILE('categories: reliability, tests\npaths: src/models/**, *.sql\n'),
      REPO,
    )
    assert.equal(parsed.kind, 'ok')
    if (parsed.kind !== 'ok') return
    assert.deepEqual(parsed.file.notes[0]?.categories, ['reliability', 'tests'])
    assert.deepEqual(parsed.file.notes[0]?.paths, ['src/models/**', '*.sql'])
    const again = parseRepoNotes(serializeRepoNotes(parsed.file), REPO)
    assert.deepEqual(again, parsed)
  })

  it('refuses a note whose categories name security, keeps its text, and uses none of it', () => {
    for (const categories of ['security', 'reliability, security', 'security, tests']) {
      const parsed = parseRepoNotes(FILE(`categories: ${categories}\n`), REPO)
      assert.equal(parsed.kind, 'ok')
      if (parsed.kind !== 'ok') return
      assert.deepEqual(parsed.file.notes, [], categories)
      assert.equal(parsed.file.ignored[0]?.why, 'names security', categories)
      assert.match(parsed.file.ignored[0]?.raw ?? '', /categories:/)
      assert.match(serializeRepoNotes(parsed.file), /categories: /)
    }
  })

  it('ignores a note with an unknown category or an unusable path line', () => {
    for (const extra of [
      'categories: speed\n',
      'categories: \n',
      'paths: \n',
      'paths: /etc/passwd\n',
      `paths: ${'a'.repeat(201)}\n`,
      'categories: tests\ncategories: tests\n',
    ]) {
      const parsed = parseRepoNotes(FILE(extra), REPO)
      assert.equal(parsed.kind, 'ok')
      if (parsed.kind !== 'ok') return
      assert.deepEqual(parsed.file.notes, [], extra)
      assert.equal(parsed.file.ignored.length, 1, extra)
    }
  })
})

describe('a finding set aside by a note in the record and the next review', () => {
  const asideRun = (noteId = ID, extra: { held?: 'blocking' | 'dropped' | 'nit' } = {}) =>
    panelRun({
      noteAside: [
        { finding: baseFinding('F1', { title: 'Column read before it exists' }), noteId, ...extra },
      ],
    })

  const recordOf = (run: ReturnType<typeof panelRun>) =>
    buildReviewRecord({
      job: {
        jobId: 1,
        repo: { owner: 'acme', name: 'api' },
        number: 7,
        headSha: 'c'.repeat(40),
        baseSha: 'b'.repeat(40),
      } as never,
      panel: run.panel,
      passUsage: [],
      step: {},
      now: 0,
    })

  it('keeps the finding as it stood, marked with the note, and listed in no list of the result', () => {
    const run = asideRun()
    assert.deepEqual(run.panel.blocking, [])
    assert.deepEqual(inconsistencies(run.panel), [])
    const record = recordOf(run)
    assert.equal(record.findings.length, 1)
    assert.equal(record.findings[0]?.noteAside, ID)
    assert.equal(record.findings[0]?.kept, true)
    assert.equal(recordOf(asideRun(ID, { held: 'dropped' })).findings[0]?.kept, false)
  })

  it('stays set aside at the next review while the note is still given, and holds again once it is not', () => {
    const earlier = earlierFindingsOf(recordOf(asideRun()))
    assert.equal(earlier.length, 1)
    assert.equal(earlier[0]?.asideNote, ID)
    const stays = splitNoteAsideEarlier(earlier, [noteFor()], REPO)
    assert.equal(stays.open.length, 0)
    assert.equal(stays.aside.length, 1)
    assert.equal(stays.aside[0]?.noteId, ID)
    assert.equal(stays.aside[0]?.carried, true)
    assert.equal(stays.aside[0]?.held, 'blocking')
    const removed = splitNoteAsideEarlier(earlier, [], REPO)
    assert.equal(removed.aside.length, 0)
    assert.deepEqual(
      removed.open.map((f) => [f.id, f.asideNote]),
      [['E1', ID]],
    )
  })

  it('holds again when the note given is another note, personal, for another repository, or no longer covers the finding', () => {
    const earlier = earlierFindingsOf(recordOf(asideRun()))
    const held = (notes: ShownNote[], repo = REPO): number =>
      splitNoteAsideEarlier(earlier, notes, repo).open.length
    assert.equal(held([noteFor({ id: 'm-00000001' })]), 1)
    assert.equal(held([shownNote(ownerNote(), 'personal', REPO)]), 1)
    assert.equal(held([shownNote(ownerNote(), 'repository', 'acme/web')]), 1)
    assert.equal(held([noteFor()], 'acme/web'), 1)
    assert.equal(held([noteFor({ categories: ['performance'] })]), 1)
    assert.equal(held([noteFor({ paths: ['docs/**'] })]), 1)
    assert.equal(held([noteFor()]), 0)
  })

  it('holds again when an earlier finding turns out to be a security finding, by category or by lens', () => {
    for (const run of [
      panelRun({
        noteAside: [{ finding: baseFinding('F1', { category: 'security' }), noteId: ID }],
      }),
      panelRun({
        noteAside: [{ finding: baseFinding('F1'), noteId: ID, lens: 'security' }],
      }),
    ]) {
      const earlier = earlierFindingsOf(recordOf(run))
      assert.equal(splitNoteAsideEarlier(earlier, [noteFor()], REPO).open.length, 1)
    }
  })

  it('does not keep a finding set aside when the entry it joined holds a finding no note set aside, whichever came first', () => {
    const entry = (id: string, noteAside?: string) => ({
      id,
      severity: 'major',
      category: 'correctness',
      file: 'src/a.ts',
      line: 11,
      endLine: null,
      text: 'Column read before it exists\nSame words.',
      kept: true,
      lens: 'correctness',
      verdict: 'confirmed',
      ...(noteAside === undefined ? {} : { noteAside }),
    })
    for (const findings of [
      [entry('a', ID), entry('b')],
      [entry('b'), entry('a', ID)],
    ]) {
      const earlier = earlierFindingsOf({ findings })
      assert.equal(earlier.length, 1)
      assert.equal(earlier[0]?.asideNote, undefined)
      assert.equal(splitNoteAsideEarlier(earlier, [noteFor()], REPO).aside.length, 0)
    }
    const both = earlierFindingsOf({ findings: [entry('a', ID), entry('b', ID)] })
    assert.equal(both[0]?.asideNote, ID)
  })

  it('does not keep a finding set aside when another finding with the same fingerprint was not set aside', () => {
    const run = panelRun({
      kept: [baseFinding('F2', { title: 'Column read before it exists', body: 'Same words.' })],
      noteAside: [
        {
          finding: baseFinding('F1', {
            title: 'Column read before it exists',
            body: 'Same words.',
          }),
          noteId: ID,
        },
      ],
    })
    const earlier = earlierFindingsOf(recordOf(run))
    assert.equal(earlier.length, 1, 'one entry for the two findings')
    const split = splitNoteAsideEarlier(earlier, [noteFor()], REPO)
    assert.equal(split.aside.length, 0)
    assert.equal(split.open.length, 1)
  })
})

describe('the whole panel with a note cited by a finder', () => {
  const shown = (list: ShownNote[] = [noteFor()]) => ({ notes: { list, repo: REPO } })

  it('sets the finding aside, recomputes the gate, and lists the note that did it', async () => {
    const { result } = await scriptedReview(
      { correctness: [raw('Column read before it exists', { note: ID })] },
      shown(),
    )
    assert.ok(result.ok)
    const { panel } = result
    assert.deepEqual(panel.blocking, [])
    assert.equal(panel.noteAside?.length, 1)
    assert.equal(panel.noteAside?.[0]?.noteId, ID)
    assert.equal(panel.noteAside?.[0]?.finding.severity, 'major')
    assert.equal(panel.noteAside?.[0]?.held, 'blocking')
    assert.equal(panel.gate, 'PASS')
    assert.deepEqual(panel.reasons, [])
    assert.deepEqual(inconsistencies(panel), [])
    assert.equal(panel.noteRefused, undefined)
  })

  it('keeps the gate on REVISE while any other finding still holds', async () => {
    const { result } = await scriptedReview(
      {
        correctness: [raw('Column read before it exists', { note: ID })],
        intent: [raw('Rounds the wrong way', { path: 'src/b.ts', line: 2 })],
      },
      shown(),
    )
    assert.ok(result.ok)
    assert.equal(result.panel.noteAside?.length, 1)
    assert.equal(result.panel.blocking.length, 1)
    assert.equal(result.panel.gate, 'REVISE')
  })

  it('holds a finding whose note was never shown, and counts the citation', async () => {
    const { result } = await scriptedReview(
      { correctness: [raw('Column read before it exists', { note: 'm-00000000' })] },
      shown(),
    )
    assert.ok(result.ok)
    assert.equal(result.panel.blocking.length, 1)
    assert.equal(result.panel.noteAside, undefined)
    assert.deepEqual(
      result.panel.noteRefused?.map((r) => r.reason),
      ['not shown'],
    )
    assert.equal(result.panel.gate, 'REVISE')
  })

  it('sets nothing aside when no notes were given, whatever a finder cites', async () => {
    const { result } = await scriptedReview({ correctness: [raw('Column read', { note: ID })] })
    assert.ok(result.ok)
    assert.equal(result.panel.blocking.length, 1)
    assert.equal(result.panel.noteAside, undefined)
  })

  it('does not set aside a finding the verifier refuted', async () => {
    const { result } = await scriptedReview(
      {
        correctness: [raw('Column read before it exists', { note: ID })],
        verdict: () => 'refuted',
      },
      shown(),
    )
    assert.ok(result.ok)
    assert.equal(result.panel.noteAside, undefined)
    assert.equal(result.panel.dropped.length, 1)
    assert.equal(result.panel.noteRefused, undefined)
  })

  it('never sets aside a security finding or one the cross-examiner tied to one', async () => {
    const { result } = await scriptedReview(
      {
        correctness: [
          raw('Column read before it exists', { note: ID, category: 'security' }),
          raw('Same flaw seen from elsewhere', { note: ID, path: 'src/b.ts', line: 2 }),
        ],
        sameAs: (title) =>
          title === 'Same flaw seen from elsewhere' ? 'Column read before it exists' : undefined,
      },
      shown(),
    )
    assert.ok(result.ok)
    assert.equal(result.panel.noteAside, undefined)
    assert.equal(result.panel.blocking.length, 2)
    assert.deepEqual(result.panel.noteRefused?.map((r) => r.reason).sort(), [
      'linked to security',
      'security',
    ])
  })

  it('ignores a citation made by the top-up pass, which was never given the notes', async () => {
    const { result, seen } = await scriptedReview(
      {
        finderReads: ['src/a.ts'],
        topup: [raw('Column read before it exists', { note: ID, path: 'src/b.ts', line: 2 })],
      },
      shown(),
    )
    assert.ok(result.ok)
    assert.ok(seen['topup'], 'the top-up ran')
    assert.equal(result.panel.noteAside, undefined)
    assert.equal(result.panel.blocking.length, 1)
    assert.equal(result.panel.noteRefused, undefined)
  })

  it('never tells the cross-examiner or the verifier of the note or the citation', async () => {
    const withNote = await scriptedReview(
      { correctness: [raw('Column read before it exists', { note: ID })] },
      shown(),
    )
    const without = await scriptedReview({
      correctness: [raw('Column read before it exists')],
    })
    for (const pass of ['cross', 'verifier']) {
      const text = withNote.seen[pass] ?? ''
      assert.ok(text.length > 0, `${pass} ran`)
      assert.ok(!text.includes(ID), pass)
      assert.ok(!text.includes('"note"'), pass)
      assert.ok(!text.includes(FACT), pass)
      assert.equal(
        text,
        without.seen[pass],
        `${pass} is the prompt it would have been without a note`,
      )
    }
  })

  it('tells every finder the id to cite, and no other pass', async () => {
    const { seen } = await scriptedReview(
      { correctness: [raw('Column read before it exists')] },
      shown(),
    )
    for (const finder of ['trace', 'correctness', 'intent', 'security']) {
      assert.ok(seen[finder]?.includes(`- [${ID}] ${FACT}`), finder)
      assert.match(seen[finder] ?? '', /set the finding's optional "note" field to that note's id/)
    }
    for (const other of ['topup', 'cross', 'verifier']) {
      assert.ok(!(seen[other] ?? '').includes(ID), other)
    }
  })

  it('pins the verifier prompt for a finding that carries a citation', () => {
    const cited = pf('F1', { note: ID })
    const plain = pf('F1')
    const input = { title: 'T', diff: '', body: 'B', commitMessages: [] as string[] }
    const prompt = disprovePrompt(input, [cited as Finding])
    assert.equal(prompt, disprovePrompt(input, [plain as Finding]))
    assert.ok(!prompt.includes(ID))
    assert.ok(!prompt.includes('"note"'))
  })

  it('carries an earlier finding a note set aside, without asking about it, and holds it again with the note gone', async () => {
    const earlier = earlierFindingsOf(
      buildReviewRecord({
        job: {
          jobId: 1,
          repo: { owner: 'acme', name: 'api' },
          number: 7,
          headSha: 'c'.repeat(40),
          baseSha: 'b'.repeat(40),
        } as never,
        panel: panelRun({
          noteAside: [
            { finding: baseFinding('F1', { title: 'Column read before it exists' }), noteId: ID },
          ],
        }).panel,
        passUsage: [],
        step: {},
        now: 0,
      }),
    )
    const kept = splitNoteAsideEarlier(earlier, [noteFor()], REPO)
    const withNote = await scriptedReview(
      {},
      { ...shown(), earlier: kept.open, noteAsideEarlier: kept.aside },
    )
    assert.ok(withNote.result.ok)
    assert.equal(withNote.seen['followup'], undefined, 'nothing to ask about')
    assert.equal(withNote.result.panel.noteAside?.length, 1)
    assert.equal(withNote.result.panel.noteAside?.[0]?.carried, true)
    assert.equal(withNote.result.panel.blocking.length, 0)

    const gone = splitNoteAsideEarlier(earlier, [], REPO)
    const without = await scriptedReview({}, { earlier: gone.open, noteAsideEarlier: gone.aside })
    assert.ok(without.result.ok)
    assert.equal(without.result.panel.noteAside, undefined)
    assert.equal(without.result.panel.blocking.length, 1)
  })
})

describe('the finding’s note field in an answer', () => {
  it('keeps a cited id and ignores a note that is not text, never rejecting the answer', async () => {
    const { parseFindings } = await import('../../src/core/passOutput.js')
    const { parseDiff } = await import('../../src/core/diffParse.js')
    const { SMALL_DIFF } = await import('../findingFixtures.js')
    const diff = parseDiff(SMALL_DIFF)
    const answer = (items: unknown[]): ReturnType<typeof parseFindings> =>
      parseFindings(JSON.stringify({ findings: items }), diff, {
        pass: 'reviewer',
        lens: 'correctness',
      })
    const ok = answer([
      raw('One', { note: ` ${ID} ` }),
      raw('Two', { note: 7 }),
      raw('Three', { note: { id: ID } }),
      raw('Four', { note: 'm-' + 'f'.repeat(500) }),
      raw('Five', { unknown_field: [1, 2, 3] }),
      raw('Six', { note: '' }),
    ])
    assert.ok(ok.ok, JSON.stringify(ok))
    const notes = ok.value.findings.map((f) => f.note)
    assert.equal(notes[0], ID)
    assert.equal(notes[1], undefined)
    assert.equal(notes[2], undefined)
    assert.equal(notes[3]?.length, 64)
    assert.equal(notes[4], undefined)
    assert.equal(notes[5], undefined)
    assert.equal(NO_SIGNALS.secrets, 0)
  })
})

describe('what the publishing step is told', () => {
  it('counts the findings a note set aside, and none when nothing was', () => {
    const held = panelVerdict(
      panelRun({ noteAside: [{ finding: baseFinding('F1'), noteId: ID }] }).panel,
    )
    assert.ok(held.ok)
    assert.equal(held.verdict.heldByNote, 1)
    assert.equal(held.verdict.blocking, 0)
    const none = panelVerdict(panelRun({}).panel)
    assert.ok(none.ok)
    assert.equal('heldByNote' in none.verdict, false)
  })

  it('never carries a citation into the findings that are posted', () => {
    const cited = baseFinding('F1', { note: 'm-00000000' })
    const out = panelVerdict(panelRun({ kept: [cited] }).panel)
    assert.ok(out.ok)
    assert.equal(out.findings.blocking.length, 1)
    assert.ok(!JSON.stringify(out.findings).includes('m-00000000'))
  })
})

describe('a finding on a file of an attack kind', () => {
  const REFUSED: Record<string, string> = {
    secrets: '.env',
    access_policy: 'policies/prod/boundary/deploy-boundary.json',
    ci: '.github/workflows/ci.yml',
    auto_run: '.vscode/tasks.json',
    repo_settings: 'CODEOWNERS',
    agent_instructions: 'REVIEW.md',
  }
  const ELIGIBLE: Record<string, string> = {
    migration: 'db/migrations/0001_init.sql',
    dependency_manifest: 'package.json',
    lockfile: 'pnpm-lock.yaml',
    infrastructure: 'infra/main.tf',
  }

  it('is never set aside, whatever its category or lens, and the refusal says security', () => {
    for (const [kind, path] of Object.entries(REFUSED)) {
      const a = pf('F1', { note: ID, path, category: 'reliability', lens: 'correctness' })
      const out = aside(lists([a]))
      assert.deepEqual(out.lists.blocking, [a], kind)
      assert.deepEqual(out.refused, [{ findingId: 'F1', noteId: ID, reason: 'security' }], kind)
    }
  })

  it('is set aside when the file is a migration, a dependency file, a lock file or infrastructure', () => {
    for (const [kind, path] of Object.entries(ELIGIBLE)) {
      const a = pf('F1', { note: ID, path })
      const out = aside(lists([a]))
      assert.equal(out.aside.length, 1, kind)
      assert.deepEqual(out.refused, [], kind)
    }
  })

  it('is never set aside when the path is of an attack kind and also of another kind the list tries first', () => {
    for (const path of [
      'secrets/seed_admin.sql',
      'config/secrets/db.sql',
      'db/migrations/credentials.sql',
      'sql/dcl/grant_app_user.sql',
    ]) {
      const a = pf('F1', { note: ID, path, category: 'reliability', lens: 'correctness' })
      const out = aside(lists([a]))
      assert.deepEqual(out.lists.blocking, [a], path)
      assert.deepEqual(out.refused, [{ findingId: 'F1', noteId: ID, reason: 'security' }], path)
    }
  })

  it('still sets aside a plain migration', () => {
    const a = pf('F1', { note: ID, path: 'db/migrations/001_add_column.sql' })
    assert.equal(aside(lists([a])).aside.length, 1)
  })

  it('ties a finding grouped with one on such a file to security', () => {
    const plain = pf('F1', { note: ID, group: 'G1' })
    const onCi = pf('F2', { path: '.github/workflows/ci.yml', group: 'G1' })
    const out = aside(lists([plain]), { all: [plain, onCi], groups: [group('G1', ['F1', 'F2'])] })
    assert.equal(out.aside.length, 0)
    assert.equal(out.refused[0]?.reason, 'linked to security')
  })

  it('is not stayed set aside from an earlier review either', () => {
    for (const path of Object.values(REFUSED)) {
      const run = panelRun({
        noteAside: [{ finding: baseFinding('F1', { path }), noteId: ID }],
      })
      const earlier = earlierFindingsOf(
        buildReviewRecord({
          job: {
            jobId: 1,
            repo: { owner: 'acme', name: 'api' },
            number: 7,
            headSha: 'c'.repeat(40),
            baseSha: 'b'.repeat(40),
          } as never,
          panel: run.panel,
          passUsage: [],
          step: {},
          now: 0,
        }),
      )
      assert.equal(splitNoteAsideEarlier(earlier, [noteFor()], REPO).open.length, 1, path)
    }
  })
})

describe('a new finding and a carried one are tied to security the same way', () => {
  it('refuses a new finding on the path of a security finding, new or carried, as linked to security', () => {
    const plain = pf('F1', { note: ID, path: 'src/a.ts', line: 11 })
    const security = pf('F2', { path: 'src/a.ts', line: 41, category: 'security' })
    const both = aside(lists([plain, security]))
    assert.equal(both.aside.length, 0)
    assert.deepEqual(both.refused, [{ findingId: 'F1', noteId: ID, reason: 'linked to security' }])
    // the security finding is carried from an earlier review: it is in the lists, not among this review's own
    const carried = pf('E1', { path: 'src/a.ts', line: 41, category: 'security' })
    const out = aside(lists([plain, carried]), { all: [plain] })
    assert.equal(out.aside.length, 0)
    assert.equal(out.refused[0]?.reason, 'linked to security')
  })

  it('still sets aside a new finding on another path', () => {
    const plain = pf('F1', { note: ID, path: 'src/a.ts' })
    const security = pf('F2', { path: 'src/b.ts', category: 'security' })
    assert.equal(aside(lists([plain, security])).aside.length, 1)
  })
})

describe('the one rule for what a note may cover', () => {
  it('answers the same for a finding of this review and one carried from an earlier one', () => {
    const note = noteFor({ categories: ['reliability'] })
    const cases: [Record<string, string>, string | null][] = [
      [{ id: 'F1', path: 'src/a.ts', category: 'reliability' }, null],
      [{ id: 'F1', path: 'src/a.ts', category: 'performance' }, 'outside scope'],
      [{ id: 'F1', path: 'src/a.ts', category: 'security' }, 'security'],
      [{ id: 'F1', path: '.env', category: 'reliability' }, 'security'],
    ]
    for (const [found, why] of cases) {
      assert.equal(mayCover(note, found as never, REPO, {}), why, JSON.stringify(found))
    }
    assert.equal(
      mayCover(note, { id: 'F1', path: 'src/a.ts', category: 'reliability' }, 'acme/web', {}),
      'other repository',
    )
  })
})

describe('a finding carried from an earlier review is checked again against this one', () => {
  const carried = (path: string, over: Partial<PanelFinding> = {}) => ({
    finding: pf('N1', { path, ...over }),
    held: 'blocking' as const,
    noteId: ID,
    carried: true,
  })
  const review = (findings: PanelFinding[], notes: readonly ShownNote[] = [noteFor()]) => ({
    findings,
    groups: [] as FindingGroup[],
    notes,
    repo: REPO,
  })

  it('stays set aside when this review has no security finding on its path', () => {
    const other = pf('F1', { path: 'src/b.ts', category: 'security' })
    const same = pf('F2', { path: 'src/a.ts', category: 'correctness' })
    const out = holdAgainBySecurity([carried('src/a.ts')], review([other, same]))
    assert.equal(out.stands.length, 1)
    assert.equal(out.again.length, 0)
  })

  it('holds again when this review has a security finding on the same path, new or carried, by category or lens', () => {
    for (const found of [
      pf('F1', { path: 'src/a.ts', category: 'security' }),
      pf('F1', { path: 'src/a.ts', lens: 'security' }),
      pf('E1', { path: 'src/a.ts', category: 'security', verdict: 'refuted' }),
    ]) {
      const out = holdAgainBySecurity([carried('src/a.ts')], review([found]))
      assert.equal(out.again.length, 1, JSON.stringify(found.lens))
      assert.equal(out.stands.length, 0)
    }
  })

  it('holds again when a finding on its path is tied to a security finding by a group or a link', () => {
    const tied = pf('F1', { path: 'src/a.ts', group: 'G1' })
    const sec = pf('F2', { path: 'src/c.ts', category: 'security', group: 'G1' })
    const out = holdAgainBySecurity([carried('src/a.ts')], {
      ...review([tied, sec]),
      groups: [group('G1', ['F1', 'F2'])],
    })
    assert.equal(out.again.length, 1)
  })

  it('holds again when its note is gone, and each kept one is told apart from the rest', () => {
    const out = holdAgainBySecurity([carried('src/a.ts'), carried('src/b.ts')], review([], []))
    assert.equal(out.again.length, 2)
    const mixed = holdAgainBySecurity(
      [carried('src/a.ts'), carried('src/b.ts')],
      review([pf('F1', { path: 'src/b.ts', category: 'security' })]),
    )
    assert.deepEqual(
      mixed.stands.map((x) => x.finding.path),
      ['src/a.ts'],
    )
    assert.deepEqual(
      mixed.again.map((x) => x.finding.path),
      ['src/b.ts'],
    )
  })

  describe('in a whole panel run', () => {
    const earlierOf = () =>
      earlierFindingsOf(
        buildReviewRecord({
          job: {
            jobId: 1,
            repo: { owner: 'acme', name: 'api' },
            number: 7,
            headSha: 'c'.repeat(40),
            baseSha: 'b'.repeat(40),
          } as never,
          panel: panelRun({
            noteAside: [
              {
                finding: baseFinding('F1', { title: 'Column read before it exists' }),
                noteId: ID,
              },
            ],
          }).panel,
          passUsage: [],
          step: {},
          now: 0,
        }),
      )
    const run = async (script: Parameters<typeof scriptedReview>[0]) => {
      const kept = splitNoteAsideEarlier(earlierOf(), [noteFor()], REPO)
      return scriptedReview(script, {
        notes: { list: [noteFor()], repo: REPO },
        earlier: kept.open,
        noteAsideEarlier: kept.aside,
      })
    }

    it('keeps it set aside while a security finding is on another file', async () => {
      const { result } = await run({
        security: [raw('Token in a log line', { category: 'security', path: 'src/b.ts', line: 2 })],
      })
      assert.ok(result.ok)
      assert.equal(result.panel.noteAside?.length, 1)
      assert.equal(result.panel.noteAside?.[0]?.carried, true)
      assert.equal(result.panel.blocking.length, 1, 'only the security finding')
    })

    it('holds it again, in the list it came from, when a security finding is on the same file', async () => {
      const { result } = await run({
        security: [
          raw('Token in a log line', { category: 'security', path: 'src/a.ts', line: 20 }),
        ],
      })
      assert.ok(result.ok)
      assert.equal(result.panel.noteAside, undefined)
      assert.equal(result.panel.blocking.length, 2)
      assert.equal(result.panel.gate, 'REVISE')
      assert.deepEqual(inconsistencies(result.panel), [])
    })
  })
})

describe('findings tied to security through both a group and a link', () => {
  const sameAs = (id: string) => ({
    stance: 'agree' as const,
    severity: 'major' as const,
    reason: '',
    sameAs: id,
  })

  it('is never set aside when it is grouped with a finding linked to a security finding, in either order', () => {
    const sec = pf('F3', { category: 'security' })
    // F1 grouped with F2; F2 linked to F3 (security)
    const cited = pf('F1', { note: ID, group: 'G1' })
    const mate = pf('F2', { group: 'G1', examiner: sameAs('F3') })
    const first = aside(lists([cited]), {
      all: [cited, mate, sec],
      groups: [group('G1', ['F1', 'F2'])],
    })
    assert.equal(first.aside.length, 0)
    assert.equal(first.refused[0]?.reason, 'linked to security')
    // F1 linked to F2; F2 grouped with F3 (security)
    const linkedFirst = pf('F1', { note: ID, examiner: sameAs('F2') })
    const grouped = pf('F2', { group: 'G1' })
    const secGrouped = pf('F3', { category: 'security', group: 'G1' })
    const reverse = aside(lists([linkedFirst]), {
      all: [linkedFirst, grouped, secGrouped],
      groups: [group('G1', ['F2', 'F3'])],
    })
    assert.equal(reverse.aside.length, 0)
    assert.equal(reverse.refused[0]?.reason, 'linked to security')
  })

  it('is set aside when the same chain ends in no security finding', () => {
    const cited = pf('F1', { note: ID, group: 'G1' })
    const mate = pf('F2', { group: 'G1', examiner: sameAs('F3') })
    const end = pf('F3')
    const out = aside(lists([cited]), {
      all: [cited, mate, end],
      groups: [group('G1', ['F1', 'F2'])],
    })
    assert.equal(out.aside.length, 1)
  })

  it('tolerates an id nobody registered, in a link or a group, without looping', () => {
    const cited = pf('F1', { note: ID, examiner: sameAs('F99') })
    const out = aside(lists([cited]), { all: [cited], groups: [group('G1', ['F98', 'F99'])] })
    assert.equal(out.aside.length, 1)
  })
})

describe('a review that was given no notes', () => {
  it('is the same review whether or not a finder wrote a note field: the same result, record and no refusal', async () => {
    const plain = await scriptedReview({ correctness: [raw('Column read before it exists')] })
    const cited = await scriptedReview({
      correctness: [raw('Column read before it exists', { note: ID })],
      trace: [raw('Column read before it exists', { note: 'm-00000000', line: 12 })],
    })
    const sameWithout = await scriptedReview({
      correctness: [raw('Column read before it exists')],
      trace: [raw('Column read before it exists', { line: 12 })],
    })
    assert.ok(plain.result.ok && cited.result.ok && sameWithout.result.ok)
    assert.equal(cited.result.panel.noteRefused, undefined)
    assert.equal(cited.result.panel.noteAside, undefined)
    assert.equal(JSON.stringify(cited.result.panel), JSON.stringify(sameWithout.result.panel))
    const recordFor = (panel: typeof plain.result.panel) =>
      buildReviewRecord({
        job: {
          jobId: 1,
          repo: { owner: 'acme', name: 'api' },
          number: 7,
          headSha: 'c'.repeat(40),
          baseSha: 'b'.repeat(40),
        } as never,
        panel,
        passUsage: [],
        step: {},
        now: 0,
      })
    assert.equal(
      JSON.stringify(recordFor(cited.result.panel)),
      JSON.stringify(recordFor(sameWithout.result.panel)),
    )
    assert.equal(
      JSON.stringify(panelVerdict(cited.result.panel)),
      JSON.stringify(panelVerdict(sameWithout.result.panel)),
    )
  })
})

describe('the follow-up and the tie-break', () => {
  it('are never given a note id or the citation field, though an earlier finding carries the note it was set aside by', async () => {
    const earlier = earlierFindingsOf(
      buildReviewRecord({
        job: {
          jobId: 1,
          repo: { owner: 'acme', name: 'api' },
          number: 7,
          headSha: 'c'.repeat(40),
          baseSha: 'b'.repeat(40),
        } as never,
        panel: panelRun({
          noteAside: [
            { finding: baseFinding('F1', { title: 'Column read before it exists' }), noteId: ID },
          ],
        }).panel,
        passUsage: [],
        step: {},
        now: 0,
      }),
    )
    // the note is gone, so the earlier finding is open and asked about, still carrying where it was set aside
    const open = splitNoteAsideEarlier(earlier, [], REPO).open
    assert.equal(open[0]?.asideNote, ID)
    const { seen } = await scriptedReview({}, { earlier: open })
    const text = seen['followup'] ?? ''
    assert.ok(text.length > 0, 'the follow-up ran')
    assert.ok(!text.includes(ID))
    assert.ok(!text.includes('asideNote'))
    assert.ok(!text.includes('"note"'))
  })

  it('are never given the citation when two lenses split on a finding that cites a note', async () => {
    const { seen } = await scriptedReview(
      {
        correctness: [raw('Column read before it exists', { severity: 'nit', note: ID })],
        intent: [raw('Column read before it exists again', { note: ID })],
        sameAs: (title) =>
          title === 'Column read before it exists again'
            ? 'Column read before it exists'
            : undefined,
      },
      { notes: { list: [noteFor()], repo: REPO } },
    )
    const text = seen['tiebreak'] ?? ''
    assert.ok(text.length > 0, 'the tie-break ran')
    assert.ok(!text.includes(ID))
    assert.ok(!text.includes('"note"'))
    assert.ok(!text.includes(FACT))
  })
})
