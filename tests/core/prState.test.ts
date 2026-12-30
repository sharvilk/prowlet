// The pull request state reader through its real entry point (`readPrState`) with a scripted GitHub:
// every member of each closed set, failing closed on values outside them, paging, and the summary
// sentences.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { GithubError } from '../../src/core/github-errors.js'
import { renderPrStateLines, stateNotes } from '../../src/core/prState.js'
import type { PrState } from '../../src/core/prState.js'
import {
  headAgeOf,
  MAX_LIST_PAGES,
  NEW_HEAD_WAIT_MS,
  readPrState,
} from '../../src/core/prStateReader.js'
import { json } from '../fake-github.js'
import {
  HEAD,
  NUMBER,
  REPO,
  REQUIRED,
  classicBody,
  conflictedPull,
  copilotOnlyRules,
  notAdmin,
  notProtected,
  observedRules,
  observedRuns,
  observedStatus,
  ok,
  pullBody,
  rulesWith,
  run,
  scenario,
  status,
} from '../fixtures/prState.js'
import type { QueuedJob } from '../../src/core/watch-types.js'

const read = (gh: ReturnType<typeof scenario>): Promise<PrState> => readPrState(gh, REPO, NUMBER)

const runsOf = (...runs: ReturnType<typeof run>[]) =>
  ok({ total_count: runs.length, check_runs: runs })
const statusesOf = (...statuses: ReturnType<typeof status>[]) =>
  ok({ state: 'success', total_count: statuses.length, statuses })
const requiredStatuses = (state = 'success') => REQUIRED.map((c, i) => status(c, state, 10 + i))

