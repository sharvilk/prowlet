// A pull request a bot opened: reviewed and posted by the same rules as a trusted person's, never approved, and
// nothing PRowlet posts on it can be read as an order to the bot.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { publicNotApprovedSentence } from '../../src/core/approvalGates.js'
import { parseDiff } from '../../src/core/diffParse.js'
import { validateFindings } from '../../src/core/findings.js'
import type { Finding } from '../../src/core/findings.js'
import { gate } from '../../src/core/gate.js'
import { isBotAccount, parsePull } from '../../src/core/github-parse.js'
import { scanPreTrust, shownText } from '../../src/core/pretrust.js'
import { intentPrompt } from '../../src/core/prompts.js'
import { needsCheck } from '../../src/core/recheck.js'
import { NEEDS_YOU_SUMMARIES } from '../../src/core/publication-policy.js'
import type { StoredCheck } from '../../src/core/watch-types.js'
import { parseWatchConfig } from '../../src/core/watch-scope.js'
import { OWNER, pullJson } from '../fixtures/github.js'
import type { PullOptions } from '../fixtures/github.js'
import { clearState } from '../approvalFixtures.js'
import { SMALL_DIFF, rawFinding } from '../findingFixtures.js'
import { HEAD, blocker, build, nit, outcomeOf } from '../publishStepRig.js'
import type { Setup } from '../publishStepRig.js'

/** What GitHub says of a Dependabot pull request: typed `Bot`, and no association with the repository. */
const DEPENDABOT: PullOptions = {
  head: HEAD,
  author: 'dependabot[bot]',
  authorType: 'Bot',
  association: 'NONE',
}

const bot = (over: Setup = {}, pull: PullOptions = {}): Setup => ({
  author: pull.author ?? 'dependabot[bot]',
  ...over,
  pull: { ...DEPENDABOT, ...pull },
})

const NEUTRAL = publicNotApprovedSentence('bot_author', [])

describe('which accounts are bots', () => {
  it('a type of Bot or a [bot] login, and nothing else', () => {
    assert.equal(isBotAccount('Copilot', 'Bot'), true)
    assert.equal(isBotAccount('Renovate[BOT]'), true)
    assert.equal(isBotAccount('robot', 'User'), false)
    assert.equal(isBotAccount('sam-author', undefined), false)
  })
})

describe('the gate', () => {
  const viewer = { login: OWNER, teamIds: [] }
  const config = (authors: string[] = []) => {
    const parsed = parseWatchConfig({ repos: { 'acme/api': {} }, skip: { authors } })
    assert.ok(parsed.ok, parsed.ok ? '' : parsed.error)
    return parsed.config
  }
  const asked = (over: PullOptions) =>
    parsePull(pullJson({ ...DEPENDABOT, users: [OWNER], ...over }))

  it('lets a bot’s pull request through like a person’s', () => {
    assert.deepEqual(gate(asked({}), viewer, config()), {
      ok: true,
      via: 'user',
    })
  })

  it('leaves out the bot [skip] authors names, by the login GitHub gives, in any case', () => {
    const skipping = config(['Dependabot[bot]'])
    assert.deepEqual(gate(asked({}), viewer, skipping), { ok: false, reason: 'author_skipped' })
    assert.equal(gate(asked({ author: 'renovate[bot]' }), viewer, skipping).ok, true)
  })
})

describe('a skip stored because a bot opened it', () => {
  const stored: StoredCheck = {
    repo: 'acme/api',
    number: 1,
    seenUpdatedAt: 'then',
    verdict: 'skipped',
    reason: 'bot_author',
    baseline: false,
    checkedAt: 1,
    fingerprint: 'same',
    detail: null,
  }

  it('is decided again although nothing it depended on changed; another skip is kept', () => {
    assert.equal(needsCheck(stored, 'then', 'same', 2), true)
    assert.equal(needsCheck({ ...stored, reason: 'author_skipped' }, 'then', 'same', 2), false)
  })
})

describe('where a bot’s review goes', () => {
  it('is posted as a Comment where the repository posts, with nothing in Needs you', async () => {
    const t = build(bot({ publish: 'post', outcome: outcomeOf({ kept: [blocker()] }) }))
    const step = await t.step()
    assert.equal(t.w.commented().length, 1)
    assert.equal(step.notification?.kind, 'posted')
  })

  it('is posted for a bot GitHub types as one although its login does not say so', async () => {
    const t = build(
      bot({ publish: 'post', outcome: outcomeOf({ kept: [blocker()] }) }, { author: 'Copilot' }),
    )
    await t.step()
    assert.equal(t.w.commented().length, 1)
  })

  it('is a draft where the repository keeps drafts', async () => {
    const t = build(bot({ publish: 'draft', outcome: outcomeOf({ kept: [blocker()] }) }))
    const step = await t.step()
    assert.equal(t.w.created().length, 1)
    assert.deepEqual(t.w.commented(), [])
    assert.equal(step.notification?.kind, 'draft_ready')
  })

  it('asks for changes where that is on and a blocker stands', async () => {
    const t = build(
      bot({ publish: 'post', requestChanges: true, outcome: outcomeOf({ kept: [blocker()] }) }),
    )
    await t.step()
    assert.equal(t.w.changed().length, 1)
    assert.deepEqual(t.w.approved(), [])
  })

  it('stays with the owner when it comes from a fork', async () => {
    const t = build(
      bot({ publish: 'post', outcome: outcomeOf({ kept: [blocker()] }) }, { headRepo: 'fork' }),
    )
    const step = await t.step()
    assert.deepEqual(t.w.commented(), [])
    assert.equal(step.notification?.kind, 'needs_you')
    assert.equal(step.notification?.summary, NEEDS_YOU_SUMMARIES.fork)
  })

  it('a person with no association still goes to the owner', async () => {
    const t = build({
      publish: 'post',
      pull: { head: HEAD, association: 'NONE' },
      outcome: outcomeOf({ kept: [blocker()] }),
    })
    const step = await t.step()
    assert.deepEqual(t.w.commented(), [])
    assert.equal(step.notification?.summary, NEEDS_YOU_SUMMARIES.untrusted_author)
  })
})

