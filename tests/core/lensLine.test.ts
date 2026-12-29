import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { resolveConfig, describeSettings } from '../../src/core/config.js'
import { namesLine, whyLine } from '../../src/core/lensLine.js'

const shown = (text: string): string => `\`${text}\``
const quiet = { riskKinds: [], opened: false }
const usual = ['correctness', 'intent', 'security']

describe('the footer’s line about the passes', () => {
  it('an ordinary review: everything that always runs shares one (always)', () => {
    assert.equal(whyLine(usual, quiet, shown), 'Lenses: correctness, intent, security (always).')
    assert.equal(
      whyLine(['trace', ...usual], quiet, shown),
      'Lenses: trace, correctness, intent, security (always).',
    )
    assert.equal(whyLine([], quiet, shown), 'Lenses: none.')
  })

  it('says why scrutiny, a tie-break and the second trace ran', () => {
    assert.equal(
      whyLine(
        [...usual, 'scrutiny', 'tiebreak', 'deep-trace'],
        { riskKinds: ['ci', 'lockfile', 'lockfile'], opened: false },
        shown,
      ),
      'Lenses: correctness, intent, security (always); scrutiny (a CI file and a lockfile changed); tie-break (two passes disagreed); second trace (before an approval).',
    )
    assert.equal(
      whyLine(['scrutiny'], { riskKinds: ['migration', 'secrets', 'ci'], opened: false }, shown),
      'Lenses: scrutiny (a CI file, a migration and a secrets file changed).',
    )
    assert.equal(
      whyLine(['scrutiny'], quiet, shown),
      'Lenses: scrutiny (a file on the risk list changed).',
    )
  })

  it('a big pull request of only documents or data: security ran for the risky file, not always', () => {
    const facts = { riskKinds: ['agent_instructions' as const], opened: false }
    assert.equal(
      whyLine(['intent', 'security', 'lighter'], facts, shown),
      'Lenses: intent (always); security (an agent instructions file changed); tests and documents, lighter (a big pull request).',
    )
    // no risky file is on record: nothing is claimed about one
    assert.equal(
      whyLine(['intent', 'security'], quiet, shown),
      'Lenses: intent, security (always).',
    )
  })

  it('a follow-up, a top-up and the reading pass, each with its reason, a pass named once', () => {
    assert.equal(
      whyLine(
        [...usual, 'followup', 'top-up', 'tiebreak', 'tiebreak', 'deep-trace'],
        { riskKinds: [], opened: true },
        shown,
      ),
      'Lenses: correctness, intent, security (always); follow-up (an earlier review left findings to check); top-up (files were still unread); tie-break (two passes disagreed); reading (documents or tests were still unopened); second trace (before an approval).',
    )
  })

  it('a big review names its parts, and a name it does not know goes through the escaping', () => {
    assert.equal(
      whyLine(['correctness', 'lighter', 'skimmed', 'across', 'odd'], quiet, shown),
      'Lenses: correctness (always); tests and documents, lighter (a big pull request); recorded data, samples (a big pull request); across the parts (a big pull request); `odd`.',
    )
  })

  it('names is the line as it was', () => {
    assert.equal(
      namesLine(['correctness', 'lighter'], shown),
      'Lenses that ran: `correctness`, `tests and documents, lighter`.',
    )
    assert.equal(namesLine([], shown), 'Lenses that ran: none.')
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

  it('says how many lists of the top-up did not finish', () => {
    const facts = { ...quiet, unfinishedLists: 2 }
    assert.equal(
      whyLine(['top-up'], facts, shown),
      'Lenses: top-up (files were still unread; 2 lists did not finish).',
    )
    assert.equal(
      namesLine(['correctness', 'top-up'], (name) => name, 1),
      'Lenses that ran: correctness, top-up (1 list did not finish).',
    )
  })
})