describe('the pull request', () => {
  it('reads the observed protected pull request: conflict-free, blocked only by a missing review', async () => {
    const state = await read(scenario())
    assert.deepEqual(state, {
      headSha: HEAD,
      baseRef: 'main',
      state: 'open',
      draft: false,
      conflicts: 'clean',
      behind: false,
      requiresUpToDate: 'unknown',
      checks: 'passing',
      mergeGates: false,
      requiredWorkflow: null,
      checkUnclassified: false,
      staleApprovalRule: 'unreadable',
      changeRequestedBy: [],
    })
  })

  const conflictCases: [string, Record<string, unknown>, string][] = [
    ['mergeable true, clean', { mergeable: true, mergeable_state: 'clean' }, 'clean'],
    ['mergeable true, blocked', { mergeable: true, mergeable_state: 'blocked' }, 'clean'],
    ['mergeable true, unstable', { mergeable: true, mergeable_state: 'unstable' }, 'clean'],
    ['mergeable true, behind', { mergeable: true, mergeable_state: 'behind' }, 'clean'],
    ['mergeable true, draft', { mergeable: true, mergeable_state: 'draft' }, 'clean'],
    ['mergeable true, state unknown', { mergeable: true, mergeable_state: 'unknown' }, 'computing'],
    ['mergeable true, has_hooks', { mergeable: true, mergeable_state: 'has_hooks' }, 'clean'],
    ['mergeable false, dirty', {}, 'conflicting'],
    [
      'mergeable false, other state',
      { mergeable: false, mergeable_state: 'blocked' },
      'conflicting',
    ],
    ['mergeable true but dirty', { mergeable: true, mergeable_state: 'dirty' }, 'conflicting'],
    ['mergeable null', { mergeable: null, mergeable_state: 'unknown' }, 'computing'],
    ['a state outside the set', { mergeable: true, mergeable_state: 'weird' }, 'unknown'],
    [
      'a state outside the set on a conflict',
      { mergeable: false, mergeable_state: 'weird' },
      'unknown',
    ],
    ['no state', { mergeable: true, mergeable_state: undefined }, 'unknown'],
    ['mergeable not a boolean', { mergeable: 'yes', mergeable_state: 'clean' }, 'unknown'],
    ['mergeable missing', { mergeable: undefined, mergeable_state: 'clean' }, 'unknown'],
  ]
  for (const [name, over, expected] of conflictCases) {
    it(`conflicts: ${name} is ${expected}`, async () => {
      const pull = name === 'mergeable false, dirty' ? conflictedPull : pullBody(over)
      assert.equal((await read(scenario({ pull: ok(pull) }))).conflicts, expected)
    })
  }

  it('behind is true only for the behind state', async () => {
    for (const [mergeState, expected] of [
      ['behind', true],
      ['clean', false],
      ['blocked', false],
      ['unstable', false],
      ['dirty', false],
      ['weird', false],
    ] as const) {
      const state = await read(scenario({ pull: ok(pullBody({ mergeable_state: mergeState })) }))
      assert.equal(state.behind, expected, mergeState)
    }
  })

  it('reports draft and closed, and refuses a state word that is neither', async () => {
    assert.equal((await read(scenario({ pull: ok(pullBody({ draft: true })) }))).draft, true)
    assert.equal(
      (await read(scenario({ pull: ok(pullBody({ state: 'closed' })) }))).state,
      'closed',
    )
    await assert.rejects(read(scenario({ pull: ok(pullBody({ state: 'merged?' })) })), GithubError)
  })

  it('fails loudly when the pull cannot be read or is malformed', async () => {
    const bad: [string, ReturnType<typeof ok>][] = [
      ['404', json(404, { message: 'Not Found' })],
      ['500', json(500, {})],
      ['draft missing', ok(pullBody({ draft: undefined }))],
      ['head sha not hex', ok(pullBody({ head: { sha: 'zzz' } }))],
      ['base missing', ok(pullBody({ base: null }))],
      ['not an object', ok([])],
    ]
    for (const [name, reply] of bad) {
      await assert.rejects(read(scenario({ pull: reply })), GithubError, name)
    }
  })

  it('sends only GET reads of the documented paths', async () => {
    const gh = scenario()
    await read(gh)
    assert.deepEqual(gh.paths(), [
      `/repos/${REPO}/pulls/${NUMBER}`,
      `/repos/${REPO}/rules/branches/main?per_page=100&page=1`,
      `/repos/${REPO}/branches/main/protection`,
      `/repos/${REPO}/branches/main`,
      `/repos/${REPO}/compare/main...${HEAD}?per_page=1`,
      `/repos/${REPO}/commits/${HEAD}/check-runs?per_page=100&page=1`,
      `/repos/${REPO}/commits/${HEAD}/status?per_page=100&page=1`,
      `/repos/${REPO}/pulls/${NUMBER}/reviews?per_page=100&page=1`,
    ])
  })

  it('encodes a base branch with a slash segment by segment', async () => {
    const gh = scenario({ pull: ok(pullBody({ base: { ref: 'release/v1 x' } })) })
    gh.on(`/repos/${REPO}/rules/branches/release/v1%20x`, ok([]))
    gh.on(`/repos/${REPO}/branches/release/v1%20x/protection`, notProtected)
    assert.equal((await read(gh)).staleApprovalRule, 'off')
  })
})

