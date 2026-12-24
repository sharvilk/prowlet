// `pnpm push`: a branch on origin only gets a commit whose CI has passed. The commit goes to a trial branch first
// (try/<branch>-<sha>), where try-start.yml has the robot start CI; green, the branch itself is pushed; red, the
// branch is left as it was. The trial branch is deleted either way, on Ctrl-C too. Never forces, and never tries a
// branch that belongs to another remote: a trial runs the code with this repository's secrets. See README.md.

import { setTimeout as pause } from 'node:timers/promises'

import {
  absentChecks,
  CannotAsk,
  checksOf,
  clean,
  failedJobs,
  failedTests,
  neverStarted,
  originRepository,
  output,
  placeOf,
  run,
  trialRuns,
  viewRun,
} from './push-lib.mjs'

const POLL_MS = 15_000
const LIMIT_MS = 30 * 60_000
const PUSH_LIMIT_MS = 300_000
/** try-start.yml starts a run within seconds; after this long without one, none is coming. */
const START_MS = 3 * 60_000
/** A run GitHub never started is started again this often, this far apart. */
const MAX_AGAIN = 5
const AGAIN_MS = 60_000
/** How long after deleting a trial branch it is looked for again: origin may still have been receiving it. */
const SETTLE_MS = 3_000
const MAX_NAMES = 20
const USAGE =
  'usage: pnpm push [--help]\nFor maintainers of the repository: pushes the current branch once CI has passed on its commit.'

const SIGNALS = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 }
const HEADS = 'refs/heads/'
/** Every push sends the one ref it names, also where the clone follows tags. */
const PUSH = ['push', '--no-follow-tags']

const say = (line) => console.log(`push: ${line}`)

/** A reason to stop that the person can act on; nothing on origin's branch was changed. */
class Refused extends Error {}

const millis = (name, standard) => {
  const value = Number(process.env[name])
  return Number.isFinite(value) && value > 0 ? value : standard
}

const git = async (args, options) => (await output('git', args, options)).trim()

/** git's yes (exit 0) or no (exit 1); anything else is an error. */
async function gitSays(args, options) {
  const ran = await run('git', args, options)
  if (ran.code > 1) throw new CannotAsk(`git ${args[0]} failed: ${clean(ran.stderr).trim()}`)
  return ran.code === 0
}

/** The commit `ref` points at on origin, or null when origin has no such ref. */
async function originTip(ref, options) {
  const out = await git(['ls-remote', 'origin', ref], options)
  const line = out.split('\n').find((l) => l.endsWith(`\t${ref}`))
  return line ? line.split('\t')[0] : null
}

/** A git config value, or '' when it is not set. */
const setting = async (key, options) =>
  (await run('git', ['config', '--get', key], options)).stdout.trim()

/**
 * Where git says the branch belongs, when that is not origin: the checkout of a fork's pull request, say. Origin may be
 * written as its address, and `.` is this clone: the branch tracks a local one. As for git, the branch's own push remote
 * goes before the clone's.
 */
async function elsewhere(branch, options) {
  const origin = placeOf(await setting('remote.origin.url', options))
  const pushRemote = await setting(`branch.${branch}.pushRemote`, options)
  const remotes = [pushRemote, await setting(`branch.${branch}.remote`, options)]
  if (pushRemote === '') remotes.push(await setting('remote.pushDefault', options))
  const other = remotes.find((r) => !['', '.', 'origin'].includes(r) && placeOf(r) !== origin)
  if (other !== undefined) return other
  const merge = await setting(`branch.${branch}.merge`, options)
  return merge.startsWith('refs/pull/') ? merge : null
}

