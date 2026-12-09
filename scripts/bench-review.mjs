// A development benchmark, not shipped: PRowlet's real review panel on a local git repository, two commits and a
// pull request text file, printed as one JSON document. It makes no GitHub call and starts no program but `git` and
// `claude` (see bench-review-lib.mjs); a bare clone works, as PRowlet's own clones are bare. `claude` runs through the
// same ports, arguments and sandbox as the service, on your signed-in Claude, so a run spends your usage.
//
// Needs `pnpm build` first.
//   node scripts/bench-review.mjs --repo /path/to/clone.git --base <sha> --head <sha> --pr-text pr.txt
// The text file: the first line is the title, the rest (after a blank line) is the description.
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { DEFAULT_PANEL_OPTIONS, runPanel } from '../dist/core/panel.js'
import { nodeProcesses } from '../dist/ports/process.js'
import { nodeProgramFinder } from '../dist/ports/program.js'
import { systemRng } from '../dist/ports/random.js'
import { nodeWorkspace } from '../dist/ports/workspace.js'
import {
  Refused,
  USAGE,
  assertNoGithubCredentials,
  buildRequest,
  guarded,
  parseArgs,
  readPullText,
  report,
} from './bench-review-lib.mjs'

let scratch = null
try {
  const args = parseArgs(process.argv.slice(2))
  assertNoGithubCredentials(process.env)
  const text = readPullText(await readFile(resolve(args.prText), 'utf8'))
  const { port, calls } = guarded(nodeProcesses)
  const gitEnv = { PATH: process.env.PATH, HOME: process.env.HOME }
  const { base, request } = await buildRequest(
    port,
    { ...args, repo: resolve(args.repo) },
    text,
    gitEnv,
  )
  scratch = await mkdtemp(join(tmpdir(), 'prowlet-bench-'))
  const options = {
    ...DEFAULT_PANEL_OPTIONS,
    trace: args.trace,
    totalBudgetUsd: args.budgetUsd,
    ...(args.model === null ? {} : { model: args.model }),
    ...(args.traceModel === null ? {} : { traceModel: args.traceModel }),
  }
  const started = Date.now()
  const result = await runPanel(
    {
      processes: port,
      workspace: nodeWorkspace(port, process.env, scratch),
      env: process.env,
      programs: nodeProgramFinder,
      rng: systemRng,
    },
    request,
    options,
  )
  const seconds = Math.round((Date.now() - started) / 1000)
  console.log(JSON.stringify(report({ base, result, calls, seconds }), null, 2))
} catch (error) {
  if (error instanceof Refused) {
    console.error(`bench-review: ${error.message}\n${USAGE}`)
    process.exitCode = 2
  } else {
    console.error(`bench-review: ${error instanceof Error ? error.message : 'failed'}`)
    process.exitCode = 1
  }
} finally {
  if (scratch !== null) await rm(scratch, { recursive: true, force: true })
}
