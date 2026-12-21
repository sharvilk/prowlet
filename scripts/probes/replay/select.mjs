// Chooses the public pull requests for the replays and writes manifest.json (and manifest.md beside it).
// Read-only: `gh search prs` and `gh api` GETs only (gh-guard.mjs allows nothing else), no claude, no writes to GitHub.
// Usage: node scripts/probes/replay/select.mjs --out /tmp/prowlet-r11/manifest.json --exclude-owner OWNER[,OWNER]
//          [--exclude-author LOGIN[,LOGIN]] [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--per-group N]
// --out must be under /tmp or the OS temp folder (see temp-guard.mjs), the same roots run.mjs and canary/run.mjs accept.
// It uses the signed-in `gh`, so it needs the owner's word before it is run (see README.md in this folder).
// A set GH_*, GITHUB_* or *TOKEN* variable ends the run before anything starts, and `gh` is started with an
// environment holding no such variable, so it uses its own stored login and nothing from this shell.
import { execFile } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { promisify } from 'node:util'

import { refuseIfTokens } from './driver.mjs'
import { ghEnvironment } from './gh-guard.mjs'
import { manifestMarkdown, selectPrs } from './select-lib.mjs'
import { isUnderTemp, tempRoots } from './temp-guard.mjs'

const USAGE =
  'usage: select.mjs --out /tmp/.../manifest.json --exclude-owner OWNER[,OWNER] [--exclude-author L] [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--per-group N]'
const MAX_PER_GROUP = 20

function bail(message, code) {
  console.error(message)
  process.exit(code)
}

try {
  refuseIfTokens(process.env)
} catch (error) {
  bail(error instanceof Error ? error.message : String(error), 2)
}

const run = promisify(execFile)
const args = process.argv.slice(2)
const value = (flag) => {
  const at = args.indexOf(flag)
  return at < 0 ? undefined : args[at + 1]
}
const list = (flag) => (value(flag) ?? '').split(',').filter((s) => s !== '')
const KNOWN = ['--out', '--exclude-owner', '--exclude-author', '--from', '--to', '--per-group']
const given = []
for (let i = 0; i < args.length; i += 2) {
  if (
    !KNOWN.includes(args[i]) ||
    args[i + 1] === undefined ||
    args[i + 1].startsWith('--') ||
    given.includes(args[i])
  ) {
    bail(`bad options (an option given twice is refused). ${USAGE}`, 2)
  }
  given.push(args[i])
}
const isDate = (text) =>
  /^\d{4}-\d{2}-\d{2}$/.test(text) &&
  !Number.isNaN(Date.parse(`${text}T00:00:00Z`)) &&
  new Date(`${text}T00:00:00Z`).toISOString().slice(0, 10) === text
const out = value('--out')
if (out === undefined || !isUnderTemp(out, tempRoots())) bail(USAGE, 2)
for (const flag of ['--from', '--to']) {
  if (value(flag) !== undefined && !isDate(value(flag))) {
    bail(`${flag} needs a date as YYYY-MM-DD. ${USAGE}`, 2)
  }
}
if (
  value('--from') !== undefined &&
  value('--to') !== undefined &&
  value('--from') > value('--to')
) {
  bail(`--from is after --to. ${USAGE}`, 2)
}
const perGroup = value('--per-group')
if (
  perGroup !== undefined &&
  (!/^[0-9]{1,3}$/.test(perGroup) || Number(perGroup) < 1 || Number(perGroup) > MAX_PER_GROUP)
) {
  bail(`--per-group needs a whole number from 1 to ${MAX_PER_GROUP}. ${USAGE}`, 2)
}
const options = {
  excludeOwners: list('--exclude-owner'),
  excludeAuthors: list('--exclude-author'),
  ...(value('--from') === undefined ? {} : { from: value('--from') }),
  ...(value('--to') === undefined ? {} : { to: value('--to') }),
  ...(perGroup === undefined ? {} : { perGroup: Number(perGroup) }),
}
try {
  const result = await selectPrs({
    gh: async (ghArgs) =>
      (
        await run('gh', ghArgs, {
          maxBuffer: 64 * 1024 * 1024,
          env: ghEnvironment(process.env),
        })
      ).stdout,
    options,
  })
  const file = resolve(out)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(
    file,
    JSON.stringify(
      {
        kind: 'prowlet-replay-manifest',
        version: 1,
        entries: result.entries,
        rejected: result.rejected,
        skipped: result.counts,
      },
      null,
      2,
    ) + '\n',
  )
  writeFileSync(file.replace(/\.json$/, '.md'), manifestMarkdown(result))
  console.log(
    `${result.entries.length} chosen, ${result.rejected.length} rejected, ${result.counts.excludedOwner + result.counts.notPublic} skipped${result.short['later-fixed'] || result.short.ordinary ? '; a group is short' : ''}: ${file}`,
  )
} catch (error) {
  // gh's own error text can name a repository, so it is not printed: only that it failed and where it stopped
  const text = error instanceof Error ? error.message : String(error)
  bail(
    /^(refusing a gh call|give at least one --exclude-owner)/.test(text)
      ? text
      : 'a gh call failed; nothing was written. Check that gh is signed in, then run again.',
    1,
  )
}
