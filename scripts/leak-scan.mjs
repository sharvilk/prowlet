// The tracked-tree leak scan: every tracked text file of the repository is searched for the private needles, with
// the package gate's own loader and matcher (scripts/package-gate.mjs), so a needle means the same thing here as
// in the tarball scan and the pull request text check. A finding names a path and a line, never the needle: a
// public run's log is a second copy of whatever it prints.
//
//   node scripts/leak-scan.mjs [--require-needles] [folder]
//
//   folder            the repository to scan (default: this one). Its files come from `git ls-files` when it is a
//                     repository; otherwise the folder is walked, skipping .git, node_modules, dist, .test-dist,
//                     .stage, .worktrees, .scratch and the .leak-needles file itself
//   --require-needles fail when no needles are configured; REQUIRE_NEEDLES=true in the environment does the same.
//                     CI sets it for a push, for a run started on a branch and for a pull request from this
//                     repository; a fork's pull request and dependabot's get no secret, and the scan then passes with
//                     a notice
//
// The needles are LEAK_SCAN_EXTRA (a repository secret in CI), else the gitignored `.leak-needles` in the folder.
// A symlink is scanned as its target text and its path, and one whose target is absolute or outside the folder is a
// finding. The needles are not searched in binary files (a NUL byte in the first 8000 bytes), and untracked files are
// skipped. A JPEG or PNG that carries anything besides its picture (Exif, XMP, IPTC, a comment, a text chunk) is a
// finding, with or without needles: see picture-metadata.mjs. A file that cannot be read is a failure, and so is a
// folder with no files at all.
//
// Exit 0 clean (the needles not compared when there are none and none are required); 1 a finding or an unreadable
// file; 2 a usage error, required
// needles that are absent, or nothing to scan.

import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

import { loadNeedles, needleMatcher } from './package-gate.mjs'
import { PICTURE_ADVICE, pictureMetadata } from './picture-metadata.mjs'

const SKIP_FOLDERS = new Set([
  '.git',
  'node_modules',
  'dist',
  '.test-dist',
  '.stage',
  '.worktrees',
  '.scratch',
])
const NEEDLE_FILE = '.leak-needles'
/** How a WOFF2 font starts: the one binary kind besides the two pictures that may be in the tree. */
const WOFF2 = 'wOF2'

/** What is wrong with a binary file, whatever its name says: words of ours in its bytes, or a kind nothing here reads. */
function binaryProblems(bytes, matcher) {
  const readable =
    pictureMetadata(bytes) !== null || bytes.subarray(0, WOFF2.length).toString('latin1') === WOFF2
  return [
    ...(readable ? [] : ['is a binary file of a kind this scan cannot read']),
    ...(matcher('', bytes.toString('latin1')).lines.length > 0
      ? ['holds a private needle in its bytes']
      : []),
  ]
}

/**
 * Why a symlink may not be in the tree, or null when it is fine: its target is an absolute path, or a relative one
 * that resolves outside `folder`. `rel` is the link's path relative to `folder`.
 */
export function linkEscape(folder, rel) {
  const target = readlinkSync(join(folder, rel))
  if (isAbsolute(target)) return 'an absolute path'
  const inside = relative(resolve(folder), resolve(folder, dirname(rel), target))
  if (inside === '..' || inside.startsWith('..' + sep) || isAbsolute(inside))
    return 'a path outside the tree'
  return null
}

/** The files to scan, relative to `folder`: `git ls-files` for a repository, else a walk. */
function listFiles(folder) {
  if (existsSync(join(folder, '.git'))) {
    const out = execFileSync('git', ['-C', folder, 'ls-files', '-z'], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    })
    return out.split('\0').filter((path) => path !== '')
  }
  const found = []
  const walk = (dir) => {
    for (const entry of readdirSync(join(folder, dir), { withFileTypes: true })) {
      const rel = dir === '' ? entry.name : join(dir, entry.name)
      if (entry.isDirectory()) {
        if (!SKIP_FOLDERS.has(entry.name)) walk(rel)
      } else if (rel !== NEEDLE_FILE) found.push(rel)
    }
  }
  walk('')
  return found
}

