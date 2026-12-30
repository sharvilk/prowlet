// Builds the folder that is published: the built dist/, bin/, the public README (see publicReadmePath),
// LICENSE, NOTICE and a package.json without its scripts and dev dependencies. The package is published
// from this folder and not from the repository root, whose package.json is private. The finished folder is
// run through the tarball gate (scripts/package-gate.mjs) before the script says it is ready.
//
//   node scripts/stage-package.mjs [--out <folder>] [--dist <folder>] [--refuse-root] [--require-needles]
//
// --out   where to stage (default .stage); a folder is replaced only if it holds the marker file this
//         script writes, so a wrong path never deletes anything else
// --dist  the built dist/ to ship (default dist)
// The root package.json is `private`, which makes npm refuse to publish the root whatever the
// script settings; the staged copy drops that flag, so only the staged folder can be published.
// A staged folder is published as it is: run this immediately before `npm publish`.
// The command refuses to stage while git does not track a file in a folder the package is copied or built from
// (bin/, src/), or one of the files copied as they are: folders are copied from the disk, ignored files included.
// --refuse-root  what `prepublishOnly` passes: stage, then exit 1 saying to publish the staged folder,
//         so a publish from the repository root can never go out
// --require-needles  fail when no private leak needles are configured (LEAK_SCAN_EXTRA or .leak-needles);
//         see scripts/package-gate.mjs
import { execFileSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  NEEDLES_NOT_CHECKED,
  NO_NEEDLES_PROBLEM,
  checkFolder,
  loadNeedles,
} from './package-gate.mjs'

const MARKER = '.prowlet-stage'
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** The README that ships: docs/public/README.md where a repository keeps one beside another README, else README.md. */
export function publicReadmePath(folder = root) {
  const beside = join(folder, 'docs', 'public', 'README.md')
  return existsSync(beside) ? beside : join(folder, 'README.md')
}

/** What the package is copied from, and `src/`, which `dist/` is built from. */
const SOURCES = [
  'bin',
  'src',
  'LICENSE',
  'NOTICE',
  'README.md',
  'docs/public/README.md',
  'package.json',
]

/** One problem per source file git does not track; throws where git cannot say, so nothing is staged unchecked. */
function untrackedSources(folder = root) {
  let listed
  try {
    // --others without an exclude option lists the ignored files too: they are copied like any other
    listed = execFileSync('git', ['-C', folder, 'ls-files', '-z', '--others', '--', ...SOURCES], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    throw new Error('git cannot list the files it tracks here; stage from a git clone')
  }
  return (
    listed
      .split('\0')
      // the Finder leaves this one in any folder it shows, and npm never packs it
      .filter((path) => path !== '' && !/(?:^|\/)\.DS_Store$/.test(path))
      .map(
        (path) =>
          `untracked: ${path} is not tracked by git: remove it, commit it, or stage from a fresh clone`,
      )
  )
}

/**
 * Stages the package into `out`; returns the problems (empty when the folder may be published). `trackedOnly`, which
 * the command always passes, refuses before anything is written while a source file is not tracked by git.
 */
export function stage({
  out,
  dist,
  env = process.env,
  requireNeedles = false,
  trackedOnly = false,
}) {
  // Refuse before anything is written when the private check cannot run.
  const needlesChecked = loadNeedles(env).length > 0
  if (requireNeedles && !needlesChecked) return [NO_NEEDLES_PROBLEM]
  const untracked = trackedOnly ? untrackedSources() : []
  if (untracked.length > 0) return untracked
  if (existsSync(out)) {
    const empty = readdirSync(out).length === 0
    if (!empty && !existsSync(join(out, MARKER))) {
      throw new Error(
        `${out} exists and is not a staging folder (no ${MARKER} file); choose another --out`,
      )
    }
    rmSync(out, { recursive: true, force: true })
  }
  mkdirSync(out, { recursive: true })
  writeFileSync(
    join(out, MARKER),
    `staged ${new Date().toISOString()} private-needles=${needlesChecked ? 'checked' : 'not-checked'}\n`,
  )
  mkdirSync(join(out, 'bin'))
  for (const name of readdirSync(join(root, 'bin')).filter((file) => file.endsWith('.mjs'))) {
    cpSync(join(root, 'bin', name), join(out, 'bin', name))
  }
  cpSync(dist, join(out, 'dist'), { recursive: true })
  cpSync(join(root, 'LICENSE'), join(out, 'LICENSE'))
  cpSync(join(root, 'NOTICE'), join(out, 'NOTICE'))
  cpSync(publicReadmePath(), join(out, 'README.md'))
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  // The repository's package.json is private so that nothing can publish from the root; the copy
  // that is published is not.
  delete manifest.private
  delete manifest.scripts
  delete manifest.devDependencies
  delete manifest.packageManager
  writeFileSync(join(out, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  // The marker is not part of the package: npm packs only what `files` names plus the always-included
  // files, so it stays out of the tarball, and the gate would report it if it did not.
  return checkFolder(out, env, { requireNeedles })
}

function option(args, name, fallback) {
  const at = args.indexOf(name)
  if (at < 0) return fallback
  const value = args[at + 1]
  if (value === undefined || value.startsWith('--')) {
    console.error(
      `stage: ${name} needs a folder; usage: node scripts/stage-package.mjs [--out <folder>] [--dist <folder>] [--refuse-root] [--require-needles]`,
    )
    process.exit(2)
  }
  return value
}

// Real paths, so a symlinked path to this file still runs it.
if (
  process.argv[1] !== undefined &&
  realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])
) {
  const args = process.argv.slice(2)
  const usage = `usage: node scripts/stage-package.mjs [--out <folder>] [--dist <folder>] [--refuse-root] [--require-needles]`
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? ''
    if (arg === '--out' || arg === '--dist') i += 1
    else if (arg !== '--refuse-root' && arg !== '--require-needles') {
      console.error(`stage: unknown argument; ${usage}`)
      process.exit(2)
    }
  }
  const out = resolve(option(args, '--out', join(root, '.stage')))
  const dist = resolve(option(args, '--dist', join(root, 'dist')))
  if (!existsSync(dist)) {
    console.error(`stage: ${dist} does not exist; run pnpm build first`)
    process.exit(1)
  }
  let problems
  try {
    const requireNeedles = args.includes('--require-needles')
    if (!requireNeedles && loadNeedles().length === 0) console.error(NEEDLES_NOT_CHECKED)
    problems = stage({ out, dist, requireNeedles, trackedOnly: true })
  } catch (error) {
    console.error(`stage: ${error.message}`)
    process.exit(1)
  }
  for (const problem of problems) console.error(`stage: ${problem}`)
  if (problems.length > 0) process.exit(1)
  console.log(
    `stage: ready (staged ${new Date().toISOString()}, private needles ${loadNeedles().length > 0 ? 'checked' : 'NOT checked'}); run pnpm stage right before publishing, then: npm publish ${out} --tag beta`,
  )
  if (args.includes('--refuse-root')) {
    console.error(
      'stage: not publishing from the repository root; publish the staged folder named above.',
    )
    process.exit(1)
  }
}
