// A request for changes needs two separate checks to agree. That makes a new request harder to make and nothing else:
// a standing one is kept and taken back on one check, and approval never reads the second.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  ACCEPTED_RISK_SENTENCE,
  DEFAULT_REQUEST_LEVELS,
  SECOND_CHECK_REFUSED_SENTENCE,
  SECOND_CHECK_UNFINISHED_SENTENCE,
  asksForChanges,
  mayBeRequested,
} from '../../src/core/changeRequest.js'
import { earlierFindingsOf } from '../../src/core/earlierFindings.js'
import { buildReviewRecord } from '../../src/core/keptReview.js'
import { wouldRequest } from '../../src/core/publishStep.js'
import type { StoredChangeRequest } from '../../src/core/watch-ports.js'
import { JOB, NOW, blocker, build, nit, outcomeOf } from '../publishStepRig.js'
import type { Setup } from '../publishStepRig.js'
import { sha } from '../fixtures/github.js'
import type { PanelRun } from '../panelFixtures.js'

/** The run as it is when the second check agreed on none of the named findings (all of them by default). */
export const unmarked = (run: PanelRun, only?: (id: string) => boolean): PanelRun => ({
  ...run,
  panel: {
    ...run.panel,
    blocking: run.panel.blocking.map((finding) => {
      if (only !== undefined && !only(finding.id)) return finding
      const rest = { ...finding }
      delete rest.confirmedTwice
      return rest
    }),
  },
})

const KEY = 'src/a.ts|correctness|the old problem'

const fixedEarlier = {
  entries: [
    {
      key: KEY,
      title: 't',
      path: 'p',
      severity: 'major' as const,
      status: 'fixed' as const,
      cited: 'src/a.ts:1',
    },
  ],
}

const ROW: StoredChangeRequest = {
  jobId: 9,
  repo: 'acme/api',
  number: 1,
  headSha: sha(0xc3),
  repositoryId: '5001',
  state: 'standing',
  reviewId: 100,
  loggedAt: 1,
  standingAt: 1,
  settledAt: null,
  settledWhy: null,
  refusedAt: null,
  nextCheckAt: 1,
  findingKeys: [KEY],
  fixedKeys: [],
}

const ASKING: Setup = { publish: 'post', approve: true, requestChanges: true }

describe('the rule', () => {
  const candidate = {
    id: 'F1',
    severity: 'blocker',
    category: 'correctness',
    verdict: 'confirmed',
    mustFix: { must: true },
  }

  it('one check asks for changes; a request needs both', () => {
    assert.equal(asksForChanges(candidate, DEFAULT_REQUEST_LEVELS), true)
    assert.equal(mayBeRequested(candidate, DEFAULT_REQUEST_LEVELS), false)
    assert.equal(
      mayBeRequested({ ...candidate, confirmedTwice: true }, DEFAULT_REQUEST_LEVELS),
      true,
    )
  })

  it('a second check does not make a finding ask that does not', () => {
    const minor = { ...candidate, severity: 'minor', confirmedTwice: true as const }
    assert.equal(mayBeRequested(minor, DEFAULT_REQUEST_LEVELS), false)
  })
})

describe('the record', () => {
  const recorded = (outcome: PanelRun) =>
    buildReviewRecord({
      job: JOB,
      panel: outcome.panel,
      passUsage: [],
      step: {},
      foldDuplicates: true,
      now: NOW,
    }).findings

  it('keeps the mark with the finding of the review that was given it', () => {
    const marked = outcomeOf({ kept: [blocker()] })
    assert.equal(recorded(marked)[0]?.confirmedTwice, true)
    assert.equal(recorded(unmarked(marked))[0]?.confirmedTwice, undefined)
  })

  it('does not carry it to a later review', () => {
    const run = outcomeOf({ kept: [blocker()] })
    const record = buildReviewRecord({
      job: JOB,
      panel: run.panel,
      passUsage: [],
      step: {},
      foldDuplicates: true,
      now: NOW,
    })
    const [carried] = earlierFindingsOf(record)
    assert.ok(carried !== undefined)
    assert.equal('confirmedTwice' in carried, false)
  })
})

describe('a request that stands goes by one check', () => {
  it('is not taken back while a new serious problem nobody checked twice asks for changes', async () => {
    const t = build({
      ...ASKING,
      requestRow: ROW,
      outcome: unmarked(outcomeOf({ kept: [blocker()], earlier: fixedEarlier })),
    })
    await t.step()
    assert.deepEqual(t.cleared, [])
    assert.deepEqual(t.w.approved(), [])
    assert.equal(t.w.changed().length, 0, 'and it is not made twice')
    assert.match(t.w.commented()[0]?.body ?? '', /request for changes stands/)
  })

  it('is taken back where nothing asks (the control)', async () => {
    const t = build({
      ...ASKING,
      requestRow: ROW,
      outcome: outcomeOf({ earlier: fixedEarlier }),
    })
    await t.step()
    assert.equal(t.cleared.length, 1)
  })

  it('says the same whether or not the second check agreed', async () => {
    const run = async (outcome: PanelRun) => {
      const t = build({ ...ASKING, requestRow: ROW, outcome })
      const step = await t.step()
      return { body: t.w.commented()[0]?.body, summary: step.notification?.summary }
    }
    const marked = outcomeOf({ kept: [blocker()] })
    assert.deepEqual(await run(unmarked(marked)), await run(marked))
  })
})

