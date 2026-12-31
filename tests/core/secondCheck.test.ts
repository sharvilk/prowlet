// A request for changes needs two separate checks to agree. One is made only for what both confirm, and one that stands
// does not go on for what the second refused; a check that did not finish lets nothing go. Approval never reads the second.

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
import { asksInRecord } from '../../src/core/changeRequests.js'
import { earlierFindingsOf, fingerprintOf } from '../../src/core/earlierFindings.js'
import { unfinishedNote } from '../../src/core/command-turn.js'
import { buildReviewRecord } from '../../src/core/keptReview.js'
import { pullDetail } from '../../src/core/pullDetail.js'
import {
  NOT_REQUESTED_SUMMARIES,
  REQUEST_DISMISSED_SENTENCE,
  wouldRequest,
} from '../../src/core/publishStep.js'
import { REQUEST_NOT_MADE_PREFIX } from '../../src/core/notifications.js'
import type {
  StoredChangeRequest,
  StoredDismissal,
  StoredReviewRecord,
} from '../../src/core/watch-ports.js'
import { HEAD, JOB, NOW, blocker, build, major, nit, outcomeOf } from '../publishStepRig.js'
import type { Setup } from '../publishStepRig.js'
import { OWNER, sha } from '../fixtures/github.js'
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

  it('says nothing of it where something else stops the request too, a check or none', async () => {
    for (const given of [
      await run(undefined, { requestSwitchLater: false }),
      await run(undefined, { ownerDismissed: true }),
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
      { commitsFlaky: Array<'throws'>(12).fill('throws') },
    ] satisfies Setup[]) {
      assert.equal((await ask(over)).length, 1, JSON.stringify(over))
    }
  })
})