/** What may be pushed, read from the clone and from origin, or a Refused. */
async function subject(options) {
  if ((await git(['status', '--porcelain'], options)) !== '') {
    throw new Refused(
      'there are changes that are not committed (git status lists them). Commit them or move them away, then run pnpm push again.',
    )
  }
  // the full name: the short one is heads/<branch> where a tag has the branch's name
  const head = await run('git', ['symbolic-ref', '--quiet', 'HEAD'], options)
  const ref = head.stdout.trim()
  const branch = ref.slice(HEADS.length)
  if (head.code !== 0 || !ref.startsWith(HEADS) || branch === '') {
    throw new Refused('HEAD is detached, so there is no branch to push. Switch to a branch first.')
  }
  if (branch === 'main') {
    throw new Refused(
      'this is main, which only a pull request changes. Make a branch: git switch -c feature/<name>',
    )
  }
  if (branch.startsWith('try/')) {
    throw new Refused(
      `${branch} is a trial branch; run pnpm push on the pull request's own branch.`,
    )
  }
  const other = await elsewhere(branch, options)
  if (other !== null) {
    throw new Refused(
      `${branch} belongs to ${clean(other)}, not to origin. A trial would run its code in this repository, with this repository's secrets, so it is not pushed. Review it as a pull request; code you have read and want as your own goes on a new branch: git switch --no-track -c feature/<name>`,
    )
  }
  const sha = await git(['rev-parse', 'HEAD'], options)
  const main = await originTip(`${HEADS}main`, options)
  const there = await originTip(`${HEADS}${branch}`, options)
  if (main === null) throw new Refused('origin has no main branch.')
  const refs = [`${HEADS}main`, ...(there === null ? [] : [`${HEADS}${branch}`])]
  await git(['fetch', '--quiet', '--no-tags', 'origin', ...refs], options)
  if (!(await gitSays(['merge-base', '--is-ancestor', main, sha], options))) {
    throw new Refused(
      `${branch} does not contain origin/main. Bring main in first (git merge origin/main), then run pnpm push again.`,
    )
  }
  if (there !== null && !(await gitSays(['merge-base', '--is-ancestor', there, sha], options))) {
    throw new Refused(
      `origin/${branch} has commits this branch does not have. Bring them in first (git pull --no-rebase origin ${branch}); pnpm push never forces.`,
    )
  }
  return { branch, sha, short: sha.slice(0, 9), there }
}

/** The pull request's link, or how to open one. Nothing is lost when GitHub cannot say: the push is done. */
async function pullRequest(repository, branch, options) {
  try {
    const out = await output(
      'gh',
      [
        ...['pr', 'list', '--repo', repository, '--head', branch, '--state', 'open'],
        ...['--json', 'url,isCrossRepository'],
      ],
      options,
    )
    const own = JSON.parse(out).find((pr) => pr.isCrossRepository === false)
    say(own ? `pull request: ${clean(own.url)}` : 'no pull request yet: gh pr create')
  } catch (error) {
    if (!(error instanceof CannotAsk || error instanceof SyntaxError)) throw error
    say('the pull request could not be looked up (gh pr view).')
  }
}

/** Whether origin's branch holds the commit, at its tip or below it, however it got there. */
async function landed({ branch, sha }) {
  const tip = await originTip(`${HEADS}${branch}`)
  if (tip === null || tip === sha) return tip === sha
  await git(['fetch', '--quiet', '--no-tags', 'origin', `${HEADS}${branch}`])
  return gitSays(['merge-base', '--is-ancestor', sha, tip])
}

/** landed, where an origin that cannot be asked counts as not there: the reason already known is the one to say. */
async function landedIfKnown(target) {
  try {
    return await landed(target)
  } catch (error) {
    if (!(error instanceof CannotAsk)) throw error
    return false
  }
}

const has = ({ branch, short }) => say(`origin/${branch} has ${short}.`)

/** After Ctrl-C during the last push: whether the commit got there, looked for twice since it may still be arriving. */
async function saySoFar(target) {
  const { branch, short } = target
  try {
    if (!(await landed(target))) await pause(millis('PROWLET_PUSH_SETTLE_MS', SETTLE_MS))
    if (await landed(target)) say(`origin/${branch} has ${short}: the push got there.`)
    else say(`origin/${branch} does not have ${short}; run pnpm push again.`)
  } catch (error) {
    if (!(error instanceof CannotAsk)) throw error
    say(`whether origin/${branch} has ${short} could not be read (${error.message}).`)
  }
}

/** Pushes exactly the commit that was checked, never what was committed since. Resolves with the exit code. */
async function pushBranch(repository, target, { signal }) {
  const { branch, sha, short } = target
  let failure = null
  try {
    const ran = await run('git', [...PUSH, 'origin', `${sha}:${HEADS}${branch}`], {
      signal,
      timeoutMs: PUSH_LIMIT_MS,
    })
    if (ran.code !== 0) failure = clean(ran.stderr).trim()
  } catch (error) {
    if (!(error instanceof CannotAsk)) throw error
    failure = error.message
  }
  // asking origin also lets a Ctrl-C that reached git first reach this process
  const there = failure === null || (await landedIfKnown(target))
  if (signal.aborted) {
    say(`stopped by ${signal.reason}.`)
    await saySoFar(target)
    return SIGNALS[signal.reason]
  }
  if (!there) {
    throw new Refused(
      `git push to ${branch} was refused; nothing was forced. git said:\n${failure}`,
    )
  }
  if (failure === null) say(`pushed ${short} to origin/${branch}`)
  else has(target)
  await run('git', ['branch', `--set-upstream-to=refs/remotes/origin/${branch}`, branch])
  await pullRequest(repository, branch, { signal })
  return 0
}

/** One line for where a run stands. */
function progress(view) {
  const jobs = view.jobs.map((j) => `${clean(j.name)} ${j.conclusion || j.status}`)
  return `CI ${view.status}: ${jobs.join(', ')}  ${clean(view.url)}`
}

