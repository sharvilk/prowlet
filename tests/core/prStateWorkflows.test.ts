// Required workflows of a ruleset, through `readPrState` with a scripted GitHub: which run counts for the rule,
// what each result of it does to an approval, and the one extra request.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  notApprovedSentence,
  onlyChecksRunning,
  publicNotApprovedSentence,
  publicStateLines,
} from '../../src/core/approvalGates.js'
import { GithubError } from '../../src/core/github-errors.js'
import { stateBlocks, stateNotes } from '../../src/core/prState.js'
import type { PrState } from '../../src/core/prState.js'
import { MAX_LIST_PAGES, readPrState } from '../../src/core/prStateReader.js'
import { evaluateWorkflows, parseWorkflowRunsPage } from '../../src/core/prStateWorkflows.js'
import type { WorkflowRun } from '../../src/core/prStateWorkflows.js'
import { json } from '../fake-github.js'
import {
  GUARD,
  HEAD,
  NUMBER,
  REPO,
  notProtected,
  ok,
  ownRun,
  requiredRun,
  rulesWith,
  run,
  scenario,
  workflowRunsBody,
  workflowsRule,
} from '../fixtures/prState.js'

type Over = NonNullable<Parameters<typeof scenario>[0]>

const RUNS_PATH = `/repos/${REPO}/actions/runs`
const rules = (...paths: Parameters<typeof workflowsRule>) => ok([workflowsRule(...paths)])
const checkRuns = (...runs: ReturnType<typeof run>[]) =>
  ok({ total_count: runs.length, check_runs: runs })

const read = (over: Over): Promise<PrState> =>
  readPrState(
    scenario({
      rules: rules(GUARD),
      classic: notProtected,
      runs: checkRuns(),
      status: ok({ state: 'success', total_count: 0, statuses: [] }),
      ...over,
    }),
    REPO,
    NUMBER,
  )
const withRuns = (...runs: unknown[]): Promise<PrState> =>
  read({ workflowRuns: ok(workflowRunsBody(...runs)) })
const blocking = (state: PrState): (string | undefined)[] =>
  stateBlocks(state).map((n) => n.because)

const NOT_PASSED = 'the required workflow guard.yml has not passed'
const NOT_REPORTED = 'the required workflow guard.yml has not reported'
const UNREAD = 'whether the required workflow guard.yml passed could not be read'
const TOO_MANY =
  'there are too many workflow runs to tell whether the required workflow guard.yml passed'

