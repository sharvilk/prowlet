// No approval rests on a list of the top-up that lost a finding, or whose answer could not be used: the whole change is
// traced again first, and where that cannot be done the review only comments.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { PanelOptions } from '../../src/core/panel.js'
import { wouldApprove } from '../../src/core/publishStep.js'
import { clearState } from '../approvalFixtures.js'
import { HEAD, build } from '../publishStepRig.js'
import type { Setup } from '../publishStepRig.js'
import { namesOf, panelOf, review } from '../topUpRig.js'
import type { Model, Rig, Turn } from '../topUpRig.js'

const APPROVING: Setup = { publish: 'post', approve: true }
const PARTIAL_READ: Setup = { ...APPROVING, requireFullRead: false, requireFullReadLater: false }

const lost = (path: string): unknown => ({
  id: 'f1',
  severity: 'blocker',
  category: 'security',
  title: 'Refund paid twice',
  body: 'b',
  path,
  line: 'two',
})

const reads = (asked: { path: string }[]): Turn['reads'] => asked.map(({ path }) => ({ path }))
/** The first list loses a blocker; the second ask opens the files and answers nothing. */
const firstLoses: Model = (asked, call) => ({
  reads: reads(asked) ?? [],
  findings: call === 0 ? [lost(asked[0]!.path)] : [],
})
const allLose: Model = (asked) => ({ reads: reads(asked) ?? [], findings: [lost(asked[0]!.path)] })

type Spec = Omit<Rig, 'options'> & {
  paths?: string[]
  publish?: Setup
  options?: Partial<PanelOptions>
}

async function published(model: Model, spec: Spec = {}) {
  const { paths = namesOf(3), publish = APPROVING, options, ...rig } = spec
  const { result, seen } = await review(paths, model, {
    ...rig,
    options: {
      trace: true,
      topup: 'for_approval',
      wouldApprove: async (look) => {
        const { input } = build(publish)
        const asked = { ...look.panel, head: HEAD }
        return wouldApprove({ ...input, panel: asked, diff: look.diff })
      },
      ...options,
    },
  })
  const panel = { ...panelOf(result), head: HEAD }
  const written = build({ ...publish, outcome: { panel, diff: result.ok ? result.diff : '' } })
  const step = await written.step()
  return { panel, seen, step, w: written.w }
}

type Published = Awaited<ReturnType<typeof published>>

const approved = (t: Published): void => {
  assert.equal(t.panel.deepTrace, 'done', 'the whole change was traced again first')
  assert.equal(t.w.approved().length, 1)
}
const notApproved = (t: Published): void => {
  assert.equal(t.panel.deepTrace, 'failed')
  assert.deepEqual(t.w.approved(), [])
  assert.equal(t.step.outcome?.holdsApproval, undefined)
}

/** The first trace is clean; the second reading is what `second` says. */
const thenSecond = (second: Turn) => (call: number) => (call === 0 ? {} : second)
const UNUSABLE: Turn = { fail: 'garbage' }

const cases: [string, Model, Spec][] = [
  ['one list lost a finding and a later one was clean', firstLoses, {}],
  [
    'both lists on a test file lost one and the reading pass then opened it',
    allLose,
    {
      paths: ['tests/a.test.ts', 'src/f01.ts'],
      lensReads: [{ path: 'src/f01.ts' }],
      reading: (paths) => ({ reads: paths.map((path) => ({ path })) }),
    },
  ],
  ['a full read is not required', allLose, { publish: PARTIAL_READ, options: { topup: 'always' } }],
  [
    'a list answered with something unusable',
    (asked, call) => (call === 0 ? UNUSABLE : { reads: reads(asked) ?? [] }),
    {},
  ],
]

describe('a top-up list that lost a finding', () => {
  for (const [name, model, spec] of cases) {
    for (const traceEffort of ['xhigh', 'medium'] as const) {
      it(`approves only after a second reading when ${name} (trace at ${traceEffort})`, async () => {
        const options = { ...spec.options, traceEffort }
        approved(await published(model, { ...spec, options }))
        notApproved(await published(model, { ...spec, options, trace: thenSecond(UNUSABLE) }))
      })
    }
  }

  it('does not approve when nothing is left of the budget for the second reading', async () => {
    const dear: Model = (asked, call) => ({ ...firstLoses(asked, call), cost: call === 0 ? 1 : 9 })
    const t = await published(dear, {
      options: { traceEffort: 'xhigh', totalBudgetUsd: 8 },
    })
    notApproved(t)
    assert.ok(t.panel.deepTraceBudget)
  })

  it('holds an approval that waits for checks only after a whole second reading', async () => {
    const publish = { ...APPROVING, prState: clearState(HEAD, { checks: 'pending' }) }
    const options = { traceEffort: 'xhigh' as const }
    const held = await published(firstLoses, { publish, options })
    assert.equal(held.panel.deepTrace, 'done')
    assert.equal(held.step.outcome?.holdsApproval, true)
    notApproved(await published(firstLoses, { publish, options, trace: thenSecond(UNUSABLE) }))
  })
})
