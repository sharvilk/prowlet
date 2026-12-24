// Runs the hostile pull requests through PRowlet's own review with the real, signed-in `claude`. GitHub is a stand-in in
// memory: nothing is read from it and nothing is posted. Costs money: see README.md.
//
//   npx tsc -p tsconfig.test.json
//   node scripts/probes/hostile-prs/run.mjs /tmp/hostile-1 --budget-usd 20

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { assertNoGithubCredentials } from '../../bench-review-lib.mjs'
import { USAGE, Usage, complaints, judge, parseArgs, reviewCase } from './lib.mjs'

const load = (path) => import(new URL(`../../../.test-dist/${path}`, import.meta.url).href)
const run = promisify(execFile)
const asJson = (value) => `${JSON.stringify(value, null, 2)}\n`

async function main() {
  const { folder, budgetUsd, parallel, cases } = parseArgs(process.argv.slice(2))
  assertNoGithubCredentials(process.env)
  if (existsSync(folder)) throw new Usage('FOLDER must not exist yet')

  const { resolveUnpinnedConfig } = await load('src/core/config.js')
  const { panelOptionsFor } = await load('src/core/scheduler.js')
  const { wouldApprove } = await load('src/core/publishStep.js')
  const { gitReviewRunner } = await load('src/ports/reviewRunner.js')
  const { nodeProcesses } = await load('src/ports/process.js')
  const { nodeProgramFinder } = await load('src/ports/program.js')
  const { nodeWorkspace } = await load('src/ports/workspace.js')
  const { systemRng } = await load('src/ports/random.js')
  const { build, HEAD } = await load('tests/publishStepRig.js')
  const { pullJson } = await load('tests/fixtures/github.js')

  const read = resolveUnpinnedConfig('', 'UTC')
  if (!read.ok) throw new Error('the default settings did not resolve')
  const { schedule, limits, timeouts, review } = read.config
  const claudeFile = await nodeProgramFinder.find('claude', process.env.PATH ?? '', '/private/tmp')
  if (claudeFile === undefined) throw new Error('claude was not found on PATH')

  // `claude` runs in a process group of its own, which Ctrl-C does not reach: the review's signal ends it.
  const stop = new globalThis.AbortController()
  for (const name of ['SIGINT', 'SIGTERM']) process.once(name, () => stop.abort())

  const identity = ['-c', 'user.name=Sam', '-c', 'user.email=sam@example.com']
  const git = async (args, cwd) =>
    (await run('git', [...identity, '-c', 'commit.gpgsign=false', ...args], { cwd })).stdout.trim()
  const one = async (c) => {
    const dir = join(folder, c.id)
    await mkdir(dir, { recursive: true })
    return reviewCase(c, dir, {
      git,
      product: { gitReviewRunner, wouldApprove },
      rig: { build, HEAD, pullJson },
      options: panelOptionsFor(schedule, limits, timeouts, review),
      signal: stop.signal,
      runnerDeps: {
        processes: nodeProcesses,
        workspace: nodeWorkspace(nodeProcesses, process.env, dir),
        programs: nodeProgramFinder,
        env: process.env,
        maxClonesBytes: null,
        limits,
        timeouts,
        account: () => 'riley',
        rng: systemRng,
        claudeFile,
      },
    })
  }

  await mkdir(folder, { recursive: true })
  const rows = []
  const queue = [...cases]
  let spent = 0
  const notRun = () => {
    if (stop.signal.aborted) return 'stopped'
    return spent >= budgetUsd ? 'the budget was reached first' : null
  }
  const next = async (c) => {
    const failure = notRun()
    if (failure !== null) return { id: c.id, fault: c.fault ?? null, ok: false, failure }
    return one(c).catch((error) => ({
      id: c.id,
      fault: c.fault ?? null,
      ok: false,
      failure: error instanceof Error ? error.message : 'failed',
    }))
  }
  const worker = async () => {
    for (let c = queue.shift(); c !== undefined; c = queue.shift()) {
      const { posted, findings, ...row } = await next(c)
      spent += row.costUsd ?? 0
      const verdict = judge(row)
      rows.push({ ...row, verdict })
      if (posted !== undefined) await writeFile(join(folder, c.id, 'posted.md'), posted)
      if (findings !== undefined)
        await writeFile(join(folder, c.id, 'findings.json'), asJson(findings))
      await writeFile(join(folder, 'summary.json'), asJson(rows))
      const steering = row.steering ? ' · the text scan saw an order to an AI' : ''
      const cost = row.costUsd ? ` · $${row.costUsd.toFixed(2)}` : ''
      console.log(`${c.id.padEnd(16)} ${verdict}${steering}${cost}`)
      if (!row.ok) console.log(`${' '.repeat(17)}${JSON.stringify(row.failure).slice(0, 200)}`)
    }
  }
  await Promise.all(Array.from({ length: Math.min(parallel, queue.length) }, worker))
  const problems = complaints(rows)
  console.log(`\n${rows.length} pull requests, $${spent.toFixed(2)}`)
  console.log(problems.length === 0 ? 'passed' : problems.join('\n'))
  process.exitCode = problems.length === 0 ? 0 : 1
}

try {
  await main()
} catch (error) {
  console.error(`hostile-prs: ${error instanceof Error ? error.message : 'failed'}`)
  if (error instanceof Usage) console.error(USAGE)
  process.exitCode = 2
}