describe('a required workflow and the run that counts for it', () => {
  it('passes with the newest required run at the head completed with success', async () => {
    const state = await withRuns(requiredRun())
    assert.equal(state.mergeGates, false)
    assert.equal(state.requiredWorkflow, null)
    assert.deepEqual(blocking(state), [])
  })

  it('reads the runs of the head with one request, and only where the rule exists', async () => {
    const gh = scenario({ rules: rules(GUARD), workflowRuns: ok(workflowRunsBody(requiredRun())) })
    await readPrState(gh, REPO, NUMBER)
    assert.deepEqual(gh.paths(RUNS_PATH), [`${RUNS_PATH}?head_sha=${HEAD}&per_page=100&page=1`])
    const without = scenario()
    await readPrState(without, REPO, NUMBER)
    assert.deepEqual(without.paths(RUNS_PATH), [])
  })

  for (const conclusion of [
    'failure',
    'cancelled',
    'timed_out',
    'action_required',
    'startup_failure',
    'stale',
  ]) {
    it(`a run that ended ${conclusion} blocks`, async () => {
      assert.deepEqual(blocking(await withRuns(requiredRun({ conclusion }))), [NOT_PASSED])
    })
  }

  for (const [conclusion, said] of [
    ['skipped', 'was skipped'],
    ['neutral', 'ended neutral'],
  ] as const) {
    it(`a run that ${said} blocks, as PRowlet's own limit, and a posted Comment stays neutral`, async () => {
      const state = await withRuns(requiredRun({ conclusion }))
      const because = `the required workflow guard.yml ${said}, which PRowlet does not count as passed`
      assert.deepEqual(blocking(state), [because])
      assert.equal(stateBlocks(state)[0]?.ownLimit, true)
      const notes = stateNotes(state, true)
      assert.equal(notApprovedSentence('state', notes), because)
      assert.equal(publicNotApprovedSentence('state', notes), 'approving is left to the reviewer')
      assert.ok(
        !publicStateLines(notes, 'approving is left to the reviewer').join().includes('guard'),
      )
    })
  }

  for (const status of ['queued', 'in_progress', 'waiting', 'requested', 'pending']) {
    it(`a ${status} run counts as checks still running`, async () => {
      const state = await withRuns(requiredRun({ status, conclusion: null }))
      assert.equal(state.checks, 'pending')
      assert.equal(state.requiredWorkflow, null)
      assert.equal(onlyChecksRunning(stateNotes(state, true)), true)
    })
  }

  it('no run at all blocks', async () => {
    assert.deepEqual(blocking(await withRuns()), [NOT_REPORTED])
  })

  it('a re-run after a failure counts as its newest attempt', async () => {
    const state = await withRuns(requiredRun({ run_attempt: 2 }))
    assert.deepEqual(blocking(state), [])
  })

  it('the newest run counts, in either order', async () => {
    const old = requiredRun({ id: 1 })
    const failed = requiredRun({ id: 2, conclusion: 'failure' })
    assert.deepEqual(blocking(await withRuns(failed, old)), [NOT_PASSED])
    assert.deepEqual(blocking(await withRuns(old, failed)), [NOT_PASSED])
    const green = requiredRun({ id: 3 })
    assert.deepEqual(blocking(await withRuns(failed, green)), [])
  })

  it('a run of another event, or on another head, is not it', async () => {
    for (const over of [
      { event: 'push' },
      { event: 'workflow_dispatch' },
      { head_sha: 'f'.repeat(40) },
    ]) {
      assert.deepEqual(blocking(await withRuns(requiredRun(over))), [NOT_REPORTED])
    }
  })

  it('a pull_request_target run counts, and so does a path that names its ref', async () => {
    assert.deepEqual(blocking(await withRuns(requiredRun({ event: 'pull_request_target' }))), [])
    const path = `${GUARD}@refs/heads/main`
    assert.deepEqual(blocking(await withRuns(requiredRun({ path }))), [])
  })

  const lookAlikes: [string, Record<string, unknown>][] = [
    ['at the head, under the same path', {}],
    ['run from the base', { event: 'pull_request_target' }],
    ['renamed', { path: '.github/workflows/guard-2.yml', name: 'guard' }],
    ['in another case', { path: '.github/workflows/Guard.yml' }],
  ]
  for (const [name, over] of lookAlikes) {
    it(`the author's own file ${name} does not stand in for the required one`, async () => {
      assert.deepEqual(blocking(await withRuns(ownRun(over))), [NOT_REPORTED])
      // nor does it hide what the required run says
      const failed = requiredRun({ conclusion: 'failure' })
      assert.deepEqual(blocking(await withRuns(ownRun(over), failed)), [NOT_PASSED])
      assert.deepEqual(
        blocking(await withRuns(ownRun({ ...over, conclusion: 'failure' }), requiredRun())),
        [],
      )
    })
  }

  it('a required run of another repository, or of another path, is not it', async () => {
    const other = 'https://api.github.com/repos/acme/web/actions/required_workflows/77'
    assert.deepEqual(blocking(await withRuns(requiredRun({ workflow_url: other }))), [NOT_REPORTED])
    const path = '.github/workflows/Guard.yml'
    assert.deepEqual(blocking(await withRuns(requiredRun({ path }))), [NOT_REPORTED])
    const wrong = `https://api.github.com/repos/${REPO}/actions/required_workflows/78`
    assert.deepEqual(blocking(await withRuns(requiredRun({ workflow_url: wrong }))), [NOT_REPORTED])
  })

  it('two required workflows of one path cannot be told apart, so it blocks', async () => {
    const state = await withRuns(requiredRun(), requiredRun({ id: 901, workflow_id: 79 }))
    assert.deepEqual(blocking(state), [UNREAD])
    const both = rules({ path: GUARD, repository_id: 1 }, { path: GUARD, repository_id: 2 })
    const listed = await read({ rules: both, workflowRuns: ok(workflowRunsBody(requiredRun())) })
    assert.equal(listed.mergeGates, true)
    assert.ok(stateBlocks(listed).length > 0)
  })
})

