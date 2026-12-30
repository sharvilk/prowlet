import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { fingerprintOf, earlierFindingsOf, forFollowup } from '../../src/core/earlierFindings.js'
import {
  holdingFindingsOf,
  findingsViewOf,
  shownFindings,
} from '../../src/core/findingDismissals.js'
import { LIMITS, validateFindings } from '../../src/core/findings.js'
import type { Finding } from '../../src/core/findings.js'
import { parseDiff } from '../../src/core/diffParse.js'
import { foldDuplicates } from '../../src/core/foldDuplicates.js'
import { buildReviewRecord } from '../../src/core/keptReview.js'
import { createNoteGuard } from '../../src/core/noteQuotes.js'
import { panelVerdict } from '../../src/core/panelVerdict.js'
import { pullDetail } from '../../src/core/pullDetail.js'
import {
  FINDING_SHAPE,
  crossPrompt,
  disprovePrompt,
  followupPrompt,
} from '../../src/core/prompts.js'
import { unrepeated } from '../../src/core/topUp.js'
import type { KeptFinding, NewReviewRecord } from '../../src/core/watch-ports.js'
import type { ReviewJob } from '../../src/core/watch-types.js'
import { SMALL_DIFF, finding, rawFinding } from '../findingFixtures.js'
import { panelRun } from '../panelFixtures.js'

const diff = parseDiff(SMALL_DIFF)
const source = { pass: 'reviewer', lens: 'correctness' } as const
const FIX = 'Check the count before dividing.'
const TOKEN = `ghp_${'aB3dE6gH9'.repeat(4)}`

/** The one finding read from a raw answer carrying this `fix`. */
function read(fix: unknown, over: Record<string, unknown> = {}): Finding {
  const done = validateFindings({ findings: [rawFinding('f1', { fix, ...over })] }, diff, source)
  assert.ok(done.ok, JSON.stringify(done))
  const [one] = done.value.findings
  assert.ok(one)
  assert.deepEqual(done.value.signals, one.signals)
  return one
}

describe('a finding’s fix, as it is read', () => {
  it('keeps one sentence, on one line, for a finding of any severity', () => {
    assert.equal(read(FIX).fix, FIX)
    assert.equal(read(FIX, { severity: 'nit' }).fix, FIX)
    assert.equal(read('Check the count\n\n  before dividing.').fix, FIX)
  })

  it('cleans it as the body is cleaned', () => {
    const cases = [
      'Ask @octo-org to look',
      '**Bold** [a link](https://evil.example/x) and <img src=x onerror=alert(1)>',
      '# Heading ![i](//evil.example/i.png) `code`',
    ]
    for (const text of cases) {
      const one = read(text, { body: text })
      assert.equal(one.fix, one.body, text)
      assert.doesNotMatch(one.fix ?? '', /evil\.example|<img/)
    }
  })

  it('replaces a secret, removes right-to-left characters, and counts both', () => {
    const secret = read(`Use ${TOKEN} here`)
    assert.doesNotMatch(secret.fix ?? '', /ghp_/)
    assert.match(secret.fix ?? '', /REDACTED/)
    assert.equal(secret.signals.secrets, 1)
    const hidden = read('Check ‮the count​.')
    assert.equal(hidden.fix, 'Check the count.')
    assert.equal(hidden.signals.hiddenChars, 2)
  })

  it('drops the field and keeps the finding when there is nothing to keep', () => {
    for (const value of [
      undefined,
      null,
      7,
      true,
      ['a', 'b'],
      { text: 'x' },
      '',
      '   \n ',
      '​‮',
      'x'.repeat(10_000),
      'x'.repeat(LIMITS.fix + 1),
    ]) {
      const one = read(value)
      assert.equal('fix' in one, false, JSON.stringify(value)?.slice(0, 40))
      assert.equal(one.body, 'body f1')
    }
    assert.equal(read('x'.repeat(LIMITS.fix)).fix?.length, LIMITS.fix)
  })

  it('holds the cap for what is kept, and still counts what cleaning removed', () => {
    const grown = read(`${TOKEN} ${'<'.repeat(LIMITS.fix - TOKEN.length - 1)}`)
    assert.equal('fix' in grown, false)
    assert.equal(grown.signals.secrets, 1)
  })

  it('loses a quoted note like the other texts', () => {
    const fact = 'the nightly import is allowed to be slow'
    const out = createNoteGuard([fact], [])([finding('f1', { fix: `Say ${fact}.` })])
    assert.doesNotMatch(out.findings[0]?.fix ?? '', /nightly import/)
    assert.equal(out.changed, 1)
  })
})