describe('a bot’s pull request is never approved', () => {
  const approving: Setup = { publish: 'post', approve: true }

  async function commentOnly(setup: Setup, held = NEUTRAL) {
    const t = build(setup)
    const step = await t.step()
    assert.deepEqual(t.w.approved(), [])
    assert.equal(t.logs.length, 0, 'no approval record')
    assert.equal(t.w.commented().length, 1)
    assert.ok(t.w.commented()[0]?.body.includes(held), t.w.commented()[0]?.body)
    return step
  }

  it('a clean review is a Comment, and the owner is told why', async () => {
    const step = await commentOnly(bot(approving))
    assert.equal(
      step.notification?.summary,
      'Not approved because: a bot opened this pull request, and PRowlet never approves those.',
    )
  })

  it('whatever association GitHub gives it, and by its type or its name alone', async () => {
    await commentOnly(bot(approving, { association: 'MEMBER' }))
    await commentOnly(bot(approving, { author: 'Copilot', association: 'MEMBER' }))
  })

  it('nor with minors the repository would otherwise approve with', async () => {
    const t = build(
      bot({ ...approving, approvalMode: 'lenient', outcome: outcomeOf({ kept: [nit()] }) }),
    )
    await t.step()
    assert.deepEqual(t.w.approved(), [])
  })

  it('at the last look before posting, when the decision did not know it was a bot', async () => {
    const t = build({
      ...approving,
      pull: { head: HEAD },
      after: { head: HEAD, authorType: 'Bot' },
    })
    await t.step()
    assert.deepEqual(t.w.approved(), [])
    assert.equal(t.w.commented().length, 1)
  })

  it('leaves no approval waiting, though only running checks would have held one', async () => {
    const t = build(bot({ ...approving, prState: clearState(HEAD, { checks: 'pending' }) }))
    const step = await t.step()
    assert.equal(step.outcome?.kind, 'posted')
    assert.equal(step.outcome?.holdsApproval, undefined)
  })
})

describe('nothing posted on a bot’s pull request orders the bot about', () => {
  const ORDER = '@dependabot recreate'
  const ordering = {
    title: ORDER,
    body: `${ORDER}\n\n- ${ORDER}\n> ${ORDER}\n\n\`\`\`\n${ORDER}\n\`\`\``,
  }
  /** What the real validator makes of model output that carries the order in every text a finding has. */
  const planted = (): Finding[] => {
    const raw = (id: string, severity: string, line: number) =>
      rawFinding(id, {
        severity,
        line,
        title: `${id} ${ORDER}`,
        body: ordering.body,
        evidence: ORDER,
        suggestion: ORDER,
        diagram: `job => ${ORDER}\n  |\n  v\n* ${ORDER}`,
      })
    const result = validateFindings(
      { findings: [raw('b1', 'blocker', 11), raw('m1', 'major', 12), raw('n1', 'nit', 13)] },
      parseDiff(SMALL_DIFF),
      { pass: 'reviewer', lens: 'correctness' },
    )
    assert.ok(result.ok)
    assert.equal(result.value.findings.length, 3)
    return result.value.findings
  }
  const setups: [string, Setup][] = [
    ['a Comment', { publish: 'post' }],
    ['a draft', { publish: 'draft' }],
    ['a request for changes', { publish: 'post', requestChanges: true }],
    ['a clean Comment', { publish: 'post', approve: true, outcome: outcomeOf({}) }],
  ]

  for (const [name, setup] of setups) {
    it(name, async () => {
      const t = build(
        bot(
          {
            outcome: outcomeOf({ kept: planted(), diff: SMALL_DIFF }),
            jobTitle: ORDER,
            ...setup,
          },
          { title: ORDER, body: ordering.body },
        ),
      )
      await t.step()
      const sent = [...t.w.commented(), ...t.w.created(), ...t.w.changed()]
      assert.ok(sent.length > 0, 'something was posted')
      const all = JSON.stringify(sent)
      if (name !== 'a clean Comment') assert.match(all, /dependabot/, 'the planted text got there')
      for (const text of sent.flatMap((r) => [r.body ?? '', ...r.comments.map((c) => c.body)])) {
        // a mention in a code span is no mention, and the span's closing mark parts the name from the word
        assert.doesNotMatch(text, /@dependabot[^\S\n]*[a-z]/i, text)
        assert.doesNotMatch(text, /^([\s>#+*-]|\d+[.)])*[@/!][A-Za-z]/m, text)
      }
    })
  }
})

describe('a dependency update’s description, with its release notes', () => {
  // the shape of a real grouped update, with every package and person renamed
  const body = readFileSync(join(process.cwd(), 'tests/fixtures/botDescription.txt'), 'utf8')
  const title = 'chore(deps-dev): bump the npm-dependencies group with 3 updates'

  it('matches nothing in the safety scan, and reaches the intent pass whole', () => {
    const scan = scanPreTrust({ title, body, commitMessages: [title], diff: SMALL_DIFF })
    assert.deepEqual([scan.hit, scan.signals], [false, []])
    const prompt = intentPrompt({
      title,
      body,
      commitMessages: [title],
      diff: SMALL_DIFF,
      paths: ['src/a.ts'],
    })
    assert.ok(prompt.includes(shownText(body)))
  })
})
