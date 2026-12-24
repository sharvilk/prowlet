// `pnpm push` (scripts/push.mjs), run as a person runs it, against real git repositories and a stand-in gh: what it
// refuses, what it pushes, what it prints, and that the trial branch never stays behind.

import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { rig, view, type Rig, type View } from './tryFirstRig.js'

const PR = 'https://github.com/acme/api/pull/5'
const GREEN = view('green')
const RED = view('red')
const running: View = {
  ...GREEN,
  status: 'in_progress',
  conclusion: '',
  jobs: GREEN.jobs.map((j) => ({ ...j, conclusion: '' })),
}
const unstarted: View = {
  ...GREEN,
  conclusion: 'failure',
  jobs: GREEN.jobs.map((j) => ({ ...j, conclusion: 'cancelled', steps: [] })),
}

let r: Rig
let head = ''
beforeEach(async () => {
  r = await rig()
  head = await r.git('rev-parse', 'HEAD')
})
afterEach(() => r.close())

/** Nothing reached the branch and no trial branch is left. */
const untouched = async (): Promise<void> => assert.equal(await r.branches(), 'main')

describe('pnpm push refuses', () => {
  const refused = async (words: RegExp): Promise<void> => {
    const result = await r.push()
    assert.equal(result.code, 1, result.out)
    assert.match(result.out, words)
  }

  it('a change that is not committed, untracked files too', async () => {
    writeFileSync(join(r.clone, 'loose'), 'x')
    await refused(/^push: there are changes that are not committed/)
    await untouched()
    assert.deepEqual(r.calls(), [], 'GitHub was not asked')
  })

  it('a detached head', async () => {
    await r.git('switch', '-q', '--detach')
    await refused(/HEAD is detached/)
    await untouched()
  })

  it('main, and a trial branch', async () => {
    await r.git('switch', '-q', 'main')
    await refused(/this is main, which only a pull request changes/)
    await r.git('switch', '-qc', 'try/y')
    await refused(/try\/y is a trial branch/)
    await untouched()
  })

  it('a branch that does not contain origin/main, as origin has it now', async () => {
    await r.git('switch', '-q', 'main')
    await r.commit('later')
    await r.git('push', '-q', 'origin', 'main')
    await r.git('reset', '-q', '--hard', 'HEAD~1')
    await r.git('switch', '-q', 'feature/x')
    await refused(/feature\/x does not contain origin\/main\. Bring main in first/)
    await untouched()
  })

  it('a branch origin has commits of that this one does not, and does not force', async () => {
    await r.git('switch', '-qc', 'other')
    const theirs = await r.commit('theirs')
    await r.git('push', '-q', 'origin', 'other:feature/x')
    await r.git('switch', '-q', 'feature/x')
    r.play({ checks: ['green'] })
    await refused(/origin\/feature\/x has commits this branch does not have.*never forces/)
    assert.equal(await r.there('feature/x'), theirs)
  })

  it('when GitHub cannot be asked, or answers what cannot be read', async () => {
    for (const answer of ['down', 'garbage']) {
      r.play({ checks: [answer] })
      await refused(/^push: (gh api failed|the list of check runs is not JSON)/)
      await untouched()
    }
  })

  it('a clone whose origin is not on github.com', async () => {
    await r.git('remote', 'set-url', 'origin', r.origin)
    await refused(/origin is not a github\.com repository/)
  })
})

