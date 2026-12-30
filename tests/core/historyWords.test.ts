// The sentences written into the history: every fact of a review is in its line, and a row written by an earlier
// version is read as one written now.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { reviewDetails, reviewSentence } from '../../src/core/command-turn.js'
import {
  DECISION_WORDS,
  EARLIER_WITHDRAWN_LINES,
  NOT_POSTED_WORDS,
  OWN_NOT_POSTED_WORDS,
  WITHDRAWN_LINES,
  isWithdrawnLine,
} from '../../src/core/history.js'
import type { PanelResult } from '../../src/core/panelResult.js'
import { attemptSentence } from '../../src/core/usage.js'
import { HISTORY_DETAIL_MAX, activityView } from '../../src/core/views.js'
import type { StoredEvent } from '../../src/core/watch-types.js'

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
    4242,
  )

  it('says what happened and what became of it first, then the review’s id and why', () => {
    assert.deepEqual(line.split('; ').slice(0, 3), [
      'reviewed, comments posted: 1,234 findings',
      'review 4242',
      'there are findings to answer',
    ])
  })

  it('keeps what became of it, its id and why in the window, however long it is', () => {
    const served = (detail: string): string => {
      const at = { id: 1, at: 1, kind: 'review_done', repo: null, number: null, headSha: null }
      return activityView([{ ...at, detail } as StoredEvent], 1)[0]?.detail ?? ''
    }
    const long = `${line}${'; one more thing that was left out'.repeat(100)}`
    assert.ok(served(long).length <= HISTORY_DETAIL_MAX)
    assert.ok(
      served(long).startsWith(
        'reviewed, comments posted: 1,234 findings; review 4242; there are findings to answer; ',
      ),
    )
    // longer than any notice, so an ordinary review's line is whole
    assert.equal(served(line.slice(0, 900)), line.slice(0, 900).trimEnd())
  })

  it('says why comments were held back, by the setting that rules on that pull request', () => {
    assert.match(NOT_POSTED_WORDS.setting_changed, /^the repository no longer posts/)
    assert.equal(OWN_NOT_POSTED_WORDS.setting_changed, '`own_pull_requests` no longer says "post"')
    assert.match(NOT_POSTED_WORDS.skipped, /author/)
    assert.doesNotMatch(OWN_NOT_POSTED_WORDS.skipped, /author/)
    for (const words of [NOT_POSTED_WORDS, OWN_NOT_POSTED_WORDS]) {
      assert.match(words.paused, /paused/)
      assert.match(words.unreadable, /could not be made/)
    }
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
