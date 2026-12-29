// One review, one set of numbers: the pull request page, the owner's notice and the posted Comment are made from the same
// fold, so a finding the examiner linked to another is counted once and an unsure one is a question.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { pullDetail } from '../../src/core/pullDetail.js'
import { buildReviewRecord } from '../../src/core/keptReview.js'
import { postedView } from '../../src/core/postedFindings.js'
import type { PanelResult } from '../../src/core/panelResult.js'
import { reviewLine } from '../../src/core/pullStory.js'
import { keyOfKept } from '../../src/core/earlierFindings.js'
import type { KeptFinding, StoredDismissal } from '../../src/core/watch-ports.js'
import { finding } from '../findingFixtures.js'
import { build, outcomeOf } from '../publishStepRig.js'

const withLens = (f: ReturnType<typeof finding>, lens: 'trace' | 'security' | 'correctness') => ({
  ...f,
  source: { pass: 'reviewer' as const, lens },
})

/** Two majors the examiner called one problem, a minor, a nit, and a major the verifier was unsure about. */
function panel(): PanelResult {
  const made = outcomeOf({
    kept: [
      withLens(finding('F1', { severity: 'major', line: 11 }), 'trace'),
      withLens(finding('F2', { severity: 'major', line: 40, path: 'src/b.ts' }), 'security'),
      finding('F3', { severity: 'minor', line: 50 }),
      finding('F4', { severity: 'nit', line: 60 }),
    ],
    agreed: [finding('F5', { severity: 'major', line: 70 })],
  }).panel
  const two = [...made.blocking, ...made.nits].find((f) => f.id === 'F2')
  assert.ok(two)
  two.examiner = { stance: 'agree', severity: 'major', reason: '', sameAs: 'F1' }
  return made
}

const recordOf = (made: PanelResult, kind: 'comment' | 'draft') =>
  buildReviewRecord({
    job: {
      jobId: 1,
      repo: { owner: 'acme', name: 'api' },
      number: 7,
      headSha: 'a'.repeat(40),
      baseSha: 'b'.repeat(40),
      baseRef: 'main',
      title: 't',
      author: 's',
      via: 'user',
      asked: 0,
      defaultBranch: 'main',
    },
    panel: made,
    passUsage: [],
    step: {
      outcome: {
        kind: kind === 'comment' ? 'posted' : 'draft',
        reviewId: 1,
        postedHead: 'a'.repeat(40),
        repositoryId: '1',
      },
      draftText: 'x',
    },
    now: 1,
  })

/** The titles a posted review numbers as what to do before merging, in order, and the findings its comments on lines are about. */
function written(call: { body: string; comments: readonly { body: string }[] }) {
  return {
    title: call.body.split('\n')[0],
    toFix: [...call.body.matchAll(/^\d+\. (title \w+): /gm)].map((m) => m[1]),
    onLines: call.comments.map((c) => /title (F\d+)/.exec(c.body)?.[1]).sort(),
  }
}

