// The sentences written into the history: every fact of a review is in its line, and a row written by an earlier
// version is read as one written now.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { reviewDetails, reviewSentence } from '../../src/core/command-turn.js'
import {
  DECISION_WORDS,
  EARLIER_WITHDRAWN_LINES,
  WITHDRAWN_LINES,
  isWithdrawnLine,
} from '../../src/core/history.js'
import type { PanelResult } from '../../src/core/panelResult.js'
import { attemptSentence } from '../../src/core/usage.js'

const figures = { findings: 1, unfinished: 0 }
const everything = {
  lenses: [
    { lens: 'trace', ran: false, ...figures },
    { lens: 'tiebreak', ran: false, ...figures },
    { lens: 'deep-trace', ran: false, ...figures },
  ],
  deepTraceBudget: { setting: 'review_budget_usd', totalUsd: 4, leftUsd: 0.25 },
  earlier: {
    checked: {
      answeredFixed: 7,
      accepted: 4,
      noFileOpened: 2,
      nothingCited: 1,
      contradicted: 0,
      unchanged: 0,
      headUnread: 0,
    },
  },
  noteAside: [{ noteId: 'n4', carried: false }],
  noteRefused: [{}],
  repoMemory: {
    files: [
      { kind: 'readme', path: 'README.md', status: 'cut', leftOut: 54307 },
      { kind: 'agents', status: 'read', paragraphs: 1, rules: ['skip-files'] },
    ],
  },
  big: { shape: 'parts', byFolder: false, reused: 3 },
  passRecords: [],
} as unknown as PanelResult

describe('the history line of a review', () => {
  const line = reviewSentence(
    'comments posted; there are findings to answer',
    1234,
    false,
    reviewDetails(everything, true, true),
    6554354491,
  )

  it('says what happened and what became of it first, and the review’s id last', () => {
    assert.equal(line.split('; ')[0], 'reviewed, comments posted: 1,234 findings')
    assert.match(line, / \(review 6554354491\)$/)
  })

  it('loses no fact', () => {
    for (const fact of [
      'there are findings to answer',
      'the trace reading did not finish',
      'the tie-break reading did not finish',
      'the deeper second reading did not finish',
      '$0.25 left for it of `review_budget_usd` = $4',
      '4 of 7 earlier findings called fixed were accepted, 3 not accepted',
      '2 with no file opened',
      '1 with nothing cited',
      'set aside by your note (n4), so this review does not approve',
      '1 note citation was refused',
      'a finding repeated a part of one of your notes',
      'README.md cut at the size limit',
      '54,307 characters left out',
      'AGENTS: 1 paragraph left out by the safety scan (tells the reviewer a file or change needs no review)',
      'large pull request, planned as a change in several parts',
      '3 readings were reused from an earlier review of it',
    ]) {
      const found = fact.startsWith('README.md')
        ? line.includes('cut at the size limit: README.md')
        : line.includes(fact)
      assert.ok(found, `${fact}\n${line}`)
    }
  })

  it('has no word only PRowlet’s own code knows', () => {
    const use = attemptSentence(
      2,
      { passes: 23, outputTokens: 155_200, costUsd: 10.61, unreportedPasses: 0 } as never,
      ['correctness'],
      2,
    )
    for (const said of [line, use, ...Object.values(DECISION_WORDS)]) {
      assert.doesNotMatch(said, /\b(pass|passes|lens|lenses|job|claim(ed)?|re-review)\b/)
      assert.doesNotMatch(said, /attempt 1|API-equivalent|thrown away|skip-files|_[a-z]+\)/)
    }
    assert.equal(
      use,
      'used Claude on try 2: $10.61 at API prices; 23 readings; 155,200 output tokens; 2 lookups; the correctness reading was asked again',
    )
  })

  it('says a dry run posted nothing, and nothing to post when the publish step said nothing', () => {
    assert.equal(
      reviewSentence('would post comments; there are findings to answer', 1, true, '', null),
      'reviewed in a dry run, would post comments: 1 finding; there are findings to answer; nothing was posted',
    )
    assert.equal(reviewSentence('', 0, false, '', null), 'reviewed, nothing posted: no findings')
  })

  it('knows a taken-back approval by its row, whichever version wrote it', () => {
    for (const row of [...Object.values(WITHDRAWN_LINES), ...EARLIER_WITHDRAWN_LINES]) {
      assert.ok(isWithdrawnLine(row), row)
    }
    assert.equal(EARLIER_WITHDRAWN_LINES.length, Object.keys(WITHDRAWN_LINES).length)
    assert.equal(isWithdrawnLine('approved'), false)
  })
})