describe('pnpm push', () => {
  it('pushes a commit that already has a green CI run at once, with no trial', async () => {
    r.play({ checks: ['green'], pr: PR })
    const result = await r.push()
    assert.equal(result.code, 0, result.out)
    assert.equal(await r.there('feature/x'), head)
    assert.equal(await r.branches(), 'feature/x main')
    assert.match(result.out, /CI has already passed/)
    assert.ok(result.out.includes(`pull request: ${PR}`), result.out)
    assert.ok(!r.calls().some((call) => call.startsWith('run ')), 'no run was looked for')
    assert.equal(await r.git('rev-parse', '--abbrev-ref', '@{upstream}'), 'origin/feature/x')
  })

  it('says so when origin already has the commit', async () => {
    await r.git('push', '-q', 'origin', 'feature/x')
    const result = await r.push()
    assert.equal(result.code, 0, result.out)
    assert.match(result.out, /already has .*nothing to push/)
  })

  it('tries the commit on try/<branch>-<sha>, waits, pushes the branch when green and deletes the trial', async () => {
    const during = join(r.dir, 'during')
    r.play({
      views: [running, running, GREEN],
      lists: [[], [], [7]],
      meanwhile: `git ls-remote --heads origin | grep -c refs/heads/try/ > '${during}'`,
    })
    const result = await r.push()
    assert.equal(result.code, 0, result.out)
    const trial = `try/feature/x-${head.slice(0, 9)}`
    assert.ok(result.out.includes(`trying ${head.slice(0, 9)} on ${trial}`), result.out)
    assert.equal((await r.tried('hash-object', during)).code, 0, 'the trial was on origin')
    assert.equal(await r.there('feature/x'), head)
    assert.equal(await r.branches(), 'feature/x main')
    assert.equal(result.out.match(/waiting for the robot/g)?.length, 1, 'one line, not one a poll')
    assert.equal(result.out.match(/CI in_progress:/g)?.length, 1)
    assert.match(result.out, /no pull request yet: gh pr create/)
    assert.ok(r.calls().some((c) => c.includes(`--branch ${trial} --event workflow_dispatch`)))
  })

  it('pushes the commit that was tried, not one made while it waited', async () => {
    r.play({
      views: [GREEN],
      meanwhile: 'echo later > later && git add later && git commit -qm later',
    })
    const result = await r.push()
    assert.equal(result.code, 0, result.out)
    assert.equal(await r.there('feature/x'), head)
  })

  it('does not take an earlier run of the same commit for this trial', async () => {
    r.play({ lists: [[3], [3], [7, 3]], views: [GREEN] })
    const result = await r.push()
    assert.equal(result.code, 0, result.out)
    assert.ok(r.calls().every((c) => !c.startsWith('run view 3 ')))
    assert.ok(r.calls().some((c) => c.startsWith('run view 7 ')))
  })

  it('red: names each failed job, its step and its two failed tests, and leaves the branch alone', async () => {
    r.play({ views: [RED] })
    const result = await r.push()
    assert.equal(result.code, 1, result.out)
    assert.match(result.out, /CI failed for [0-9a-f]{9}; origin\/feature\/x was not changed/)
    for (const node of [22, 24]) {
      const block =
        `  build & test (node ${node}): failed at "Run pnpm test"\n` +
        '    - has a phrase of its own, short enough to show whole\n' +
        '    - leaves every prompt byte for byte as it was when there are no notes\n'
      assert.ok(result.out.includes(block), result.out)
    }
    assert.doesNotMatch(result.out, /after a Comment was posted|every reason an item/)
    assert.match(result.out, /run: https:\/\/github\.com\/.*\/runs\/51664154102/)
    await untouched()
  })

  it('red when a run succeeds without one of the required jobs', async () => {
    r.play({ views: [{ ...GREEN, jobs: GREEN.jobs.filter((j) => !j.name.startsWith('leak')) }] })
    const result = await r.push()
    assert.equal(result.code, 1, result.out)
    assert.match(result.out, /without running leak scan \(tracked files\)/)
    await untouched()
  })

  it('waits for the re-run of a run GitHub never started, and gives up on attempt 4', async () => {
    r.play({ views: [unstarted, { ...GREEN, attempt: 2 }] })
    const again = await r.push()
    assert.equal(again.code, 0, again.out)
    assert.match(again.out, /GitHub never started a job; waiting for ci-rerun\.yml/)

    await r.commit('three')
    r.play({ views: [{ ...unstarted, attempt: 4 }] })
    const over = await r.push()
    assert.equal(over.code, 1, over.out)
    assert.match(over.out, /build & test \(node 22\): GitHub never started it/)
    assert.equal(await r.there('feature/x'), head)
  })

  it('keeps asking while GitHub is unreachable or unreadable, and says so', async () => {
    r.play({ lists: [[], 'down', 'down', [7]], views: ['down', 'garbage', GREEN] })
    const result = await r.push()
    assert.equal(result.code, 0, result.out)
    assert.equal(
      result.out.match(/could not be asked \(gh run failed/g)?.length,
      1,
      'said once while it is the same',
    )
    assert.match(result.out, /the run cannot be read/)
  })

  it('gives up after the limit, says what is left and deletes the trial branch', async () => {
    r.play({ views: [running] })
    const slow = await r.push({ PROWLET_PUSH_LIMIT_MS: '1500' })
    assert.equal(slow.code, 1, slow.out)
    assert.match(slow.out, /CI has not finished after .*origin\/feature\/x was not changed/)
    assert.match(slow.out, /trial branch try\/feature\/x-\w+ deleted/)
    assert.match(slow.out, /the run goes on: https:.*\n {2}once it has passed, pnpm push pushes/)
    await untouched()

    r.play({ lists: [[]] })
    const never = await r.push({ PROWLET_PUSH_LIMIT_MS: '600' })
    assert.match(never.out, /no run was started: see why with gh run list --workflow try-start/)
    await untouched()
  })

  it('deletes the trial branch when stopped with Ctrl-C or a kill', async () => {
    for (const [signal, code] of [
      ['SIGINT', 130],
      ['SIGTERM', 143],
    ] as const) {
      r.play({ views: [signal] })
      const result = await r.push()
      assert.equal(result.code, code, result.out)
      assert.match(result.out, new RegExp(`stopped by ${signal}`))
      assert.match(result.out, /trial branch try\/feature\/x-\w+ deleted/)
      await untouched()
    }
  })

  it('replaces a trial branch a killed run left, so CI starts again', async () => {
    const trial = `refs/heads/try/feature/x-${head.slice(0, 9)}`
    await r.git('push', '-q', 'origin', `HEAD:${trial}`)
    // a push to a branch already there starts nothing; the bare repository records what it received
    const received = join(r.dir, 'received')
    writeFileSync(join(r.origin, 'hooks', 'post-receive'), `#!/bin/sh\ncat >> '${received}'\n`, {
      mode: 0o755,
    })
    r.play({ views: [GREEN] })
    const result = await r.push()
    assert.equal(result.code, 0, result.out)
    const created = new RegExp(`^0{40} ${head} ${trial}$`, 'm')
    assert.match(readFileSync(received, 'utf8'), created)
    assert.equal(await r.branches(), 'feature/x main')
  })

  it('does not overwrite a branch that moved on origin while CI ran', async () => {
    const other = join(r.dir, 'other')
    r.play({
      views: [GREEN],
      meanwhile:
        `git clone -q '${r.origin}' '${other}' && cd '${other}' && git switch -qc theirs && ` +
        'echo t > t && git add t && git commit -qm t && git push -q origin theirs:feature/x',
    })
    const result = await r.push()
    assert.equal(result.code, 1, result.out)
    assert.match(result.out, /git push to feature\/x was refused; nothing was forced/)
    assert.notEqual(await r.there('feature/x'), head)
    assert.equal(await r.branches(), 'feature/x main')
  })

  it('says why when origin cannot be reached, without the password in its URL', async () => {
    await r.git('config', '--unset', `url.${r.origin}.insteadOf`)
    await r.git(
      'config',
      'url.https://someone:s3cr3t@127.0.0.1:1/.insteadOf',
      'https://github.com/',
    )
    const result = await r.push()
    assert.equal(result.code, 1, result.out)
    assert.match(result.out, /^push: git ls-remote failed: /)
    assert.doesNotMatch(result.out, /s3cr3t/)
  })
})