/**
 * @param {{ folder: string, env: NodeJS.ProcessEnv, requireNeedles: boolean }} input
 * @returns {{ code: number, lines: string[] }}
 */
export function scanTree({ folder, env, requireNeedles }) {
  const needles = loadNeedles(env, folder)
  if (needles.length === 0 && requireNeedles) {
    return {
      code: 2,
      lines: [
        'leak-scan: no private needles configured: set LEAK_SCAN_EXTRA or create .leak-needles',
      ],
    }
  }
  const matcher = needleMatcher(needles)
  const lines = []
  let scanned = 0
  let hidden = 0
  let dirtyPicture = false
  for (const path of listFiles(folder)) {
    const full = join(folder, path)
    let text = null
    let problems = []
    try {
      if (lstatSync(full).isSymbolicLink()) {
        // A link is read as its target text. One that points at an absolute path or out of the tree is a finding:
        // the file behind it is on the machine that made the tree, and is neither scanned nor shipped by git.
        const escape = linkEscape(folder, path)
        if (escape !== null) {
          const shown =
            matcher(path, '').pathHits > 0 ? '<a path that holds a private needle>' : path
          lines.push(`leak-scan: ${shown} is a symlink to ${escape}`)
          continue
        }
        text = readlinkSync(full)
      } else {
        const bytes = readFileSync(full)
        const metadata = pictureMetadata(bytes) ?? []
        if (metadata.length > 0) dirtyPicture = true
        problems = metadata.map((kind) => `holds ${kind}`)
        if (!bytes.subarray(0, 8000).includes(0)) text = bytes.toString('utf8')
        else problems.push(...binaryProblems(bytes, matcher))
      }
    } catch {
      // Never print the path here: it may be the thing that matches.
      lines.push('leak-scan: a tracked file could not be read')
      continue
    }
    if (text !== null) scanned += 1
    const hits = matcher(path, text ?? '')
    // A path that holds a needle is never printed, in this finding or in the line findings of the file.
    let shown = path
    if (hits.pathHits > 0) {
      hidden += 1
      shown = `<path ${hidden} holds a private needle>`
      lines.push(`leak-scan: tracked path ${hidden} matches a private needle`)
    }
    for (const line of hits.lines)
      lines.push(`leak-scan: ${shown}:${line} matches a private needle`)
    for (const problem of problems) lines.push(`leak-scan: ${shown} ${problem}`)
  }
  if (dirtyPicture) lines.push(`leak-scan: ${PICTURE_ADVICE}`)
  if (needles.length === 0 && lines.length === 0) {
    return {
      code: 0,
      lines: [
        '::notice::leak-scan: no private needles available (a fork or a bot pull request), nothing to compare with',
      ],
    }
  }
  if (scanned === 0 && lines.length === 0) {
    return { code: 2, lines: ['leak-scan: no files to scan, so nothing was checked'] }
  }
  if (lines.length > 0) return { code: 1, lines }
  return { code: 0, lines: [`leak-scan: ok, ${scanned} files`] }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2)
  const usage = 'usage: node scripts/leak-scan.mjs [--require-needles] [folder]'
  const options = args.filter((arg) => arg.startsWith('--'))
  const rest = args.filter((arg) => !arg.startsWith('--'))
  if (options.some((arg) => arg !== '--require-needles') || rest.length > 1) {
    console.error(`leak-scan: ${usage}`)
    process.exit(2)
  }
  const root = resolve(fileURLToPath(import.meta.url), '..', '..')
  const folder = resolve(rest[0] ?? root)
  if (!existsSync(folder)) {
    console.error(`leak-scan: ${relative(process.cwd(), folder) || folder} does not exist`)
    process.exit(2)
  }
  const { code, lines } = scanTree({
    folder,
    env: process.env,
    requireNeedles: options.length > 0 || process.env.REQUIRE_NEEDLES === 'true',
  })
  for (const line of lines) (code === 0 ? console.log : console.error)(line)
  process.exit(code)
}