/** A request made for A alone, the second check having refused B, and what a review of a later commit does with it. */
describe('a request never goes on for a problem only one check confirmed', () => {
  const A = { ...blocker('a'), title: 'A loses data' }
  const B = { ...blocker('b'), title: 'B breaks login' }
  const C = { ...blocker('c'), title: 'C leaks a key' }
  const keyOf = (one: { path: string; category: string; title: string }): string =>
    fingerprintOf(one.path, one.category, one.title)
  const row: StoredChangeRequest = { ...ROW, findingKeys: [keyOf(A)] }
  const earlier = (a: 'fixed' | 'still') => ({
    entries: [
      {
        key: keyOf(A),
        title: A.title,
        path: A.path,
        severity: 'blocker' as const,
        status: a,
        cited: 'src/a.ts:1',
      },
    ],
  })
  type Second = 'agreed' | 'refused' | 'accepted' | 'unchecked'
  const later = (a: 'fixed' | 'still', others: [typeof B, Second][]): PanelRun => {
    const run = outcomeOf({
      kept: [...(a === 'still' ? [A] : []), ...others.map(([one]) => one)],
      earlier: earlier(a),
    })
    return {
      ...run,
      panel: {
        ...run.panel,
        blocking: run.panel.blocking.map((finding) => {
          const rest = { ...finding }
          delete rest.confirmedTwice
          const second = others.find(([one]) => one.title === finding.title)?.[1]
          if (second === 'agreed') rest.confirmedTwice = true
          else if (second === 'refused' || second === 'accepted') rest.secondAnswer = second
          return rest
        }),
      },
    }
  }

  const TABLE: [string, PanelRun, 'goes' | 'stays'][] = [
    ['A fixed, B left', later('fixed', [[B, 'refused']]), 'goes'],
    ['A left, B fixed', later('still', []), 'stays'],
    ['both fixed', later('fixed', []), 'goes'],
    ['a new C confirmed twice', later('fixed', [[C, 'agreed']]), 'stays'],
    ['a new C confirmed once, the check done', later('fixed', [[C, 'refused']]), 'goes'],
    ['a new C, the check failed', later('fixed', [[C, 'unchecked']]), 'stays'],
    ['B agreed by the later review', later('fixed', [[B, 'agreed']]), 'stays'],
    ['B’s risk accepted by the second answer only', later('fixed', [[B, 'accepted']]), 'stays'],
  ]
  for (const [name, outcome, end] of TABLE) {
    it(`${name}: the request ${end}, and nothing is approved`, async () => {
      const t = build({ ...ASKING, requestRow: row, outcome })
      await t.step()
      assert.equal(t.cleared.length, end === 'goes' ? 1 : 0)
      assert.equal(t.w.changed().length, 0)
      if (outcome.panel.blocking.length > 0) assert.deepEqual(t.w.approved(), [])
    })
  }

  it('the owner dismisses A: B, refused, holds nothing; B unchecked or agreed still holds', () => {
    const dismissal: StoredDismissal = {
      fingerprint: keyOf(A),
      title: A.title,
      reason: 'fine',
      severity: 'blocker',
      security: false,
      headSha: HEAD,
      dismissedAt: NOW,
      revokedAt: null,
    }
    for (const [second, held] of [
      ['refused', false],
      ['unchecked', true],
      ['agreed', true],
      ['accepted', true],
    ] as const) {
      const record = buildReviewRecord({
        job: JOB,
        panel: later('still', [[B, second]]).panel,
        passUsage: [],
        step: {},
        foldDuplicates: true,
        now: NOW,
      })
      assert.equal(asksInRecord(record, [dismissal], null, DEFAULT_REQUEST_LEVELS), held, second)
    }
  })

  describe('a problem the owner set aside is not said to be gone from the commit', () => {
    const aside = [{ finding: A, at: NOW }] as unknown as PanelRun['panel']['dismissed']
    const withAside = (run: PanelRun): PanelRun => ({
      ...run,
      panel: { ...run.panel, dismissed: aside ?? [] },
    })
    const two: StoredChangeRequest = { ...row, findingKeys: [keyOf(A), keyOf(C)] }
    const fixedC = (): PanelRun => {
      const run = later('fixed', [[B, 'refused']])
      const [entry] = run.panel.earlier?.entries ?? []
      assert.ok(entry !== undefined && run.panel.earlier !== undefined)
      const entries = [{ ...entry, key: keyOf(C), title: C.title, path: C.path }]
      return withAside({
        ...run,
        panel: { ...run.panel, earlier: { ...run.panel.earlier, entries } },
      })
    }
    const onlyAside = (): PanelRun => {
      const run = withAside(later('fixed', [[B, 'refused']]))
      const panel = { ...run.panel }
      delete panel.earlier
      return { ...run, panel }
    }
    const CASES: [string, StoredChangeRequest, PanelRun, string][] = [
      ['set aside', row, onlyAside(), 'owner_dismissed'],
      ['one set aside and one fixed', two, fixedC(), 'can_follow'],
    ]
    for (const [name, requestRow, outcome, why] of CASES) {
      it(name, async () => {
        const t = build({ ...ASKING, requestRow, outcome, dismissalsStand: true })
        await t.step()
        assert.deepEqual(
          t.cleared.map((one) => one.why),
          [why],
        )
        const said = [...t.w.commented().map((one) => one.body), ...t.tookBackLines].join('\n')
        assert.match(said, /none of the problems it rested on is a reason to ask for changes now/)
        assert.doesNotMatch(said, /not in this commit|no longer has the problems/)
      })
    }

    it('and one that is fixed still is', async () => {
      const t = build({ ...ASKING, requestRow: row, outcome: later('fixed', [[B, 'refused']]) })
      await t.step()
      assert.deepEqual(
        t.cleared.map((one) => one.why),
        ['fixed'],
      )
      assert.match(t.tookBackLines.join(), /no longer has the problems it rested on/)
    })
  })

  it('says on GitHub what every row of the table does', async () => {
    const t = build({ ...ASKING, outcome: later('still', [[B, 'refused']]) })
    const run = t.input.panel.blocking.map((finding) =>
      finding.title === A.title ? { ...finding, confirmedTwice: true as const } : finding,
    )
    const made = build({
      ...ASKING,
      outcome: { panel: { ...t.input.panel, blocking: run }, diff: t.input.diff },
    })
    await made.step()
    assert.match(
      made.w.changed()[0]?.body ?? '',
      /this request rests on the first\. This request goes away by itself once a review of a new commit finds none of the problems it rests on, and a second check rules out whatever else it finds at this level, /,
    )
  })

  describe('the second check runs for a standing request only where it decides something', () => {
    const ask = async (outcome: PanelRun, over: Setup = {}) => {
      const t = build({ ...ASKING, requestRow: row, outcome, ...over })
      const { requests } = t.input
      assert.ok(requests !== undefined)
      const wanted = await wouldRequest({ ...t.input, gates: requests })
      return wanted.map((one) => one.id)
    }
    const open = later('fixed', [[B, 'unchecked']])

    it('where only the other problem holds it: asked about that one', async () => {
      assert.deepEqual(await ask(open), ['b'])
    })

    it('also with the owner’s switch off, which stops no take-back', async () => {
      assert.deepEqual(await ask(open, { requestSwitch: false }), ['b'])
    })

    it('also about a problem whose risk the text accepts, which holds the request all the same', async () => {
      const run = later('fixed', [
        [B, 'unchecked'],
        [C, 'unchecked'],
      ])
      const blocking = run.panel.blocking.map((finding) =>
        finding.title === C.title ? { ...finding, acceptedInText: { text: 'h' } } : finding,
      )
      assert.deepEqual(await ask({ ...run, panel: { ...run.panel, blocking } }), ['b', 'c'])
      const alone = blocking.filter((finding) => finding.title === C.title)
      assert.deepEqual(await ask({ ...run, panel: { ...run.panel, blocking: alone } }), ['c'])
    })

    const NEVER: [string, PanelRun, Setup][] = [
      ['one of its own is still there', later('still', [[B, 'unchecked']]), {}],
      ['nothing else asks', later('fixed', []), {}],
      ['PRowlet is paused', open, { pausedLater: true }],
      ['the repository stopped asking', open, { requestChanges: false, requestsEnabled: true }],
      ['the pull request moved on', open, { pull: { head: sha(0xd4) } }],
    ]
    for (const [name, outcome, over] of NEVER) {
      it(`not where ${name}`, async () => {
        assert.deepEqual(await ask(outcome, over), [])
      })
    }
  })
})