describe('the write-up of a review', () => {
  it("gives the page, the owner's notice and the posted Comment the same numbers", async () => {
    const made = panel()
    const t = build({ outcome: { ...outcomeOf(), panel: made } })
    const step = await t.step()
    const call = t.w.created()[0] ?? t.w.commented()[0]
    assert.ok(call)

    const notified = step.notification?.counts ?? {}
    const detail = pullDetail({ record: recordOf(made, 'comment'), usage: [] })
    assert.ok(detail)

    // the notice: one major (the linked pair), one minor, one nit, one question
    assert.deepEqual(notified, { major: 1, minor: 1, nit: 1, question: 1 })
    assert.deepEqual(detail.counts, notified)
    // the major pair once and the minor to fix, the unsure one to answer first (it has no comment), the nit on its
    // line alone
    assert.deepEqual(written(call), {
      title: '### 🛠️ Two fixes and one question before this merges',
      toFix: ['title F1', 'title F3', 'title F5'],
      onLines: ['F1', 'F3', 'F4'],
    })
    assert.match(call.body, /\*\*❓ To answer before merging\*\*[^]*\n3\. title F5: /)
    assert.doesNotMatch(call.body, /title F2/)
    assert.equal(reviewLine(detail, false, null).includes('Posted a Comment with 4 findings'), true)
  })

  it('lists the linked pair once, with where the other points, and the unsure one as a question', () => {
    const detail = pullDetail({ record: recordOf(panel(), 'comment'), usage: [] })
    assert.ok(detail)
    const by = Object.fromEntries(detail.findings.map((f) => [f.id, f]))
    assert.equal(by['F1']?.posted, 'listed')
    assert.deepEqual(by['F1']?.alsoAt, [{ file: 'src/b.ts', line: 40 }])
    assert.equal(by['F2']?.posted, 'folded')
    assert.equal(by['F2']?.foldedInto, 'F1')
    assert.equal(by['F5']?.posted, 'question')
    assert.equal(by['F5']?.postedSeverity, 'question')
    assert.equal(
      detail.findings.filter((f) => f.posted === 'listed' || f.posted === 'question').length,
      4,
    )
  })

  it('keeps a question out of a set with a finding that stands, in either direction', () => {
    const f = (id: string, severity: string, kept: boolean, sameAs?: string): KeptFinding =>
      ({
        id,
        severity,
        category: 'correctness',
        file: 'a.ts',
        line: 1,
        endLine: null,
        text: `${id}\nbody`,
        kept,
        lens: 'correctness',
        verdict: kept ? 'confirmed' : 'unsure',
        ...(sameAs === undefined ? {} : { sameAs }),
      }) as KeptFinding
    for (const list of [
      [f('F1', 'minor', true), f('F2', 'major', false, 'F1')],
      [f('F1', 'minor', true, 'F2'), f('F2', 'major', false)],
    ]) {
      const view = postedView(list, 'comment')
      assert.deepEqual(view.counts, { minor: 1, question: 1 })
      assert.equal(view.byId.get('F1')?.role, 'listed')
      assert.equal(view.byId.get('F2')?.role, 'question')
    }
  })

  it('lists the highest severity of a linked set and folds the lower one into it', () => {
    const f = (id: string, severity: string, sameAs?: string): KeptFinding =>
      ({
        id,
        severity,
        category: 'correctness',
        file: 'a.ts',
        line: 1,
        endLine: null,
        text: `${id}\nbody`,
        kept: true,
        lens: 'correctness',
        verdict: 'confirmed',
        ...(sameAs === undefined ? {} : { sameAs }),
      }) as KeptFinding
    const view = postedView([f('F1', 'minor'), f('F2', 'blocker', 'F1')], 'comment')
    assert.deepEqual(view.counts, { blocker: 1 })
    assert.equal(view.byId.get('F2')?.role, 'listed')
    assert.equal(view.byId.get('F1')?.foldedInto, 'F2')
  })

  it('counts every kept finding apart when the repository turns folding off', () => {
    const detail = pullDetail({
      record: recordOf(panel(), 'comment'),
      usage: [],
      foldDuplicates: false,
    })
    assert.ok(detail)
    assert.equal(detail.counts['major'], 2)
  })

  it('counts by the fold setting the review was written with, not the one in force now', () => {
    const rec = recordOf(panel(), 'comment')
    rec.coverage.foldDuplicates = false
    assert.equal(pullDetail({ record: rec, usage: [], foldDuplicates: true })?.counts['major'], 2)
    delete rec.coverage.foldDuplicates
    assert.equal(pullDetail({ record: rec, usage: [], foldDuplicates: true })?.counts['major'], 1)
    assert.equal(pullDetail({ record: rec, usage: [], foldDuplicates: false })?.counts['major'], 2)
  })

  describe('a finding the owner dismissed', () => {
    /** F1 major and F3 minor stand; F9 major was dismissed (it held the approval). */
    function dismissedPanel(): PanelResult {
      const made = outcomeOf({
        kept: [
          finding('F1', { severity: 'major', line: 11 }),
          finding('F3', { severity: 'minor', line: 50 }),
        ],
      }).panel
      const first = made.blocking[0]
      assert.ok(first)
      const gone = { ...first, id: 'F9', path: 'src/z.ts', line: 90, severity: 'major' as const }
      made.dismissed = [{ finding: gone, held: 'blocking', at: 1_700_000_000_000 }]
      return made
    }

    it('is in no count: the page, the notice and the written review all say 1 major and 1 minor', async () => {
      const made = dismissedPanel()
      const t = build({ outcome: { ...outcomeOf(), panel: made } })
      const step = await t.step()
      const call = t.w.created()[0] ?? t.w.commented()[0]
      assert.ok(call)
      assert.deepEqual(written(call), {
        title: '### 🛠️ Two fixes before this merges',
        toFix: ['title F1', 'title F3'],
        onLines: ['F1', 'F3'],
      })
      assert.match(call.body, /^Set aside by you: 1\.$/m)
      assert.deepEqual(step.notification?.counts, { major: 1, minor: 1 })

      const detail = pullDetail({ record: recordOf(made, 'comment'), usage: [] })
      assert.ok(detail)
      assert.deepEqual(detail.counts, { major: 1, minor: 1 })
      assert.equal(
        reviewLine(detail, false, null).includes('Posted a Comment with 2 findings'),
        true,
      )
      const card = detail.findings.find((f) => f.id === 'F9')
      assert.equal(card?.posted, 'dismissed')
    })

    it('is not a blocker the page says the approval waits for', () => {
      const made = dismissedPanel()
      const gone = made.dismissed?.[0]
      assert.ok(gone)
      gone.finding.severity = 'blocker'
      const detail = pullDetail({ record: recordOf(made, 'comment'), usage: [] })
      assert.ok(detail)
      assert.equal(reviewLine(detail, false, null).includes('blocker'), false)
    })

    it('is found in a record made before the mark, by the pull request dismissals', () => {
      const record = recordOf(dismissedPanel(), 'comment')
      // an older record: the finding is kept and carries no mark
      record.findings = record.findings.map((f) => {
        const old: Partial<KeptFinding> = { ...f }
        delete old.dismissed
        return old as KeptFinding
      })
      const nine = record.findings.find((f) => f.id === 'F9')
      assert.ok(nine)
      const dismissal = (over: Partial<StoredDismissal>): StoredDismissal => ({
        fingerprint: keyOfKept(nine),
        title: 'title F9',
        reason: 'fine',
        severity: 'major',
        security: false,
        headSha: 'a'.repeat(40),
        dismissedAt: record.createdAt - 1,
        revokedAt: null,
        ...over,
      })
      const countsWith = (dismissals: StoredDismissal[]) =>
        pullDetail({ record, usage: [], dismissals })?.counts
      assert.deepEqual(countsWith([dismissal({})]), { major: 1, minor: 1 })
      // no dismissal, one made after the review, and one undone before it: the finding was listed
      assert.deepEqual(countsWith([]), { major: 2, minor: 1 })
      assert.deepEqual(countsWith([dismissal({ dismissedAt: record.createdAt + 1 })]), {
        major: 2,
        minor: 1,
      })
      assert.deepEqual(countsWith([dismissal({ revokedAt: record.createdAt - 1 })]), {
        major: 2,
        minor: 1,
      })
      // a dismissal of a lower severity does not reach it
      assert.deepEqual(countsWith([dismissal({ severity: 'minor' })]), { major: 2, minor: 1 })
    })
  })
})