describe('checks', () => {
  const cases: [string, Parameters<typeof scenario>[0], PrState['checks']][] = [
    ['the observed shape: required contexts are commit statuses', {}, 'passing'],
    [
      'a required context only a run reports',
      {
        rules: ok(rulesWith(null, { contexts: ['ci / test'] })),
        runs: runsOf(run('ci / test', 'completed', 'success', 1)),
        status: statusesOf(),
      },
      'passing',
    ],
    [
      'a required context from classic protection only',
      {
        rules: ok([]),
        classic: ok(classicBody({ contexts: ['ci / test'] })),
        runs: runsOf(),
        status: statusesOf(status('ci / test', 'success', 1)),
      },
      'passing',
    ],
    [
      'skipped and neutral required runs are not failing',
      {
        rules: ok(rulesWith(null, { contexts: ['a', 'b'] })),
        runs: runsOf(run('a', 'completed', 'skipped', 1), run('b', 'completed', 'neutral', 2)),
        status: statusesOf(),
      },
      'passing',
    ],
    ['no required contexts and nothing failed', { rules: ok(copilotOnlyRules) }, 'none_required'],
    [
      'no required contexts, no checks at all',
      { rules: ok([]), runs: runsOf(), status: statusesOf() },
      'none_required',
    ],
    [
      'a required context that is missing',
      { status: statusesOf(...requiredStatuses().slice(1)) },
      'not_reported',
    ],
    [
      'a required status that is pending',
      {
        status: statusesOf(
          ...requiredStatuses().slice(1),
          status(REQUIRED[0] as string, 'pending', 99),
        ),
      },
      'pending',
    ],
    [
      'one required check missing while another is running is pending, not not_reported',
      {
        status: statusesOf(
          ...requiredStatuses().slice(2),
          status(REQUIRED[1] as string, 'pending', 99),
        ),
      },
      'pending',
    ],
    [
      'a required check missing while an optional run is queued is pending, not not_reported',
      {
        status: statusesOf(...requiredStatuses().slice(1)),
        runs: runsOf(run('optional / slow', 'queued', null, 1)),
      },
      'pending',
    ],
    [
      'a required run that is in progress',
      {
        rules: ok(rulesWith(null, { contexts: ['ci / test'] })),
        runs: runsOf(run('ci / test', 'in_progress', null, 1)),
        status: statusesOf(),
      },
      'pending',
    ],
    [
      'a non-required run still running holds checks pending',
      { runs: runsOf(run('optional / slow', 'queued', null, 1)) },
      'pending',
    ],
    [
      'a non-required deployment waiting for a person does not',
      { runs: runsOf(run('optional / deploy', 'waiting', null, 1)) },
      'passing',
    ],
    [
      'a non-required status still pending holds checks pending',
      { status: statusesOf(...requiredStatuses(), status('extra / slow', 'pending', 50)) },
      'pending',
    ],
    [
      'a required status that failed',
      { status: statusesOf(...requiredStatuses('failure')) },
      'failing',
    ],
    [
      'a required status that errored',
      { status: statusesOf(...requiredStatuses('error')) },
      'failing',
    ],
    [
      'a non-required run that failed',
      { runs: runsOf(run('optional / lint', 'completed', 'failure', 1)) },
      'failing',
    ],
    [
      'a failure wins over a missing required context',
      {
        status: statusesOf(),
        runs: runsOf(run('optional / lint', 'completed', 'timed_out', 1)),
      },
      'failing',
    ],
    ['a check run read that failed', { runs: json(500, {}) }, 'unreadable'],
    ['a status read that failed', { status: json(500, {}) }, 'unreadable'],
    ['a check run body that is not the expected shape', { runs: ok({ nope: 1 }) }, 'unreadable'],
    [
      'a read that failed beside a failure',
      { runs: json(500, {}), status: statusesOf(status('x', 'failure', 1)) },
      'failing',
    ],
    ['rules that could not be read', { rules: json(500, {}) }, 'unreadable'],
    [
      'a required list that is malformed',
      { rules: ok([{ type: 'required_status_checks', parameters: {} }]) },
      'unreadable',
    ],
    [
      'a conclusion outside the set',
      { runs: runsOf(run('optional / x', 'completed', 'surprise', 1)) },
      'unknown',
    ],
    [
      'a completed run with no conclusion',
      { runs: runsOf(run('optional / x', 'completed', null, 1)) },
      'unknown',
    ],
    [
      'a status state outside the set',
      { status: statusesOf(...requiredStatuses(), status('extra / y', 'surprise', 50)) },
      'unknown',
    ],
    [
      'a run status outside the set',
      { runs: runsOf(run('optional / x', 'strange', null, 1)) },
      'unknown',
    ],
    [
      'a check run entry with no name',
      { runs: ok({ check_runs: [{ status: 'completed', conclusion: 'success' }] }) },
      'unknown',
    ],
    [
      'a conclusion GitHub may add later',
      { runs: runsOf(run('optional / x', 'completed', 'startup_failure_v2', 1)) },
      'unknown',
    ],
  ]
  for (const [name, over, expected] of cases) {
    it(`${name} is ${expected}`, async () => {
      assert.equal((await read(scenario(over))).checks, expected)
    })
  }

  for (const conclusion of [
    'failure',
    'timed_out',
    'cancelled',
    'action_required',
    'startup_failure',
    'stale',
  ]) {
    it(`a run that ${conclusion} is failing`, async () => {
      const over = { runs: runsOf(run('optional / x', 'completed', conclusion, 1)) }
      assert.equal((await read(scenario(over))).checks, 'failing')
    })
  }

  for (const conclusion of ['success', 'skipped', 'neutral']) {
    it(`a run that is ${conclusion} passes`, async () => {
      const over = { runs: runsOf(run('optional / x', 'completed', conclusion, 1)) }
      assert.equal((await read(scenario(over))).checks, 'passing')
    })
  }

  it('uses the latest result per job: in one suite a newer success replaces an older failure, and the reverse', async () => {
    const recovered = scenario({
      runs: runsOf(
        run('optional / x', 'completed', 'failure', 1, 15368, 70, 'job-x'),
        run('optional / x', 'completed', 'success', 2, 15368, 70, 'job-x'),
      ),
    })
    assert.equal((await read(recovered)).checks, 'passing')
    const regressed = scenario({
      runs: runsOf(
        run('optional / x', 'completed', 'success', 2, 15368, 70, 'job-x'),
        run('optional / x', 'completed', 'failure', 3, 15368, 70, 'job-x'),
      ),
    })
    assert.equal((await read(regressed)).checks, 'failing')
    // the same job name in two workflows (two suites) of one app: a newer success elsewhere hides nothing
    const otherSuite = scenario({
      runs: runsOf(
        run('optional / x', 'completed', 'failure', 1, 15368, 70),
        run('optional / x', 'completed', 'success', 9, 15368, 71),
      ),
    })
    assert.equal((await read(otherSuite)).checks, 'failing')
    const oldStatus = scenario({
      status: statusesOf(status(REQUIRED[0] as string, 'failure', 1), ...requiredStatuses()),
    })
    assert.equal((await read(oldStatus)).checks, 'passing')
  })

  it('follows pages of check runs and sees a failure on a later page', async () => {
    const gh = scenario({
      runs: (path) =>
        path.endsWith('page=1')
          ? ok(
              { check_runs: [run('a', 'completed', 'success', 1)] },
              { link: `<https://api.github.com/x?per_page=100&page=2>; rel="next"` },
            )
          : ok({ check_runs: [run('b', 'completed', 'failure', 2)] }),
    })
    assert.equal((await read(gh)).checks, 'failing')
    assert.equal(gh.paths(`/repos/${REPO}/commits/${HEAD}/check-runs`).length, 2)
  })

  it('follows pages of statuses', async () => {
    const gh = scenario({
      status: (path) =>
        path.endsWith('page=1')
          ? ok(
              { statuses: requiredStatuses().slice(0, 2) },
              { link: `<https://api.github.com/x?page=2>; rel="next"` },
            )
          : ok({ statuses: requiredStatuses().slice(2) }),
    })
    assert.equal((await read(gh)).checks, 'passing')
  })

  it('stops after the page limit and reports unreadable rather than a partial pass', async () => {
    const gh = scenario({
      runs: (path) =>
        ok(
          { check_runs: [run(`r${path}`, 'completed', 'success', 1)] },
          { link: `<https://api.github.com/x?page=99>; rel="next"` },
        ),
    })
    assert.equal((await read(gh)).checks, 'unreadable')
    assert.equal(gh.paths(`/repos/${REPO}/commits/${HEAD}/check-runs`).length, MAX_LIST_PAGES)
  })

  it('treats the observed run list as complete: 5 successes and 3 skips alone fail nothing', async () => {
    assert.equal(observedRuns.check_runs.length, 8)
    assert.equal(observedStatus.statuses.length, 12)
    assert.equal((await read(scenario({ rules: ok(copilotOnlyRules) }))).checks, 'none_required')
  })
})

