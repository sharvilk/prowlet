// The words of a review of the owner's own pull request. Nobody can approve it or ask for changes on it, so nothing
// PRowlet posts or tells him about it speaks of either.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { asCleanedFinding, publish } from '../../src/core/publisher.js'
import type { PublishInput } from '../../src/core/publisher.js'
import { readLivePull } from '../../src/core/publishFacts.js'
import { STATE_UNREAD_NOTE } from '../../src/core/prState.js'
import { titleLine } from '../../src/core/reviewText.js'
import type { Finding } from '../../src/core/findings.js'
import { finding } from '../findingFixtures.js'
import { OWNER } from '../fixtures/github.js'
import { blocker, build, HEAD, major, nit, outcomeOf } from '../publishStepRig.js'
import type { Setup } from '../publishStepRig.js'

const FORBIDDEN = /approv|request\w* (for )?changes|left to the reviewer|your own review/i

const own = (over: Setup = {}): Setup => ({ author: OWNER, pull: { author: OWNER }, ...over })
const merged = { author: OWNER, merged: true, state: 'closed' as const }
const clean = (f: Finding) => {
  const made = asCleanedFinding(f)
  assert.ok(made !== null)
  return made
}
const minor = () => clean(finding('mi1', { severity: 'minor' }))
const none = { blocking: [], questions: [], dropped: [], nits: [] }

/** The body of the one Comment an own review posts. */
async function posted(over: object, setup: Setup = {}): Promise<string> {
  const t = build(own(setup))
  const result = await publish({
    decision: { kind: 'comment', reason: 'no_blocking' },
    reviewedHead: HEAD,
    job: { repo: 'acme/api', number: 1, head: HEAD },
    findings: none,
    headline: 'short',
    lensesRan: ['bugs'],
    changedFiles: 3,
    notOpened: [],
    deleted: [],
    binary: [],
    stateNotes: [
      STATE_UNREAD_NOTE,
      {
        text: 'Not approvable until the checks pass.',
        blocks: true,
        ownerSide: false,
        ownLimit: false,
        because: 'the checks have not passed',
      },
    ],
    ownerLogin: OWNER,
    viewerLogin: OWNER,
    readPull: (repo: string, number: number) =>
      readLivePull(t.input.http, repo, number, t.input.sleep),
    writer: t.w.writer,
    beforeSubmit: () => Promise.resolve(null),
    lookUpPosted: () => Promise.resolve(null),
    own: true,
    ...over,
  } as unknown as PublishInput)
  assert.equal(result.kind, 'posted', JSON.stringify(result))
  return t.w.commented()[0]?.body ?? ''
}

const since = {
  fixed: [{ title: 'A fixed one', cited: 'a.ts:1' }],
  open: [{ status: 'still', title: 'An open one' }],
  moreFixed: 0,
  moreOpen: 0,
  moreDismissed: 0,
  dismissed: [
    {
      severity: 'major',
      path: 'a.ts',
      title: 'A dismissed one',
      date: '2026-11-25',
      security: false,
    },
  ],
}
const part = {
  lines: ['Read 10 of 20 files in 2 groups.'],
  notReached: ['src/b.ts'],
  read: { full: 10, lightly: 0, inPart: 0 },
  outOfMoney: false,
  partial: 10,
  nothingLooked: false,
  unread: [{ folder: 'src', count: 1, of: 2 }],
}

describe('a posted review of your own pull request', () => {
  it('says who it was for, and in one sentence that nothing was found', async () => {
    const body = await posted({})
    assert.ok(
      body.startsWith(
        `${titleLine('✅ Nothing to fix')}\n\nAll 3 files read, and nothing in them has to change.\n\n`,
      ),
      body,
    )
    assert.ok(body.includes(`\nRead by PRowlet for its author · ${HEAD}\n`), body)
    assert.doesNotMatch(body, FORBIDDEN)
    assert.doesNotMatch(body, /for @/)
  })

  const kinds: [string, object, Setup?][] = [
    ['with nits only', { findings: { ...none, nits: [clean(nit())] } }],
    ['with minors', { headline: 'findings', findings: { ...none, blocking: [minor()] } }],
    [
      'with something to fix first',
      {
        headline: 'findings',
        fixFirst: true,
        findings: { ...none, blocking: [clean(blocker()), clean(major())] },
      },
    ],
    [
      'with a question',
      { headline: 'findings', findings: { ...none, questions: [clean(major())] } },
    ],
    ['as a follow-up', { since }],
    ['merged meanwhile', {}, { pull: merged }],
    ['partly read', { howRead: part }],
    [
      'a big one with parts and findings',
      { headline: 'findings', howRead: part, findings: { ...none, blocking: [clean(major())] } },
    ],
    ['with a scan match', { scanHold: { places: { signals: [{ source: 'title' }], total: 1 } } }],
  ]
  for (const [name, over, setup] of kinds) {
    it(`says nothing of approving, ${name}`, async () => {
      const body = await posted(over, setup ?? {})
      assert.doesNotMatch(body, FORBIDDEN)
    })
  }

  it('does not call a partly read change clean', async () => {
    const body = await posted({ howRead: part, changedFiles: 20 })
    assert.ok(
      body.startsWith(
        `${titleLine('👀 Nothing found in what was read')}\n\n10 of 20 files were read in full.\n\n`,
      ),
      body,
    )
    assert.ok(
      body.includes('<summary>About this review · 10 of 20 files read in full</summary>'),
      body,
    )
    assert.ok(body.includes('Read 10 of 20 files in 2 groups: `src` 1 of 2.'), body)
  })

  it('says it was posted, and how many to fix first', async () => {
    const t = build(own({ ownPulls: 'post', outcome: outcomeOf({ kept: [blocker()] }) }))
    const step = await t.step()
    assert.equal(
      step.notification?.summary,
      'PRowlet posted its review of your own pull request. Fix before merging: 1 finding.',
    )
  })

  it('says it was posted when there is nothing to fix', async () => {
    const step = await build(own({ ownPulls: 'post', outcome: outcomeOf({}) })).step()
    assert.equal(step.notification?.summary, 'PRowlet posted its review of your own pull request.')
  })
})

describe('the notices about your own pull request', () => {
  const setups: [string, Setup][] = [
    ['clean', { outcome: outcomeOf({}) }],
    ['something to fix', { outcome: outcomeOf({ kept: [blocker()] }) }],
    ['a refused tool call', { outcome: outcomeOf({ forbiddenRefused: 1 }) }],
    ['merged meanwhile', { pull: merged, outcome: outcomeOf({ kept: [blocker()] }) }],
    ['a dry run', { dry: true, outcome: outcomeOf({ kept: [blocker()] }) }],
  ]
  for (const ownPulls of ['post', 'private'] as const) {
    for (const [name, setup] of setups) {
      it(`say nothing of approving: ${ownPulls}, ${name}`, async () => {
        const step = await build(own({ ownPulls, ...setup })).step()
        assert.doesNotMatch(step.notification?.summary ?? '', FORBIDDEN)
      })
    }
  }
})
