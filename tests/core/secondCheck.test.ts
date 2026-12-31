// A request for changes needs two separate checks to agree. That makes a new request harder to make and nothing else:
// a standing one is kept and taken back on one check, and approval never reads the second.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  DEFAULT_REQUEST_LEVELS,
  asksForChanges,
  mayBeRequested,
} from '../../src/core/changeRequest.js'
import type { StoredChangeRequest } from '../../src/core/watch-ports.js'
import { blocker, build, outcomeOf } from '../publishStepRig.js'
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