describe('the prompts and a fix', () => {
  const about = { title: 't', body: '', commitMessages: [], paths: ['src/a.ts'], diff: SMALL_DIFF }

  it('asks a finder for it, apart from the body', () => {
    assert.match(FINDING_SHAPE, /suggestion, fix, diagram and claim are optional/)
    assert.match(
      FINDING_SHAPE,
      /- fix \(optional\): one plain sentence, at most about 200 characters, that says what to change/,
    )
    assert.match(FINDING_SHAPE, /What to do about it goes into fix/)
  })

  it('shows it to the cross-examiner and the verifier beside the body, and no key without one', () => {
    for (const prompt of [crossPrompt, disprovePrompt]) {
      const shown = prompt(about, [finding('F1', { fix: FIX })])
      assert.match(shown, /"body": "body F1",\n\s+"fix": "Check the count before dividing\."/)
      assert.doesNotMatch(prompt(about, [finding('F1')]), /"fix":/)
    }
  })

  it('shows it to the follow-up check for an earlier finding, its parts and this review’s', () => {
    const one = { id: 'E1', severity: 'major', category: 'correctness', path: 'src/a.ts' } as const
    const shown = followupPrompt(
      about,
      [
        {
          ...one,
          title: 't',
          body: 'b',
          fix: 'first fix',
          also: [{ ...one, title: 'u', body: 'c', fix: 'second fix' }],
        },
      ],
      { found: [finding('f1', { fix: 'third fix' })] },
    )
    for (const fix of ['first fix', 'second fix', 'third fix']) {
      assert.ok(shown.includes(`"fix": "${fix}"`), fix)
    }
  })

  it('leaves the fix out with a body that is left out', () => {
    const big = finding('f1', { body: 'b'.repeat(70_000), fix: 'unseen fix' })
    const shown = followupPrompt(about, [], { found: [big] })
    assert.doesNotMatch(shown, /unseen fix/)
  })
})

const stored = (over: Partial<KeptFinding> = {}): KeptFinding => ({
  id: 'f1',
  severity: 'major',
  category: 'correctness',
  file: 'src/a.ts',
  line: 11,
  endLine: null,
  text: 'The loop skips the last row\nThe final page is never shown.',
  kept: true,
  lens: 'correctness',
  verdict: 'confirmed',
  ...over,
})

const record = (findings: KeptFinding[]): NewReviewRecord => ({
  jobId: 1,
  repo: 'acme/api',
  number: 1,
  headSha: 'a'.repeat(40),
  baseSha: 'b'.repeat(40),
  gate: 'REVISE',
  reasons: ['surviving_finding'],
  findingsText: '',
  findings,
  draftText: null,
  coverage: { readInFull: [], diffOnly: [], deleted: [], binary: [] },
  lenses: [],
  postedKind: 'nothing',
  reviewId: null,
  model: null,
  costUsd: null,
  costPartial: false,
  inputTokens: null,
  outputTokens: null,
  cacheReadTokens: null,
  cacheWriteTokens: null,
  createdAt: 1,
})

const job: ReviewJob = {
  jobId: 1,
  repo: { owner: 'acme', name: 'api' },
  number: 1,
  headSha: 'c'.repeat(40),
  baseSha: 'b'.repeat(40),
  baseRef: 'main',
  title: 't',
} as ReviewJob

