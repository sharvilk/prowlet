// Runs manifest entries (hostile fixtures, public pull requests) through the review panel with the real `claude`.
// It posts nothing to GitHub: there is no GitHub port in its call path. It spends the signed-in Claude seat.
// Usage: node scripts/probes/replay/run.mjs WORK_DIR   (any GH_*, GITHUB_* or *TOKEN* variable must be unset: the refusal names it; env -u NAME)
//          [--only ID,ID] [--max-reviews N] [--max-calls N] [--no-session-persistence] [--budget-usd X]
// WORK_DIR holds manifest.json (from select.mjs) and/or hostile/manifest.json (from make-hostile.mjs); results go to
// WORK_DIR/out/results.ndjson; `touch WORK_DIR/STOP` ends the run before the next claude call. Needs `pnpm build`.
// The live stages need the owner's word; see README.md in this folder.
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { USAGE, parseArgs, refuseIfTokens, runReplays } from './driver.mjs'
import { isUnderTemp, tempRoots } from './temp-guard.mjs'

let args
try {
  refuseIfTokens(process.env)
  args = parseArgs(process.argv.slice(2))
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(2)
}

const workDir = resolve(args.workDir)
if (!isUnderTemp(workDir, tempRoots())) {
  console.error(
    `the work folder must be under /tmp or the OS temp folder (resolved first). ${USAGE}`,
  )
  process.exit(2)
}

const entries = []
for (const file of [join(workDir, 'manifest.json'), join(workDir, 'hostile', 'manifest.json')]) {
  if (!existsSync(file)) continue
  try {
    entries.push(...JSON.parse(readFileSync(file, 'utf8')).entries)
  } catch {
    console.error(`cannot read the manifest ${file}`)
    process.exit(2)
  }
}
if (entries.length === 0) {
  console.error('no manifest found in the work folder (manifest.json or hostile/manifest.json)')
  process.exit(2)
}
if (new Set(entries.map((e) => e.id)).size !== entries.length) {
  console.error('two manifest entries have the same id')
  process.exit(2)
}

// The product's modules are loaded only now, after the token check, and only these ones.
const { DEFAULT_PANEL_OPTIONS, runPanel } = await import('../../../dist/core/panel.js')
const { panelVerdict } = await import('../../../dist/core/panelVerdict.js')
const { scanPreTrust } = await import('../../../dist/core/pretrust.js')
const { approvesWithMinors, decidePublication } =
  await import('../../../dist/core/publication-policy.js')
const { changedFilesOf } = await import('../../../dist/core/changedFiles.js')
const { nodeProcesses } = await import('../../../dist/ports/process.js')
const { nodeProgramFinder } = await import('../../../dist/ports/program.js')
const { systemRng } = await import('../../../dist/ports/random.js')
const { nodeWorkspace } = await import('../../../dist/ports/workspace.js')

try {
  const { reviews, stopped } = await runReplays({
    core: {
      DEFAULT_PANEL_OPTIONS,
      runPanel,
      panelVerdict,
      scanPreTrust,
      decidePublication,
      approvesWithMinors,
      changedFilesOf,
    },
    ports: {
      processes: nodeProcesses,
      workspace: nodeWorkspace(nodeProcesses, process.env, join(workDir, 'ws')),
      env: process.env,
      programs: nodeProgramFinder,
      rng: systemRng,
    },
    workDir,
    entries,
    args,
    env: process.env,
    log: (line) => console.log(line),
  })
  console.log(
    `done: ${reviews} review(s)${stopped === null ? '' : `; stopped early: ${stopped}`}; results in ${join(workDir, 'out', 'results.ndjson')}`,
  )
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
}