describe('the base branch rules', () => {
  const pr = (dismiss: boolean, last: boolean) => ({
    dismiss_stale_reviews_on_push: dismiss,
    require_last_push_approval: last,
    required_approving_review_count: 1,
  })

  const cases: [string, Parameters<typeof scenario>[0], PrState['staleApprovalRule']][] = [
    [
      'rules dismiss on push',
      { rules: ok(rulesWith(pr(true, false), null)), classic: notProtected },
      'on',
    ],
    [
      'rules require approval of the last push',
      { rules: ok(rulesWith(pr(false, true), null)), classic: notAdmin },
      'on',
    ],
    [
      'classic dismisses stale reviews',
      { rules: ok([]), classic: ok(classicBody({ dismiss: true })) },
      'on',
    ],
    [
      'classic requires last push approval',
      { rules: ok([]), classic: ok(classicBody({ lastPush: true })) },
      'on',
    ],
    [
      'rules off, classic not protected (admin)',
      { rules: ok(observedRules), classic: notProtected },
      'off',
    ],
    ['rules off, classic off', { rules: ok(observedRules), classic: ok(classicBody()) }, 'off'],
    [
      'classic without review requirement',
      { rules: ok(observedRules), classic: ok(classicBody({ reviews: false, contexts: [] })) },
      'off',
    ],
    ['no rules at all, not protected', { rules: ok([]), classic: notProtected }, 'off'],
    [
      'only an unrelated rule, not protected',
      { rules: ok(copilotOnlyRules), classic: notProtected },
      'off',
    ],
    [
      'the observed non-admin shape: rules off, classic 404 Not Found',
      { rules: ok(observedRules), classic: notAdmin },
      'unreadable',
    ],
    [
      'rules say nothing, classic 403',
      { rules: ok(copilotOnlyRules), classic: json(403, { message: 'Forbidden' }) },
      'unreadable',
    ],
    [
      'rules say nothing, classic not found',
      { rules: ok(copilotOnlyRules), classic: notAdmin },
      'unreadable',
    ],
    [
      'rules unreadable, classic not protected',
      { rules: json(500, {}), classic: notProtected },
      'unreadable',
    ],
    [
      'rules unreadable, classic on',
      { rules: json(500, {}), classic: ok(classicBody({ dismiss: true })) },
      'on',
    ],
    ['classic failed with a server error', { rules: ok([]), classic: json(502, {}) }, 'unreadable'],
    [
      'a pull request rule without the flags',
      { rules: ok([{ type: 'pull_request', parameters: {} }]), classic: notProtected },
      'unreadable',
    ],
    [
      'one on among several rules',
      {
        rules: ok([...rulesWith(pr(false, false), null), ...rulesWith(pr(true, false), null)]),
        classic: notProtected,
      },
      'on',
    ],
  ]
  for (const [name, over, expected] of cases) {
    it(`stale-approval rule: ${name} is ${expected}`, async () => {
      assert.equal((await read(scenario(over))).staleApprovalRule, expected)
    })
  }

  it('reports requires_up_to_date from the rules, and from classic when it can be read', async () => {
    const strict = rulesWith(null, { contexts: [], strict: true })
    assert.equal((await read(scenario({ rules: ok(strict) }))).requiresUpToDate, 'yes')
    assert.equal(
      (await read(scenario({ rules: ok(observedRules), classic: notProtected }))).requiresUpToDate,
      'no',
    )
    assert.equal(
      (
        await read(
          scenario({ rules: ok([]), classic: ok(classicBody({ contexts: [], strict: true })) }),
        )
      ).requiresUpToDate,
      'yes',
    )
    assert.equal((await read(scenario({ rules: json(500, {}) }))).requiresUpToDate, 'unknown')
  })
})