/**
 * Waits for the robot's run of this commit on the trial branch: `seen` are the runs that are not it. Resolves with the
 * finished run and its id, with `timedOut`, or with `notStarted` when GitHub lists none for too long. `found.url` is
 * the run's link as soon as there is one.
 */
async function waitForRun({ repository, trial, sha, seen, found, deadline, signal }) {
  const poll = millis('PROWLET_PUSH_POLL_MS', POLL_MS)
  const startBy = Date.now() + millis('PROWLET_PUSH_START_MS', START_MS)
  let said = ''
  const once = (line) => {
    if (line !== said) say(line)
    said = line
  }
  while (Date.now() < deadline) {
    try {
      const runs = await trialRuns(repository, trial, sha, { signal })
      const id = runs.map((r) => r.id).find((i) => !seen.has(i))
      if (id === undefined) {
        if (Date.now() >= startBy) return { notStarted: true }
        once('waiting for the robot to start CI')
      } else {
        const view = await viewRun(repository, id, { signal })
        found.url = clean(view.url)
        if (view.status === 'completed') return { id, view }
        once(progress(view))
      }
    } catch (error) {
      if (signal.aborted || !(error instanceof CannotAsk)) throw error
      once(`GitHub could not be asked (${error.message}); trying again`)
    }
    await pause(poll, undefined, { signal })
  }
  return { timedOut: true }
}

/** Says why a finished run does not count: each job that did not pass, its step and the tests its log names. */
async function report(repository, view, { branch, short }, signal) {
  if (view.conclusion === 'success') {
    const absent = absentChecks(view).join(', ')
    say(`CI passed without running ${absent}, for ${short}; origin/${branch} was not changed.`)
  } else {
    const how = view.conclusion === 'failure' ? 'failed' : `ended as ${view.conclusion}`
    say(`CI ${how} for ${short}; origin/${branch} was not changed.`)
  }
  for (const job of failedJobs(view)) {
    const step = job.steps.find((s) => s.conclusion === 'failure')
    let where = job.conclusion
    if (step) where = `failed at "${step.name}"`
    else if (job.steps.length === 0) where = 'GitHub never started it'
    console.log(`  ${clean(job.name)}: ${clean(where)}`)
    if (!step) continue
    try {
      const args = ['run', 'view', '--repo', repository, '--job', String(job.databaseId), '--log']
      const names = failedTests(await output('gh', args, { signal }))
      for (const name of names.slice(0, MAX_NAMES)) console.log(`    - ${name}`)
      if (names.length > MAX_NAMES) console.log(`    and ${names.length - MAX_NAMES} more`)
    } catch (error) {
      if (signal.aborted) throw error
      console.log(`    its log could not be read (${error.message})`)
    }
  }
  console.log(`  run: ${clean(view.url)}`)
}

/** Deletes the trial branch when origin has it. Whether it is gone is for the caller to look. */
async function drop(trial, options) {
  const ref = `${HEADS}${trial}`
  if ((await originTip(ref, options)) === null) return
  await run('git', [...PUSH, '--quiet', 'origin', '--delete', ref], options)
}

/**
 * Deletes the trial branch and says what became of it. It looks again a few seconds later, because a push that was
 * stopped can still arrive. Not ended by Ctrl-C: it cleans up after one.
 */
async function deleteTrial(trial) {
  const left = (why) =>
    `trial branch ${trial} may still be on origin${why}; delete it with: git push origin --delete ${trial}`
  try {
    await drop(trial)
    await pause(millis('PROWLET_PUSH_SETTLE_MS', SETTLE_MS))
    await drop(trial)
    if ((await originTip(`${HEADS}${trial}`)) !== null) return { gone: false, line: left('') }
    return { gone: true, line: `trial branch ${trial} deleted` }
  } catch (error) {
    if (!(error instanceof CannotAsk)) throw error
    return { gone: false, line: left(` (${error.message})`) }
  }
}

/** Puts the commit on the trial branch anew: a push to a branch already there starts nothing. */
async function startTrial(trial, { sha, short }, signal) {
  await drop(trial, { signal })
  say(`trying ${short} on ${trial}`)
  await git([...PUSH, '--quiet', 'origin', `${sha}:${HEADS}${trial}`], {
    signal,
    timeoutMs: PUSH_LIMIT_MS,
  })
}

/**
 * Waits for a finished run of the commit, taking over one that is still going. A run GitHub never started is started
 * again here: GitHub tells ci-rerun.yml nothing about a run the robot started. Resolves as waitForRun does.
 */