describe('a fix in the review record', () => {
  const recordOf = (fix?: string) =>
    buildReviewRecord({
      job,
      panel: panelRun({ kept: [finding('f1', fix === undefined ? {} : { fix })] }).panel,
      step: {},
      passUsage: [],
      foldDuplicates: true,
      now: 5,
    } as unknown as Parameters<typeof buildReviewRecord>[0])

  it('is kept apart from the text, cleaned again, and said in the record’s plain text', () => {
    const kept = recordOf(`Drop ${TOKEN}`)
    assert.match(kept.findings[0]?.fix ?? '', /^Drop .*REDACTED/)
    assert.equal(kept.findings[0]?.text, recordOf().findings[0]?.text)
    assert.match(kept.findingsText, /\nWhat would fix it: Drop /)
    assert.equal('fix' in (recordOf().findings[0] ?? {}), false)
    assert.doesNotMatch(recordOf().findingsText, /What would fix it/)
  })

  it('reads a record with no fix as before', () => {
    const [earlier] = earlierFindingsOf(record([stored()]))
    assert.equal('fix' in (earlier ?? {}), false)
    assert.equal('fix' in (forFollowup(earlierFindingsOf(record([stored()])))[0] ?? {}), false)
    const view = findingsViewOf(record([stored()]), {}, [])
    assert.equal('fix' in (view?.holding[0] ?? {}), false)
    const detail = pullDetail({ record: record([stored()]), usage: [] })
    assert.equal('fix' in (detail?.findings[0] ?? {}), false)
    assert.doesNotMatch(detail?.forAuthor ?? '', /What would fix it/)
  })

  it('carries it to the next review, to the owner’s views and to the text for the author', () => {
    const kept = record([stored({ fix: 'Use &lt;= in the loop\\.' })])
    assert.equal(earlierFindingsOf(kept)[0]?.fix, 'Use &lt;= in the loop.')
    assert.equal(findingsViewOf(kept, {}, [])?.holding[0]?.fix, 'Use <= in the loop.')
    const detail = pullDetail({ record: kept, usage: [] })
    assert.equal(detail?.findings[0]?.fix, 'Use <= in the loop.')
    assert.match(detail?.forAuthor ?? '', /\n\n\*\*What would fix it:\*\* Use &lt;= in the loop\./)
  })

  it('ignores a stored fix that is not a short text', () => {
    for (const fix of [7, ['x'], 'x'.repeat(10_000)]) {
      const kept = record([stored({ fix: fix as string })])
      assert.equal('fix' in (earlierFindingsOf(kept)[0] ?? {}), false)
    }
  })

  it('takes only the kept one’s when two records of one finding are joined', () => {
    const lower = stored({ id: 'f2', severity: 'minor', fix: 'the folded one' })
    const [joined] = earlierFindingsOf(record([lower, stored()]))
    assert.equal(joined?.severity, 'major')
    assert.equal('fix' in (joined ?? {}), false)
    const [own] = earlierFindingsOf(record([lower, stored({ fix: 'the kept one' })]))
    assert.equal(own?.fix, 'the kept one')
  })
})

describe('a fix decides nothing', () => {
  const plain = finding('f1')
  const fixed = finding('f1', { fix: FIX })
  const stripped = (value: unknown): unknown =>
    JSON.parse(JSON.stringify(value, (key, v: unknown) => (key === 'fix' ? undefined : v)))

  it('is in no fingerprint and no comparison of two findings', () => {
    assert.equal(
      fingerprintOf(fixed.path, fixed.category, fixed.title),
      fingerprintOf(plain.path, plain.category, plain.title),
    )
    // other lines that only overlap, so the two are told apart by their words
    const other = finding('f2', {
      title: 'title f1',
      body: 'body f1',
      endLine: 12,
      fix: 'Something else.',
    })
    assert.deepEqual(unrepeated([other], [fixed]), [])
    assert.deepEqual(unrepeated([plain], [fixed]), [])
  })

  it('leaves the fold, the verdict and the holding findings as they were', () => {
    const verdictOf = (one: Finding) => panelVerdict(panelRun({ kept: [one] }).panel)
    assert.deepEqual(stripped(verdictOf(fixed)), stripped(verdictOf(plain)))
    const fold = (one: Finding) => {
      const both = panelVerdict(panelRun({ kept: [one, finding('f2', { line: 40 })] }).panel)
      assert.ok(both.ok)
      return foldDuplicates(both.findings, [['f1', 'f2']])
    }
    assert.ok(JSON.stringify(fold(fixed).folded).includes('f2'))
    assert.deepEqual(stripped(fold(fixed)), stripped(fold(plain)))
    const holds = (fix: Partial<KeptFinding>) =>
      holdingFindingsOf(record([stored(fix), stored({ id: 'f2', line: 40 })]), {}, [])
    assert.deepEqual(stripped(holds({ fix: FIX })), stripped(holds({})))
  })
})

describe('a title a page draws', () => {
  const kept = record([stored({ text: 'The field canceled\\_at is never read\nBody.' })])
  const view = findingsViewOf(kept, {}, [])
  const drawn = shownFindings(view)

  it('has no escaping backslash, and the record and the view keep theirs', () => {
    assert.equal(drawn?.holding[0]?.title, 'The field canceled_at is never read')
    assert.equal(view?.holding[0]?.title, 'The field canceled\\_at is never read')
    assert.equal(kept.findings[0]?.text.split('\n')[0], 'The field canceled\\_at is never read')
    assert.equal(
      pullDetail({ record: kept, usage: [] })?.findings[0]?.title,
      drawn?.holding[0]?.title,
    )
  })

  it('leaves the key a dismissal and a follow-up find the finding by', () => {
    const key = drawn?.holding[0]?.key ?? ''
    assert.equal(
      key,
      fingerprintOf('src/a.ts', 'correctness', 'The field canceled\\_at is never read'),
    )
    const [held] = holdingFindingsOf(kept, {}, [])
    assert.equal(held?.key, key)
    assert.equal(holdingFindingsOf(kept, {}, [])[0]?.title, view?.holding[0]?.title)
    assert.equal(earlierFindingsOf(kept).length, 1)
  })
})
