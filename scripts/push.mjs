// `pnpm push`: a branch on origin only gets a commit whose CI has passed. The commit goes to a trial branch first
// (try/<branch>-<sha>), where try-start.yml has the robot start CI; green, the branch itself is pushed; red, the
// branch is left as it was. The trial branch is deleted either way, on Ctrl-C too. Never forces. See README.md.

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
  run,
  trialRuns,
  viewRun,
} from './push-lib.mjs'

const POLL_MS = 15_000
const LIMIT_MS = 30 * 60_000
const PUSH_LIMIT_MS = 300_000
const MAX_NAMES = 20
/** ci-rerun.yml re-runs a run GitHub never started on attempts 1 to 3. */
const LAST_ATTEMPT = 4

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

/** What may be pushed, read from the clone and from origin, or a Refused. */
async function subject(options) {
  if ((await git(['status', '--porcelain'], options)) !== '') {
    throw new Refused(
      'there are changes that are not committed (git status lists them). Commit them or move them away, then run pnpm push again.',
    )
  }
  const head = await run('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], options)
  const branch = head.stdout.trim()
  if (head.code !== 0 || branch === '') {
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
  const sha = await git(['rev-parse', 'HEAD'], options)
  const main = await originTip('refs/heads/main', options)
  const there = await originTip(`refs/heads/${branch}`, options)
  if (main === null) throw new Refused('origin has no main branch.')
  const refs = ['refs/heads/main', ...(there === null ? [] : [`refs/heads/${branch}`])]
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
    if (options.signal.aborted) throw error
    say('the pull request could not be looked up (gh pr view).')
  }
}

/** Pushes exactly the commit that was checked, never what was committed since. */
async function pushBranch(repository, { branch, sha, short }, options) {
  const ran = await run('git', ['push', 'origin', `${sha}:refs/heads/${branch}`], {
    ...options,
    timeoutMs: PUSH_LIMIT_MS,
  })
  if (ran.code !== 0) {
    throw new Refused(
      `git push to ${branch} was refused; nothing was forced. git said:\n${clean(ran.stderr).trim()}`,
    )
  }
  say(`pushed ${short} to origin/${branch}`)
  await run('git', ['branch', `--set-upstream-to=origin/${branch}`, branch], options)
  await pullRequest(repository, branch, options)
}

/** One line for where a run stands. */
function progress(view) {
  const jobs = view.jobs.map((j) => `${clean(j.name)} ${j.conclusion || j.status}`)
  return `CI ${view.status}: ${jobs.join(', ')}  ${clean(view.url)}`
}

/**
 * Waits for the robot's run of this commit on the trial branch: `seen` are the runs that were there before. Resolves
 * with the finished run, or with `timedOut`; `found.url` is the run's link as soon as there is one.
 */
async function waitForRun({ repository, trial, sha, seen, found, limit, signal }) {
  const poll = millis('PROWLET_PUSH_POLL_MS', POLL_MS)
  const deadline = Date.now() + limit
  let said = ''
  const once = (line) => {
    if (line !== said) say(line)
    said = line
  }
  while (Date.now() < deadline) {
    try {
      const ids = await trialRuns(repository, trial, sha, { signal })
      const id = ids.find((i) => !seen.has(i))
      if (id === undefined) once('waiting for the robot to start CI')
      else {
        const view = await viewRun(repository, id, { signal })
        found.url = clean(view.url)
        if (view.status !== 'completed') once(progress(view))
        else if (
          view.conclusion !== 'success' &&
          view.attempt < LAST_ATTEMPT &&
          neverStarted(view)
        ) {
          once(`GitHub never started a job; waiting for ci-rerun.yml to run it again  ${found.url}`)
        } else return { view }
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

/** Deletes the trial branch if origin has it, and says what became of it. Not ended by Ctrl-C: it cleans up after one. */
async function deleteTrial(trial) {
  try {
    if ((await originTip(`refs/heads/${trial}`)) !== null) {
      await git(['push', '--quiet', 'origin', '--delete', `refs/heads/${trial}`])
    }
    return { gone: true, line: `trial branch ${trial} deleted` }
  } catch (error) {
    const line = `trial branch ${trial} may still be on origin (${error.message}); delete it with: git push origin --delete ${trial}`
    return { gone: false, line }
  }
}

/** Tries the commit on a trial branch and pushes the branch when CI passed. Resolves with the exit code. */
async function tryFirst(repository, target, signal) {
  const { branch, sha, short } = target
  const trial = `try/${branch}-${short}`
  const limit = millis('PROWLET_PUSH_LIMIT_MS', LIMIT_MS)
  const seen = new Set(await trialRuns(repository, trial, sha, { signal }))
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
    // a trial branch a killed run left would not start CI again when pushed to the same commit
    if ((await originTip(`refs/heads/${trial}`, { signal })) !== null) {
      await git(['push', '--quiet', 'origin', '--delete', `refs/heads/${trial}`], { signal })
    }
    say(`trying ${short} on ${trial}`)
    await git(['push', '--quiet', 'origin', `${sha}:refs/heads/${trial}`], {
      signal,
      timeoutMs: PUSH_LIMIT_MS,
    })
    const ended = await waitForRun({ repository, trial, sha, seen, found, limit, signal })
    if (ended.timedOut) {
      const minutes = Math.round(limit / 60_000)
      say(`CI has not finished after ${minutes} minutes; origin/${branch} was not changed.`)
      await removed()
      console.log(
        found.url === null
          ? '  no run was started: see why with gh run list --workflow try-start.yml, then run pnpm push again'
          : `  the run goes on: ${found.url}\n  once it has passed, pnpm push pushes this commit at once`,
      )
      return 1
    }
    const { view } = ended
    if (view.conclusion !== 'success' || absentChecks(view).length > 0) {
      await report(repository, view, target, signal)
      return 1
    }
    say(`CI passed: ${found.url}`)
    await pushBranch(repository, target, { signal })
    return 0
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
  await pushBranch(repository, target, { signal })
  return 0
}

const SIGNALS = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 }
const stop = new AbortController()
const stopOn = (name) => stop.abort(name)
for (const name of Object.keys(SIGNALS)) process.on(name, stopOn)
try {
  process.exitCode = await main(stop.signal)
} catch (error) {
  if (stop.signal.aborted) process.exitCode = SIGNALS[stop.signal.reason]
  else if (error instanceof Refused || error instanceof CannotAsk) {
    say(error.message)
    process.exitCode = 1
  } else throw error
} finally {
  for (const name of Object.keys(SIGNALS)) process.off(name, stopOn)
}