async function finishedRun({ repository, trial, target, found, deadline, signal }) {
  const before = await trialRuns(repository, trial, target.sha, { signal })
  let going = before.find((r) => r.status !== 'completed')?.id
  const seen = new Set(before.map((r) => r.id).filter((id) => id !== going))
  const wait = millis('PROWLET_PUSH_AGAIN_MS', AGAIN_MS)
  for (let again = 1; ; again += 1) {
    if (going === undefined) await startTrial(trial, target, signal)
    else say(`${target.short} is already being tried on ${trial}; waiting for that run`)
    const ended = await waitForRun({
      ...{ repository, trial, sha: target.sha },
      ...{ seen, found, deadline, signal },
    })
    const { view } = ended
    const unstarted = view && view.conclusion !== 'success' && neverStarted(view)
    if (!unstarted || again > MAX_AGAIN || Date.now() + wait >= deadline) return ended
    say(
      `GitHub never started a job; trying again (${again} of ${MAX_AGAIN}) in a minute  ${found.url}`,
    )
    seen.add(ended.id)
    going = undefined
    found.url = null
    await pause(wait, undefined, { signal })
  }
}

/** Tries the commit on a trial branch and pushes the branch when CI passed. Resolves with the exit code. */
async function tryFirst(repository, target, signal) {
  const { branch, short } = target
  const trial = `try/${branch}-${short}`
  const limit = millis('PROWLET_PUSH_LIMIT_MS', LIMIT_MS)
  const deadline = Date.now() + limit
  const found = { url: null }
  let removing = null
  let told = false
  const remove = () => (removing ??= deleteTrial(trial))
  /** Removes the trial branch and prints what became of it. */
  const removed = async () => {
    const { line } = await remove()
    told = true
    console.log(`  ${line}`)
  }
  try {
    const ended = await finishedRun({ repository, trial, target, found, deadline, signal })
    const { view } = ended
    if (view?.conclusion === 'success' && absentChecks(view).length === 0) {
      say(`CI passed: ${found.url}`)
      return await pushBranch(repository, target, { signal })
    }
    // someone else, or another pnpm push, may have got it there
    if (await landedIfKnown(target)) {
      has(target)
      if (view) say(`its CI run ended as ${clean(view.conclusion)} all the same: ${found.url}`)
      return 0
    }
    if (view) {
      await report(repository, view, target, signal)
    } else if (ended.notStarted) {
      const wait = millis('PROWLET_PUSH_START_MS', START_MS)
      const minutes = Math.round(wait / 60_000)
      say(`no CI run started within ${minutes} minutes; origin/${branch} was not changed.`)
      await removed()
      console.log(
        '  try-start.yml starts it: see why with gh run list --workflow try-start.yml, then run pnpm push again',
      )
    } else {
      const minutes = Math.round(limit / 60_000)
      say(`CI has not finished after ${minutes} minutes; origin/${branch} was not changed.`)
      await removed()
      console.log(
        found.url === null
          ? '  no run was started: see why with gh run list --workflow try-start.yml, then run pnpm push again'
          : `  the run goes on: ${found.url}\n  once it has passed, pnpm push pushes this commit at once`,
      )
    }
    return 1
  } catch (error) {
    if (signal.aborted) {
      say(`stopped by ${signal.reason}.`)
      await removed()
      const goes = found.url ? `its run goes on: ${found.url}` : 'a run may have started'
      console.log(`  ${goes}\n  run pnpm push again to go on`)
    }
    throw error
  } finally {
    const { gone, line } = await remove()
    if (!gone && !told) say(line)
  }
}

async function main(signal) {
  process.chdir(await git(['rev-parse', '--show-toplevel'], { signal }))
  const target = await subject({ signal })
  const repository = await originRepository()
  if (target.there === target.sha) {
    say(`origin/${target.branch} already has ${target.short}; nothing to push.`)
    await pullRequest(repository, target.branch, { signal })
    return 0
  }
  const checks = await checksOf(repository, target.sha, { signal })
  if (!checks.passed) return tryFirst(repository, target, signal)
  say(`CI has already passed for ${target.short}`)
  return pushBranch(repository, target, { signal })
}

/** The exit code of a run with arguments: only --help is one. */
function usage(args) {
  console.log(USAGE)
  return args.length === 1 && args[0] === '--help' ? 0 : 2
}

/** Runs `main`, ending it on the first signal; the trial branch is cleaned up before the process ends. */
async function stoppable() {
  const stop = new AbortController()
  const stopOn = (name) => stop.abort(name)
  for (const name of Object.keys(SIGNALS)) process.on(name, stopOn)
  try {
    return await main(stop.signal)
  } catch (error) {
    if (stop.signal.aborted) return SIGNALS[stop.signal.reason]
    if (!(error instanceof Refused || error instanceof CannotAsk)) throw error
    say(error.message)
    return 1
  } finally {
    for (const name of Object.keys(SIGNALS)) process.off(name, stopOn)
  }
}

const args = process.argv.slice(2)
process.exitCode = args.length > 0 ? usage(args) : await stoppable()