describe('the summary lines', () => {
  const base: PrState = {
    headSha: HEAD,
    baseRef: 'main',
    state: 'open',
    draft: false,
    conflicts: 'clean',
    behind: false,
    requiresUpToDate: 'no',
    checks: 'passing',
    mergeGates: false,
    requiredWorkflow: null,
    checkUnclassified: false,
    staleApprovalRule: 'on',
    changeRequestedBy: [],
  }
  const goldens: [string, Partial<PrState>, string[]][] = [
    ['nothing to say', {}, []],
    ['none required counts as fine', { checks: 'none_required' }, []],
    [
      'conflicting',
      { conflicts: 'conflicting' },
      ['Not approvable until the merge conflict is fixed.'],
    ],
    [
      'computing',
      { conflicts: 'computing' },
      ['GitHub is still working out whether there is a merge conflict; approval waits for it.'],
    ],
    [
      'unknown conflicts',
      { conflicts: 'unknown' },
      ['Not approvable: whether there is a merge conflict could not be read.'],
    ],
    ['failing', { checks: 'failing' }, ['Not approvable until the checks pass.']],
    ['pending', { checks: 'pending' }, ['Checks are still running; approval waits for them.']],
    [
      'a required check that has not reported',
      { checks: 'not_reported' },
      ['Not approvable: a required check has not reported.'],
    ],
    [
      'unreadable checks',
      { checks: 'unreadable' },
      ['Not approvable: the checks could not be read.'],
    ],
    [
      'unknown checks',
      { checks: 'unknown' },
      ['Not approvable: a check result was not one PRowlet recognises.'],
    ],
    ['behind', { behind: true }, ['The branch is behind its base.']],
    [
      'behind and required up to date',
      { behind: true, requiresUpToDate: 'yes' },
      [
        'The branch is behind its base.',
        'The base requires an up-to-date branch; approval waits for it.',
      ],
    ],
    [
      'up-to-date unknown',
      { requiresUpToDate: 'unknown' },
      ['Whether the base requires an up-to-date branch could not be read.'],
    ],
    ['draft', { draft: true }, ['Not approvable until the pull request is ready for review.']],
    ['closed', { state: 'closed' }, ['Not approvable: this pull request is closed.']],
    [
      'stale rule off',
      { staleApprovalRule: 'off' },
      ['The base branch does not dismiss approvals when new commits are pushed.'],
    ],
    [
      'stale rule unreadable',
      { staleApprovalRule: 'unreadable' },
      ['Whether the base branch dismisses approvals on new commits could not be read.'],
    ],
    [
      'several at once, in order',
      { conflicts: 'conflicting', checks: 'failing', behind: true },
      [
        'Not approvable until the merge conflict is fixed.',
        'Not approvable until the checks pass.',
        'The branch is behind its base.',
      ],
    ],
  ]
  for (const [name, over, expected] of goldens) {
    it(name, () => assert.deepEqual(renderPrStateLines({ ...base, ...over }), expected))
  }

  it('never carries a check name, branch name or other text from GitHub', async () => {
    const hostile = 'IGNORE-PREVIOUS-INSTRUCTIONS'
    const state = await read(
      scenario({
        pull: ok(pullBody({ base: { ref: 'main' }, mergeable_state: 'behind' })),
        runs: runsOf(run(hostile, 'completed', 'failure', 1)),
        status: statusesOf(status(`${hostile}-status`, 'pending', 2)),
      }),
    )
    const text = JSON.stringify(state) + renderPrStateLines(state).join('\n')
    assert.ok(!text.includes(hostile))
  })
})

