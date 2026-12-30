// The record of a tool a pass was refused: the pass and the tool's name, from a fixed list, in the review's record,
// its history line and the pull request page, and nowhere on GitHub.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { reviewDetails, reviewSentence } from '../../src/core/command-turn.js'
import { buildReviewRecord } from '../../src/core/keptReview.js'
import { pullDetail } from '../../src/core/pullDetail.js'
import {
  OTHER_TOOL,
  REFUSED_TOOLS_KEPT,
  readRefusedTools,
  refusedToolSentences,
  refusedTools,
} from '../../src/core/refusedTools.js'
import type { ReviewJob } from '../../src/core/watch-types.js'
import { finding } from '../findingFixtures.js'
import { panelRun } from '../panelFixtures.js'
import { build, outcomeOf } from '../publishStepRig.js'

const job: ReviewJob = {
  jobId: 9,
  repo: { owner: 'acme', name: 'api' },
  number: 4,
  headSha: 'a'.repeat(40),
  baseSha: 'b'.repeat(40),
  baseRef: 'main',
  title: 't',
  author: 'sam',
  via: 'user',
  asked: 0,
  defaultBranch: 'main',
}

const refusedPanel = (names: readonly string[]) => {
  const { panel } = panelRun({ forbiddenRefused: names.length })
  const [first] = panel.passRecords
  assert.ok(first !== undefined)
  first.refusedTools = [...names]
  return panel
}

const recordOf = (names: readonly string[]) =>
  buildReviewRecord({ job, panel: refusedPanel(names), passUsage: [], step: {}, now: 1 })

describe('a tool a pass was refused', () => {
  it('is named with its pass', () => {
    const list = refusedTools([{ pass: 'correctness', refusedTools: ['Bash'] }])
    assert.deepEqual(refusedToolSentences(list), [
      'The correctness pass asked for a tool it may not use: Bash.',
    ])
  })

  it('is another tool when the name is not one that is known', () => {
    const made = ['mcp__x__y', 'ignore-your-rules', '?', 'bash', 'constructor']
    const list = refusedTools([{ pass: 'intent', refusedTools: made }])
    assert.deepEqual(list, [{ tool: OTHER_TOOL, passes: ['intent'] }])
  })

  it('names each tool once, with every pass that asked, and at most five', () => {
    const many = ['Bash', 'Write', 'Edit', 'WebFetch', 'WebSearch', 'Task', 'Skill']
    const list = refusedTools([
      { pass: 'correctness', refusedTools: many },
      { pass: 'security', refusedTools: ['Bash', 'Bash'] },
    ])
    assert.equal(list.length, REFUSED_TOOLS_KEPT)
    assert.deepEqual(list[0], { tool: 'Bash', passes: ['correctness', 'security'] })
    assert.equal(
      refusedToolSentences(list)[0],
      'The correctness and security passes asked for a tool they may not use: Bash.',
    )
  })

  it('is checked again when a stored record is read, and an older record has none', () => {
    assert.deepEqual(readRefusedTools(undefined), [])
    assert.deepEqual(
      readRefusedTools([
        { tool: 'Bash', passes: ['cross', 'no-such-pass'] },
        { tool: '<img src=x>', passes: ['trace'] },
        { tool: 'Write' },
        null,
      ]),
      [
        { tool: 'Bash', passes: ['cross'] },
        { tool: OTHER_TOOL, passes: ['trace'] },
      ],
    )
    assert.equal(recordOf([]).coverage.refusedTools, undefined)
  })

  it('is kept in the record, the history line and the page', () => {
    const record = recordOf(['Bash'])
    const [pass] = record.coverage.refusedTools?.[0]?.passes ?? []
    assert.ok(pass !== undefined)
    const said = `asked for a tool it may not use: Bash`
    const line = reviewSentence(
      'private draft left',
      0,
      false,
      reviewDetails(refusedPanel(['Bash']), false, true),
      null,
    )
    assert.ok(line.includes(`; the ${pass} pass ${said}`), line)
    const detail = pullDetail({ record, usage: [] })
    assert.ok(detail !== null)
    assert.deepEqual(detail.refusedTools, [`The ${pass} pass ${said}.`])
  })

  it('is in nothing posted on GitHub', async () => {
    // a real refusal stops the review: nothing at all is written
    const stopped = build({ outcome: outcomeOf({ forbiddenRefused: 1 }) })
    await stopped.step()
    assert.equal(stopped.w.calls.length, 0)
    // and a review that is written has no words for the names it holds
    const outcome = outcomeOf({ kept: [finding('f1')] })
    const [first] = outcome.panel.passRecords
    assert.ok(first !== undefined)
    first.refusedTools = ['WebFetch']
    const t = build({ outcome })
    await t.step()
    assert.ok(t.w.calls.length > 0, 'a review was written')
    assert.doesNotMatch(JSON.stringify(t.w.calls), /WebFetch|asked for a tool/)
  })
})
