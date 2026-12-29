import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { resolveConfig, describeSettings } from '../../src/core/config.js'
import type { CleanedFinding } from '../../src/core/publisher.js'
import { writtenReview } from '../helpers/reviewBody.js'

const finding = (lens: string): CleanedFinding =>
  ({
    id: lens,
    title: 'A finding',
    severity: 'major' as const,
    path: 'src/app.ts',
    line: 1,
    endLine: null,
    body: 'What happens.',
    claim: 'logic' as const,
    source: { lens },
  }) as unknown as CleanedFinding

/** The footer's line about what was checked, and the About line that names the other passes. */
function said(
  facts: Parameters<typeof writtenReview>[0],
): [string | undefined, string | undefined] {
  const lines = writtenReview(facts).split('\n')
  return [
    lines.find((line) => line.startsWith('**Checked for**')),
    lines.find((line) => line.startsWith('Also ran:')),
  ]
}

const usual = ['correctness', 'intent', 'security']

describe('what a review says about the passes', () => {
  it('everything that always runs is named in plain words, with no reason', () => {
    assert.deepEqual(said({ lensesRan: ['trace', ...usual] }), [
      '**Checked for** bugs, broken flows, what the description promises and security: nothing found',
      undefined,
    ])
    assert.deepEqual(said({ lensesRan: [] }), [undefined, undefined])
  })

  it('names the kinds of risky file, and says why a tie-break and the second trace ran', () => {
    const [checked, also] = said({
      lensesRan: [...usual, 'scrutiny', 'tiebreak', 'deep-trace'],
      riskKinds: ['ci', 'lockfile', 'lockfile'],
    })
    assert.match(checked ?? '', /risky files \(a CI file and a lockfile\)/)
    assert.equal(
      also,
      'Also ran: tie-break (two passes disagreed); second trace (before an approval).',
    )
    assert.equal(
      said({ lensesRan: ['scrutiny'], riskKinds: ['migration', 'secrets', 'ci'] })[0],
      '**Checked for** risky files (a CI file, a migration and a secrets file): nothing found',
    )
    assert.equal(said({ lensesRan: ['scrutiny'] })[0], '**Checked for** risky files: nothing found')
  })

  it('a follow-up, a top-up and the reading pass, each with its reason, a pass named once', () => {
    const [, also] = said({
      lensesRan: [...usual, 'followup', 'top-up', 'tiebreak', 'tiebreak'],
      openedOnly: ['docs/a.md'],
    })
    assert.equal(
      also,
      'Also ran: follow-up (an earlier review left findings to check); top-up (files were still unread); tie-break (two passes disagreed); reading (documents or tests were still unopened).',
    )
  })

  it('a big review names its parts, and a name it does not know is written as code', () => {
    assert.equal(
      said({ lensesRan: ['correctness', 'lighter', 'skimmed', 'across', 'odd@name'] })[1],
      'Also ran: tests and documents, lighter (a big pull request); recorded data, samples (a big pull request); across the parts (a big pull request); `odd@name`.',
    )
  })

  it('says how many lists of the top-up did not finish', () => {
    assert.equal(
      said({ lensesRan: ['top-up'], unfinishedLists: 2 })[1],
      'Also ran: top-up (files were still unread; 2 lists did not finish or could not be read).',
    )
    assert.equal(
      said({ lensesRan: ['top-up'], unfinishedLists: 1 })[1],
      'Also ran: top-up (files were still unread; 1 list did not finish or could not be read).',
    )
  })

  it('with footer_style "names" the checks stay under the review and nothing is folded about it', () => {
    const body = writtenReview({
      footerStyle: 'names',
      lensesRan: ['correctness', 'top-up'],
      findings: { blocking: [finding('correctness')], questions: [], dropped: [], nits: [] },
    })
    assert.match(body, /^\*\*Checked for\*\* bugs \(1 found\)$/m)
    assert.doesNotMatch(body, /About this review|Also ran/)
  })

  it('[publishing] footer_style is read, refused when unknown, and shown only when changed', () => {
    const load = (value: string): ReturnType<typeof resolveConfig> =>
      resolveConfig(
        `[github]\naccount = "octo-owner"\n[publishing]\nfooter_style = ${value}\n`,
        'UTC',
      )
    for (const style of ['full', 'names', 'one_line']) {
      const read = load(`"${style}"`)
      assert.ok(read.ok)
      assert.equal(read.config.publishing.footerStyle, style)
      assert.deepEqual(
        describeSettings(read.config),
        style === 'full' ? [] : [`publishing.footer_style = "${style}"`],
      )
    }
    const bad = load('"short"')
    assert.ok(!bad.ok)
    assert.equal(bad.issues[0]?.key, 'publishing.footer_style')
    assert.equal(bad.issues[0]?.message, 'must be "full", "names" or "one_line"')
  })
})