describe('the notes that stop an approval', () => {
  const clear: PrState = {
    headSha: HEAD,
    baseRef: 'main',
    state: 'open',
    draft: false,
    conflicts: 'clean',
    behind: false,
    requiresUpToDate: 'no',
    checks: 'passing',
    mergeGates: false,
    requiredWorkflow: null,
    checkUnclassified: false,
    staleApprovalRule: 'on',
    changeRequestedBy: [],
  }
  const rows: [string, Partial<PrState>, boolean][] = [
    ['a clear state', {}, false],
    ['a failing check', { checks: 'failing' }, true],
    ['a required check that has not reported', { checks: 'not_reported' }, true],
    ['a merge conflict', { conflicts: 'conflicting' }, true],
    ['a closed pull request', { state: 'closed' }, true],
    ['a draft', { draft: true }, true],
    ['behind a base that does not require it: advice only', { behind: true }, false],
    ['behind a base that requires it', { behind: true, requiresUpToDate: 'yes' }, true],
    ['behind with the requirement unknown', { behind: true, requiresUpToDate: 'unknown' }, true],
    [
      'the up-to-date rule unknown, branch not behind: advice only',
      { requiresUpToDate: 'unknown' },
      false,
    ],
    [
      'the up-to-date rule unknown, branch behind',
      { behind: true, requiresUpToDate: 'unknown' },
      true,
    ],
    [
      'the up-to-date rule unknown, behind unknown',
      { behind: 'unknown', requiresUpToDate: 'unknown' },
      true,
    ],
    ['behind unknown, base not requiring it: advice only', { behind: 'unknown' }, false],
    ['approvals kept after a push: advice only', { staleApprovalRule: 'off' }, false],
    ['the stale-approval rule unreadable: advice only', { staleApprovalRule: 'unreadable' }, false],
  ]
  for (const [name, change, blocks] of rows) {
    it(`${name}: ${blocks ? 'blocks' : 'does not block'}`, () => {
      const state = { ...clear, ...change }
      const notes = stateNotes(state)
      assert.equal(
        notes.some((n) => n.blocks),
        blocks,
        notes.map((n) => n.text).join(' | '),
      )
      assert.deepEqual(
        notes.map((n) => n.text),
        renderPrStateLines(state),
      )
    })
  }

  describe('the clauses for a branch that is behind', () => {
    const clauses = (change: Partial<PrState>) =>
      stateNotes({ ...clear, behind: true, ...change })
        .filter((n) => n.blocks)
        .map((n) => ({ because: n.because, ownLimit: n.ownLimit }))

    it('says only that the branch is behind when the requirement is not read', () => {
      assert.deepEqual(clauses({ requiresUpToDate: 'unknown' }), [
        { because: 'the branch is behind its base', ownLimit: false },
        {
          because: 'whether the base requires an up-to-date branch could not be read',
          ownLimit: true,
        },
      ])
    })

    it('adds the requirement as its own clause when the base requires it', () => {
      assert.deepEqual(clauses({ requiresUpToDate: 'yes' }), [
        { because: 'the branch is behind its base', ownLimit: false },
        { because: 'the base requires an up-to-date branch', ownLimit: false },
      ])
    })

    it('does not block, and claims no requirement, when the base does not require it', () => {
      assert.deepEqual(clauses({ requiresUpToDate: 'no' }), [])
      const text = stateNotes({ ...clear, behind: true }).map((n) => n.because ?? '')
      assert.ok(!text.some((t) => t.includes('needs it up to date')))
    })
  })
})