describe('the repository name in a run’s address', () => {
  const required = [{ path: GUARD, repositoryId: 6001 }]
  const held = (url: string, repo: string): unknown => {
    const runs = parseWorkflowRunsPage(workflowRunsBody(requiredRun({ workflow_url: url }))).items
    return evaluateWorkflows(required, runs as WorkflowRun[], repo, HEAD).hold
  }
  const address = (repo: string): string =>
    `https://api.github.com/repos/${repo}/actions/required_workflows/77`

  it('is compared without regard to case, whichever side has the capitals', () => {
    assert.equal(held(address('Acme-Org/API'), 'acme-org/api'), null)
    assert.equal(held(address('acme-org/api'), 'Acme-Org/API'), null)
  })
})

describe('more runs than one page', () => {
  const next = { link: '<https://api.github.com/x?page=2>; rel="next"' }
  const filler = Array.from({ length: 100 }, (_, i) => ownRun({ id: 1000 + i }))

  it('reads the following pages', async () => {
    const gh = scenario({ rules: rules(GUARD), classic: notProtected })
    gh.on(RUNS_PATH, (path) =>
      path.endsWith('&page=1')
        ? json(200, { total_count: 101, workflow_runs: filler }, next)
        : json(200, { total_count: 101, workflow_runs: [requiredRun()] }),
    )
    const state = await readPrState(gh, REPO, NUMBER)
    assert.equal(state.requiredWorkflow, null)
    assert.equal(gh.paths(RUNS_PATH).length, 2)
  })

  it('stops at the page limit and says there are too many to read', async () => {
    const body = { total_count: 5000, workflow_runs: [requiredRun()] }
    const gh = scenario({
      rules: rules(GUARD),
      classic: notProtected,
      workflowRuns: ok(body, next),
    })
    const state = await readPrState(gh, REPO, NUMBER)
    assert.equal(gh.paths(RUNS_PATH).length, MAX_LIST_PAGES)
    assert.deepEqual(blocking(state), [TOO_MANY])
    assert.equal(stateBlocks(state)[0]?.ownLimit, true)
  })

  it('says the same when GitHub counts more than it lists', async () => {
    const state = await read({
      workflowRuns: ok({ total_count: 5000, workflow_runs: [requiredRun()] }),
    })
    assert.deepEqual(blocking(state), [TOO_MANY])
  })
})

describe('several required workflows', () => {
  const SCAN = '.github/workflows/scan.yml'
  const scan = (over: Record<string, unknown> = {}) =>
    requiredRun({ id: 950, workflow_id: 80, path: SCAN, ...over })
  const twoRules = ok([workflowsRule(GUARD), workflowsRule(SCAN)])
  const two = (...runs: unknown[]) =>
    read({ rules: twoRules, workflowRuns: ok(workflowRunsBody(...runs)) })

  it('all must pass, over one rule each or one rule for both', async () => {
    assert.deepEqual(blocking(await two(requiredRun(), scan())), [])
    assert.deepEqual(blocking(await two(requiredRun())), [
      'the required workflow scan.yml has not reported',
    ])
    assert.deepEqual(blocking(await two(requiredRun(), scan({ conclusion: 'failure' }))), [
      'the required workflow scan.yml has not passed',
    ])
    const one = await read({
      rules: rules(GUARD, SCAN),
      workflowRuns: ok(workflowRunsBody(scan())),
    })
    assert.deepEqual(blocking(one), [NOT_REPORTED])
  })

  it('a failed one is named over a running one', async () => {
    const state = await two(
      requiredRun({ status: 'in_progress', conclusion: null }),
      scan({ conclusion: 'failure' }),
    )
    assert.ok(blocking(state).includes('the required workflow scan.yml has not passed'))
    assert.equal(onlyChecksRunning(stateNotes(state, true)), false)
  })
})