describe('making a request', () => {
  it('needs the second check: without it the review is a Comment', async () => {
    const marked = build({ ...ASKING, outcome: outcomeOf({ kept: [blocker()] }) })
    await marked.step()
    assert.equal(marked.w.changed().length, 1)
    const t = build({ ...ASKING, outcome: unmarked(outcomeOf({ kept: [blocker()] })) })
    await t.step()
    assert.equal(t.w.changed().length, 0)
    assert.equal(t.requestLogs.length, 0)
    assert.equal(t.w.commented().length, 1)
    assert.deepEqual(t.w.approved(), [])
  })

  it('rests on the findings that passed both checks, and lists the other to fix first', async () => {
    const first = blocker('b1')
    const second = blocker('b2')
    const run = outcomeOf({
      kept: [
        { ...first, title: 'agreed twice' },
        { ...second, title: 'agreed once' },
      ],
    })
    const once = run.panel.blocking.find((one) => one.title === 'agreed once')
    const t = build({ ...ASKING, outcome: unmarked(run, (id) => id === once?.id) })
    await t.step()
    assert.equal(t.w.changed().length, 1)
    assert.equal(t.requestLogs[0]?.findingKeys.length, 1)
    assert.match(t.requestLogs[0]?.findingKeys[0] ?? '', /agreed twice/)
    assert.match(t.w.changed()[0]?.body ?? '', /agreed once/)
  })
})

describe('the owner is told when the second check is the only reason there is no request', () => {
  const run = async (secondCheck: 'done' | 'failed' | undefined, over: Setup = {}) => {
    const outcome = unmarked(outcomeOf({ kept: [blocker()] }))
    const t = build({
      ...ASKING,
      outcome: {
        ...outcome,
        panel: { ...outcome.panel, ...(secondCheck === undefined ? {} : { secondCheck }) },
      },
      ...over,
    })
    const step = await t.step()
    return { step, body: t.w.commented()[0]?.body ?? '' }
  }

  for (const [state, sentence] of [
    ['done', SECOND_CHECK_REFUSED_SENTENCE],
    ['failed', SECOND_CHECK_UNFINISHED_SENTENCE],
  ] as const) {
    it(`says it in the notice and the log, not on GitHub (${state})`, async () => {
      const { step, body } = await run(state)
      assert.ok(step.notification?.summary?.includes(sentence), step.notification?.summary ?? '')
      assert.ok(step.note.includes(sentence.slice(0, -1)), step.note)
      assert.doesNotMatch(body, /second check/)
    })
  }

  it('gives the accepted-risk sentence when that alone kept the second check from agreeing', async () => {
    const answered = async (second: (id: string) => 'accepted' | undefined) => {
      const run = unmarked(outcomeOf({ kept: [blocker('b1'), { ...blocker('b2'), title: 'two' }] }))
      const t = build({
        ...ASKING,
        outcome: {
          ...run,
          panel: {
            ...run.panel,
            secondCheck: 'done',
            blocking: run.panel.blocking.map((finding) => {
              const given = second(finding.id)
              return given === undefined ? finding : { ...finding, secondAnswer: given }
            }),
          },
        },
      })
      const step = await t.step()
      assert.equal(t.w.changed().length, 0)
      return step.notification?.summary ?? ''
    }
    const all = await answered(() => 'accepted')
    assert.ok(all.includes(ACCEPTED_RISK_SENTENCE), all)
    assert.doesNotMatch(all, /second check/)
    const one = await answered((id) => (id === 'b1' ? 'accepted' : undefined))
    assert.ok(one.includes(SECOND_CHECK_REFUSED_SENTENCE), one)
  })

  it('says nothing where no check ran, or where something else stops the request too', async () => {
    for (const given of [
      await run(undefined),
      await run('done', { requestSwitchLater: false }),
      await run('done', { ownerDismissed: true }),
    ]) {
      assert.doesNotMatch(given.step.notification?.summary ?? '', /second check/)
    }
  })
})

describe('when a second check is paid for', () => {
  const ask = async (over: Setup = {}) => {
    const t = build({
      ...ASKING,
      requestRow: null,
      outcome: unmarked(outcomeOf({ kept: [blocker()] })),
      ...over,
    })
    const { requests } = t.input
    assert.ok(requests !== undefined)
    return wouldRequest({ ...t.input, gates: requests })
  }

  it('where this review could make a request: the findings that ask, each with its level', async () => {
    assert.deepEqual(await ask(), [{ id: 'b1', level: 'blocker' }])
  })

  const NEVER: [string, Setup][] = [
    ['not opted in', { requestChanges: false, requestsEnabled: false }],
    ['not posting', { publish: 'draft' }],
    ['the owner’s switch off', { requestSwitch: false }],
    ['the switch turned off since', { requestSwitchLater: false }],
    ['a request standing', { requestRow: ROW }],
    ['a request stuck', { requestStuck: true }],
    ['one the owner dismissed', { ownerDismissed: true }],
    ['the owner’s own pull request', { login: JOB.author }],
    ['nothing that asks', { outcome: outcomeOf({ kept: [nit()] }) }],
  ]
  for (const [name, over] of NEVER) {
    it(`not where ${name}`, async () => {
      assert.deepEqual(await ask(over), [])
    })
  }

  it('where a state cannot be read, since the last look decides', async () => {
    for (const over of [
      { requestStuck: 'throws' },
      { ownerDismissed: 'throws' },
      { requestSwitchLater: 'throws' },
      { pull: 'throws' },
    ] satisfies Setup[]) {
      assert.equal((await ask(over)).length, 1, JSON.stringify(over))
    }
  })
})
