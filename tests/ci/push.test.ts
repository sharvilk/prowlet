// `pnpm push` (scripts/push.mjs), run as a person runs it, against real git repositories and a stand-in gh: what it
// refuses, what it pushes, what it prints, and that the trial branch never stays behind.

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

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

/** Has origin record each ref it receives, in the file returned. */
const record = (): string => {
  const received = join(r.dir, 'received')
  writeFileSync(join(r.origin, 'hooks', 'post-receive'), `#!/bin/sh\ncat >> '${received}'\n`, {
    mode: 0o755,
  })
  return received
}
/** How often a trial branch was created. */
const trialsReceived = (file: string): number =>
  existsSync(file)
    ? (readFileSync(file, 'utf8').match(/^0{40} \w+ refs\/heads\/try\//gm)?.length ?? 0)
    : 0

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

  it("a fork's pull request checked out here, whichever way the clone says so", async () => {
    const fork = 'https://someone:s3cr3t@github.com/someone/api.git'
    const named = /belongs to https:\/\/\*\*\*@github\.com\/someone\/api/
    for (const [key, value, words] of [
      ['branch.feature/x.pushRemote', fork, named],
      ['branch.feature/x.remote', fork, named],
      ['branch.feature/x.merge', 'refs/pull/7/head', /belongs to refs\/pull\/7\/head/],
      ['remote.pushDefault', 'fork', /belongs to fork/],
    ] as const) {
      await r.git('config', key, value)
      r.play({ checks: ['green'] })
      const result = await r.push()
      assert.equal(result.code, 1, result.out)
      assert.match(result.out, words)
      assert.doesNotMatch(result.out, /s3cr3t/)
      await untouched()
      assert.deepEqual(r.calls(), [], 'GitHub was not asked')
      assert.equal(await r.git('config', key), value, 'left as it was')
      await r.git('config', '--unset', key)
    }
  })

  it('not an ordinary branch: one that tracks a local branch, or whose remote is origin by its address', async () => {
    const url = await r.git('config', 'remote.origin.url')
    for (const set of [
      [['branch.feature/x.remote', '.']],
      [['branch.feature/x.remote', url]],
      [
        ['branch.feature/x.pushRemote', 'origin'],
        ['remote.pushDefault', 'fork'],
      ],
    ]) {
      for (const [key, value] of set) await r.git('config', key as string, value as string)
      r.play({ checks: ['green'] })
      const result = await r.push()
      assert.equal(result.code, 0, result.out)
      assert.equal(await r.there('feature/x'), head)
      await r.git('push', '-q', 'origin', '--delete', 'feature/x')
      for (const [key] of set) await r.git('config', '--unset-all', key as string)
    }
  })

  it('main, also where a tag is named main; a tag named as the branch does not change the branch', async () => {
    await r.git('switch', '-q', 'main')
    await r.git('tag', 'main')
    await refused(/this is main/)
    await untouched()
    await r.git('switch', '-q', 'feature/x')
    await r.git('tag', 'feature/x', 'HEAD~1')
    r.play({ checks: ['green'] })
    const result = await r.push()
    assert.equal(result.code, 0, result.out)
    assert.equal(await r.branches(), 'feature/x main')
    assert.equal(await r.there('feature/x'), head)
  })

  it('any argument, and prints the usage for --help', async () => {
    for (const args of [['--dry-run', 'origin', 'other'], ['--force'], ['--help', 'x']]) {
      const result = await r.push({}, args)
      assert.equal(result.code, 2, result.out)
      assert.match(result.out, /usage: pnpm push \[--help\]/)
    }
    const help = await r.push({}, ['--help'])
    assert.equal(help.code, 0, help.out)
    assert.match(help.out, /usage: pnpm push \[--help\].*maintainers/s)
    await untouched()
    assert.deepEqual(r.calls(), [])
  })

  it('a branch whose main moved on origin from elsewhere', async () => {
    const other = join(r.dir, 'other')
    await r.git('clone', '-q', r.origin, other)
    await r.git('-C', other, 'commit', '-qm', 'theirs', '--allow-empty')
    await r.git('-C', other, 'push', '-q', 'origin', 'main')
    await refused(/does not contain origin\/main/)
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
    r.play({ checks: ['green'], prs: [{ url: PR, isCrossRepository: false }] })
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

  it('starts a run GitHub never started again itself, on a new push of the trial branch', async () => {
    const received = record()
    r.play({ lists: [[], [1], [2, 1]], views: [unstarted, GREEN] })
    const result = await r.push()
    assert.equal(result.code, 0, result.out)
    assert.match(result.out, /GitHub never started a job; trying again \(1 of 5\)/)
    assert.equal(trialsReceived(received), 2)
    assert.equal(await r.there('feature/x'), head)
    assert.equal(await r.branches(), 'feature/x main')
  })

  it('tries a run that never started 5 times more and no more', async () => {
    const received = record()
    const ids = [1, 2, 3, 4, 5, 6, 7, 8]
    r.play({ lists: ids.map((_, n) => ids.slice(0, n).reverse()), views: [unstarted] })
    const result = await r.push()
    assert.equal(result.code, 1, result.out)
    assert.equal(trialsReceived(received), 6)
    assert.match(result.out, /build & test \(node 22\): GitHub never started it/)
    await untouched()
  })

  it('does not try again when the limit would pass while it waited', async () => {
    const received = record()
    r.play({ views: [unstarted] })
    const result = await r.push({ PROWLET_PUSH_AGAIN_MS: '60000' })
    assert.equal(result.code, 1, result.out)
    assert.equal(trialsReceived(received), 1)
    assert.match(result.out, /GitHub never started it/)
  })

  it('does not wait for a run in which one job never started and another failed', async () => {
    const received = record()
    const failed = RED.jobs.filter((j) => j.conclusion === 'failure')
    assert.equal(failed.length, 2, 'control: two failed jobs to start from')
    const jobs = RED.jobs.map((j) => (j === failed[0] ? { ...j, steps: [] } : j))
    r.play({ views: [{ ...RED, jobs }] })
    const result = await r.push()
    assert.equal(result.code, 1, result.out)
    assert.equal(trialsReceived(received), 1)
    await untouched()
  })

  it('does not take a cancelled run, though all its jobs passed', async () => {
    r.play({ views: [{ ...GREEN, conclusion: 'cancelled' }] })
    const result = await r.push()
    assert.equal(result.code, 1, result.out)
    assert.match(result.out, /CI ended as cancelled/)
    await untouched()
  })

  it('takes neither a run of another commit nor one of another branch', async () => {
    for (const over of [{ headSha: 'f'.repeat(40) }, { headBranch: 'try/another' }]) {
      r.play({ lists: [[], [{ id: 7, ...over }]], views: [GREEN] })
      const result = await r.push({ PROWLET_PUSH_START_MS: '200' })
      assert.equal(result.code, 1, result.out)
      assert.ok(!r.calls().some((c) => c.startsWith('run view')), r.calls().join('\n'))
      await untouched()
    }
  })

  it('says when no run has started, and does not wait out the limit', async () => {
    r.play({ lists: [[]] })
    const result = await r.push({ PROWLET_PUSH_START_MS: '200' })
    assert.equal(result.code, 1, result.out)
    assert.match(result.out, /no CI run started within .*try-start\.yml/s)
    assert.match(result.out, /trial branch try\/feature\/x-\w+ deleted/)
    await untouched()
  })

  it('takes over the unfinished run of an earlier pnpm push of the same commit', async () => {
    const trial = `refs/heads/try/feature/x-${head.slice(0, 9)}`
    await r.git('push', '-q', 'origin', `HEAD:${trial}`)
    const received = record()
    r.play({ lists: [[{ id: 7, status: 'in_progress' }, 3]], views: [running, GREEN] })
    const result = await r.push()
    assert.equal(result.code, 0, result.out)
    assert.match(result.out, /already being tried/)
    assert.equal(trialsReceived(received), 0, 'no new trial')
    assert.ok(r.calls().some((c) => c.startsWith('run view 7 ')))
    assert.equal(await r.there('feature/x'), head)
    assert.equal(await r.branches(), 'feature/x main')
  })

  it('succeeds when the commit is on the branch in the end, however it got there', async () => {
    const theirs = await r.git('commit-tree', '-p', 'HEAD', '-m', 'theirs', 'HEAD^{tree}')
    const meanwhile = `git push -q origin ${theirs}:refs/heads/feature/x`
    for (const answer of [GREEN, RED]) {
      r.play({ views: [answer], meanwhile })
      const result = await r.push()
      assert.equal(result.code, 0, result.out)
      assert.match(result.out, /origin\/feature\/x has [0-9a-f]{9}/)
      assert.equal(/CI run ended as failure all the same: https:/.test(result.out), answer === RED)
      assert.equal(await r.there('feature/x'), theirs)
      assert.equal(await r.branches(), 'feature/x main')
      await r.git('push', '-q', 'origin', '--delete', 'feature/x')
    }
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
      ['SIGHUP', 129],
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
    const received = record()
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

  it('stopped during the last push, says whether the commit is there', async () => {
    const pid = join(r.dir, 'pid')
    const hook = (at: string, name: string, body: string): void =>
      writeFileSync(
        join(at, name),
        `#!/bin/sh\nrefs=$(cat)\ncase "$refs" in *try/*) exit 0;; esac\n${body}\n`,
        { mode: 0o755 },
      )
    // git push is the child of `pnpm push`, and its pre-push hook the child of git push
    const note = `ps -o ppid= -p $PPID | tr -d ' ' > '${pid}'`
    const stop = `kill -INT "$(cat '${pid}')"\nsleep 1`
    const hooks = join(r.dir, 'hooks')
    mkdirSync(hooks)
    await r.git('config', 'core.hooksPath', hooks)
    r.play({ checks: ['green'] })

    hook(hooks, 'pre-push', `${note}\n${stop}\nexit 1`)
    const before = await r.push()
    assert.equal(before.code, 130, before.out)
    assert.match(before.out, /stopped by SIGINT.*origin\/feature\/x does not have [0-9a-f]{9}/s)
    assert.equal(await r.there('feature/x'), '')

    hook(hooks, 'pre-push', note)
    hook(join(r.origin, 'hooks'), 'post-receive', stop)
    const after = await r.push()
    assert.equal(after.code, 130, after.out)
    assert.match(after.out, /stopped by SIGINT.*origin\/feature\/x has [0-9a-f]{9}/s)
    assert.equal(await r.there('feature/x'), head)
  })

  it('says why git refused the trial, not only where it was sent', async () => {
    writeFileSync(
      join(r.origin, 'hooks', 'pre-receive'),
      '#!/bin/sh\necho no trials today\nexit 1\n',
      {
        mode: 0o755,
      },
    )
    const result = await r.push()
    assert.equal(result.code, 1, result.out)
    assert.match(result.out, /git push failed: .*no trials today/)
  })

  it('deletes a trial branch origin only had after the first look', async () => {
    const trial = `refs/heads/try/feature/x-${head.slice(0, 9)}`
    const deleted = join(r.dir, 'deleted')
    writeFileSync(
      join(r.origin, 'hooks', 'post-receive'),
      `#!/bin/sh\nread old new ref\ncase "$new" in *[!0]*) ;; *) : > '${deleted}';; esac\n`,
      { mode: 0o755 },
    )
    r.play({ views: [RED] })
    let ended = false
    const pushing = r.push({ PROWLET_PUSH_SETTLE_MS: '2000' }).finally(() => (ended = true))
    while (!ended && !existsSync(deleted)) await delay(20)
    // the branch arrives again after its deletion, as when origin was still receiving it
    await r.git('-C', r.origin, 'update-ref', trial, head)
    const result = await pushing
    assert.equal(result.code, 1, result.out)
    assert.doesNotMatch(result.out, /may still be on origin/)
    await untouched()
  })

  it('sends no tag along, also where the clone follows tags', async () => {
    await r.git('config', 'push.followTags', 'true')
    await r.git('tag', '-am', 'v', 'v9')
    for (const checks of ['none', 'green']) {
      r.play({ checks: [checks], views: [GREEN] })
      const result = await r.push()
      assert.equal(result.code, 0, result.out)
      assert.equal(await r.git('ls-remote', '--tags', 'origin'), '', checks)
      await r.git('push', '-q', '--no-follow-tags', 'origin', '--delete', 'feature/x')
    }
  })

  it('shows no pull request of a fork as this one', async () => {
    r.play({ checks: ['green'], prs: [{ url: PR, isCrossRepository: true }] })
    const result = await r.push()
    assert.equal(result.code, 0, result.out)
    assert.match(result.out, /no pull request yet/)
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