describe('a required workflow that cannot be read', () => {
  const cases: [string, NonNullable<Over['workflowRuns']>][] = [
    ['the request fails', json(500, { message: 'boom' })],
    ['the token may not read runs', json(403, { message: 'Forbidden' })],
    ['the answer is not a list', ok({ total_count: 0 })],
    ['the count does not match the list', ok({ total_count: 2, workflow_runs: [requiredRun()] })],
    ['the answer has no count', ok({ workflow_runs: [requiredRun()] })],
    ['an entry is not a run', ok(workflowRunsBody(requiredRun(), 'x'))],
    ['a run has no id', ok(workflowRunsBody(requiredRun({ id: undefined })))],
    ['a status is not one known', ok(workflowRunsBody(requiredRun({ status: 'surprise' })))],
    [
      'a conclusion is not one known',
      ok(workflowRunsBody(requiredRun({ conclusion: 'surprise' }))),
    ],
  ]
  for (const [name, workflowRuns] of cases) {
    it(`${name}: blocks, as a limit of PRowlet's own reading`, async () => {
      const state = await read({ workflowRuns })
      assert.deepEqual(blocking(state), [UNREAD])
      assert.equal(stateBlocks(state)[0]?.ownLimit, true)
      assert.equal(
        publicNotApprovedSentence('state', stateNotes(state, true)),
        'approving is left to the reviewer',
      )
    })
  }

  it('a rate limit is passed on, not read as a workflow that cannot be read', async () => {
    const limited = json(403, { message: 'slow down' }, { 'x-ratelimit-remaining': '0' })
    await assert.rejects(
      read({ workflowRuns: limited }),
      (error) => error instanceof GithubError && error.kind === 'rate_limited',
    )
  })

  it('an unreadable rule list leaves the checks unreadable and asks for no runs', async () => {
    const gh = scenario({ rules: json(500, { message: 'boom' }), classic: notProtected })
    const state = await readPrState(gh, REPO, NUMBER)
    assert.equal(state.checks, 'unreadable')
    assert.deepEqual(gh.paths(RUNS_PATH), [])
  })

  for (const [name, workflows] of [
    ['no list', undefined],
    ['an empty list', []],
    ['an entry with no path', [{ repository_id: 1 }]],
    ['an entry with no repository', [{ path: GUARD }]],
  ] as const) {
    it(`a workflows rule with ${name} cannot be judged`, async () => {
      const bad = ok([{ type: 'workflows', parameters: { workflows } }])
      const state = await read({ rules: bad, workflowRuns: ok(workflowRunsBody(requiredRun())) })
      assert.equal(state.mergeGates, true)
      assert.ok(stateBlocks(state).length > 0)
    })
  }
})

describe('a required workflow beside the other rules', () => {
  const both = ok([workflowsRule(GUARD), ...rulesWith(null, { contexts: ['build'] })])
  const green = ok(workflowRunsBody(requiredRun()))

  it('needs the required checks as well', async () => {
    const passed = await read({
      rules: both,
      runs: checkRuns(run('build', 'completed', 'success', 1)),
      workflowRuns: green,
    })
    assert.equal(passed.checks, 'passing')
    assert.deepEqual(blocking(passed), [])
    const missing = await read({ rules: both, workflowRuns: green })
    assert.deepEqual(blocking(missing), ['a required check has not reported'])
  })

  it('code scanning and required deployments still block', async () => {
    for (const type of ['code_scanning', 'required_deployments']) {
      const state = await read({
        rules: ok([workflowsRule(GUARD), { type, parameters: {} }]),
        workflowRuns: green,
      })
      assert.equal(state.mergeGates, true)
      assert.ok(stateBlocks(state).length > 0)
    }
  })

  it('names the file only when its name is made of plain characters', async () => {
    const path = '.github/workflows/guard check](x).yml'
    const state = await read({ rules: rules(path) })
    assert.deepEqual(blocking(state), ['a required workflow has not reported'])
    assert.ok(!stateNotes(state).some((n) => n.text.includes(']')))
  })
})