/** No check runs where the ledger or the switch bars a request, so the findings carry no mark: the owner is still told why. */
describe('the owner is told what bars a request, without a second check', () => {
  const run = async (over: Setup, outcome = unmarked(outcomeOf({ kept: [blocker()] }))) => {
    const t = build({ ...ASKING, outcome, ...over })
    const step = await t.step()
    assert.equal(t.w.changed().length, 0)
    return step.notification?.summary ?? ''
  }
  const BARS: [string, Setup, string][] = [
    ['the owner dismissed the last one', { ownerDismissed: true }, REQUEST_DISMISSED_SENTENCE],
    [
      'one is stuck',
      { requestStuck: true },
      `${REQUEST_NOT_MADE_PREFIX}${NOT_REQUESTED_SUMMARIES.request_refused_before}.`,
    ],
    [
      'the switch went off',
      { requestSwitchLater: false },
      `${REQUEST_NOT_MADE_PREFIX}${NOT_REQUESTED_SUMMARIES.owner_switch_off}.`,
    ],
  ]
  it('says that no second check finished where what barred the request is gone since', async () => {
    const summary = await run({})
    assert.ok(summary.includes(SECOND_CHECK_UNFINISHED_SENTENCE), summary)
  })

  for (const [name, over, sentence] of BARS) {
    it(`says it where ${name}`, async () => {
      const summary = await run(over)
      assert.ok(summary.includes(sentence), summary)
    })

    it(`says nothing of it where ${name} and nothing asks`, async () => {
      const summary = await run(over, outcomeOf({ kept: [major()] }))
      assert.ok(!summary.includes(sentence), summary)
    })
  }
})

describe('what is said of the pass', () => {
  const failed = (): PanelRun => {
    const run = unmarked(outcomeOf({ kept: [blocker()] }))
    return {
      ...run,
      panel: {
        ...run.panel,
        secondCheck: 'failed',
        lenses: [...run.panel.lenses, { lens: 'second-check', ran: false, why: 'did not finish' }],
      },
    }
  }

  it('says in the log once that it did not finish', async () => {
    const outcome = failed()
    const t = build({ ...ASKING, outcome })
    const step = await t.step()
    assert.ok(step.notification?.summary?.includes(SECOND_CHECK_UNFINISHED_SENTENCE))
    const line = `${step.note}${unfinishedNote(outcome.panel.lenses)}`
    assert.equal(line.split('did not finish').length - 1, 1, line)
  })

  it('still says it where no pass began, so nothing else does', async () => {
    const run = unmarked(outcomeOf({ kept: [blocker()] }))
    const t = build({
      ...ASKING,
      outcome: { ...run, panel: { ...run.panel, secondCheck: 'failed' } },
    })
    assert.match((await t.step()).note, /no second check finished/)
  })

  it('says on the page how many findings it agreed on', () => {
    const run = outcomeOf({ kept: [blocker('b1'), { ...blocker('b2'), title: 'two' }] })
    const panel = unmarked(run, (id) => id === 'b2').panel
    const record = buildReviewRecord({
      job: JOB,
      panel: {
        ...panel,
        lenses: [
          ...panel.lenses,
          { lens: 'second-check', ran: true, findings: 2, costUsd: 0.1, readCalls: 1 },
        ],
      },
      passUsage: [],
      step: {},
      foldDuplicates: true,
      now: NOW,
    })
    const usage = [
      {
        jobId: JOB.jobId,
        attempt: 1,
        pass: 'second-check',
        durationMs: 1,
        costUsd: 0.1,
      },
    ] as unknown as Parameters<typeof pullDetail>[0]['usage']
    const shown = pullDetail({ record: record as unknown as StoredReviewRecord, usage })
    const pass = shown?.passes.find((one) => one.pass === 'second-check')
    assert.equal(pass?.result, 'agreed on 1 of 2')
  })
})

describe('where the owner’s own review already stands on the commit', () => {
  const OWN = {
    reviews: [
      {
        id: 77,
        state: 'CHANGES_REQUESTED',
        user: { login: OWNER },
        body: 'mine',
        commit_id: HEAD,
        submitted_at: new Date(1).toISOString(),
      },
    ],
  }

  it('pays for no second check, and the owner is still told why nothing was requested', async () => {
    const t = build({ ...ASKING, ...OWN, outcome: unmarked(outcomeOf({ kept: [blocker()] })) })
    const { requests } = t.input
    assert.ok(requests !== undefined)
    assert.deepEqual(await wouldRequest({ ...t.input, gates: requests }), [])
    const summary = (await t.step()).notification?.summary ?? ''
    assert.ok(summary.includes(NOT_REQUESTED_SUMMARIES.own_review), summary)
  })
})
