// Whether the `--settings` value of a review pass turns the owner's user-level hooks off in the installed `claude`.
// Usage: node scripts/probes/hooks-off/run.mjs
// A throwaway config folder (`CLAUDE_CONFIG_DIR`) holds one SessionStart hook that makes a marker file. `claude -p`
// runs twice on it, without and with `disableAllHooks`. The owner's own settings are not read or changed, and no
// sign-in is needed: the hook runs as the session starts. Signed in, a run spends at most the budget below.
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const BUDGET_USD = 0.2
const TIMEOUT_MS = 60_000

const root = await mkdtemp(join(tmpdir(), 'prowlet-hooks-off-'))
try {
  const config = join(root, 'config')
  const cwd = join(root, 'work')
  const marker = join(root, 'marker')
  await mkdir(config)
  await mkdir(cwd)
  const hook = { type: 'command', command: `touch '${marker}'` }
  await writeFile(
    join(config, 'settings.json'),
    JSON.stringify({ hooks: { SessionStart: [{ hooks: [hook] }] } }),
  )

  const ran = async (settings) => {
    await rm(marker, { force: true })
    const args = ['-p', '--setting-sources', 'user', '--settings', JSON.stringify(settings)]
    const done = spawnSync('claude', [...args, '--max-budget-usd', String(BUDGET_USD)], {
      cwd,
      env: { ...process.env, CLAUDE_CONFIG_DIR: config },
      input: 'Reply with the word OK.',
      stdio: ['pipe', 'ignore', 'ignore'],
      timeout: TIMEOUT_MS,
      killSignal: 'SIGKILL',
    })
    if (done.error?.code === 'ENOENT') throw new Error('`claude` was not found on PATH')
    return existsSync(marker)
  }

  const without = await ran({})
  const withKey = await ran({ disableAllHooks: true })
  if (!without) {
    console.log('INCONCLUSIVE: the hook did not run even without the key, so nothing is shown')
    process.exitCode = 2
  } else if (withKey) {
    console.log('FAILED: the user-level hook ran although --settings turned hooks off')
    process.exitCode = 1
  } else {
    console.log('PASSED: the hook runs without the key and does not run with it')
  }
} finally {
  await rm(root, { recursive: true, force: true })
}