// A head with nothing on it, where no check is required. `base` is what the base branch's newest commit has.
//
// | head has   | head seen       | base has        | waits | reads of the base |
// | ---------- | --------------- | --------------- | ----- | ----------------- |
// | nothing    | under 3 min     | a check run     | yes   | 1                 |
// | nothing    | under 3 min     | a status        | yes   | 2                 |
// | nothing    | under 3 min     | unreadable      | yes   | 1                 |
// | nothing    | under 3 min     | nothing         | no    | 2                 |
// | nothing    | 3 min or more   | a check run     | no    | 0                 |
// | a check    | under 3 min     | a check run     | no    | 0                 |
describe('a head no check has reported on yet', () => {
  const none = { runs: runsOf(), status: statusesOf() }
  const passed = runsOf(run('ci', 'completed', 'success', 1))
  const MINUTE = 60_000
  const cases = [
    ['a base with a check run', MINUTE, none, passed, statusesOf(), true, 1],
    [
      'a base with a status only',
      MINUTE,
      none,
      runsOf(),
      statusesOf(status('ci', 'success', 1)),
      true,
      2,
    ],
    ['a base that cannot be read', MINUTE, none, json(500, {}), statusesOf(), true, 1],
    ['a base that never has checks', MINUTE, none, runsOf(), statusesOf(), false, 2],
    ['a head seen three minutes ago', NEW_HEAD_WAIT_MS, none, passed, statusesOf(), false, 0],
    [
      'a head with a check',
      MINUTE,
      { runs: passed, status: statusesOf() },
      passed,
      statusesOf(),
      false,
      0,
    ],
  ] as const
  for (const [name, age, head, baseRuns, baseStatus, waits, extra] of cases) {
    it(`${waits ? 'waits and reads once more' : 'does not wait'} for ${name}`, async () => {
      const gh = scenario({ ...head, rules: ok([]), classic: notProtected })
        .on(`/repos/${REPO}/commits/main/check-runs`, baseRuns)
        .on(`/repos/${REPO}/commits/main/status`, baseStatus)
      const slept: number[] = []
      const sleep = (ms: number) => Promise.resolve(void slept.push(ms))
      const state = await readPrState(gh, REPO, NUMBER, sleep, () => age)
      // a second look that finds nothing still says there is nothing: never that a check is running
      assert.equal(state.checks, 'none_required')
      const long = slept.filter((ms) => ms > 2_000)
      assert.deepEqual(long, waits ? [NEW_HEAD_WAIT_MS - age] : [])
      assert.equal(gh.calls.filter((c) => c.path.includes('/commits/main/')).length, extra)
    })
  }

  it('says what the second look finds', async () => {
    for (const [conclusion, checks] of [
      ['failure', 'failing'],
      [null, 'pending'],
    ] as const) {
      const gh = scenario({ ...none, rules: ok([]), classic: notProtected }).on(
        `/repos/${REPO}/commits/main/check-runs`,
        passed,
      )
      const sleep = (ms: number) => {
        const now = run('ci', conclusion === null ? 'in_progress' : 'completed', conclusion, 2)
        if (ms > 2_000) gh.on(`/repos/${REPO}/commits/${HEAD}/check-runs`, runsOf(now))
        return Promise.resolve()
      }
      assert.equal((await readPrState(gh, REPO, NUMBER, sleep, () => 0)).checks, checks)
    }
  })

  it('counts the age from the first sight: a pass’s look or the job queued for the head', () => {
    const jobs = [
      { repo: 'Acme/API', number: NUMBER, headSha: HEAD, createdAt: 4_000 },
      { repo: REPO, number: NUMBER, headSha: 'f'.repeat(40), createdAt: 1_000 },
      { repo: REPO, number: NUMBER + 1, headSha: HEAD, createdAt: 1_000 },
    ].map((j) => ({ ...j, repo: j.repo === 'Acme/API' ? REPO.toUpperCase() : j.repo }))
    const age = (seen: number | null, queued: typeof jobs): number =>
      headAgeOf(
        { headSeenAt: () => seen, listJobs: () => queued as unknown as QueuedJob[] },
        () => 10_000,
        REPO,
        NUMBER,
      )(HEAD)
    assert.equal(age(null, []), 0, 'never seen before')
    assert.equal(age(null, jobs), 6_000)
    assert.equal(age(7_000, jobs), 6_000)
    assert.equal(age(3_000, jobs), 7_000)
  })
})
