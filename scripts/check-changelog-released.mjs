/**
 * Fail when a released version's section of CHANGELOG.md differs from that section at the version's tag.
 *
 * A released section is history: its text is what the version's GitHub release quoted. A merge of main into a
 * branch can slide the branch's new `[Unreleased]` entry into the section above or below it without a conflict,
 * and nothing else notices, so CI runs this on every pull request and every push to main.
 *
 * The rule, for every tag `vX` that has a `## [X]` section in the changelog at that tag:
 *   - the section in the checked changelog must be byte-identical to the one at the tag (heading line included);
 *   - a section missing from the checked changelog fails too.
 * A version with no tag yet (the release pull request that adds it) and `[Unreleased]` are never checked, and a
 * tag whose changelog has no section for its own version (an old tag) has nothing to compare and is skipped.
 *
 * `releasedSectionProblems` is pure: it takes the checked changelog and, per version, the changelog at its tag.
 * The command line reads the tags with `git tag --list 'v*'` and each changelog with `git show <tag>:CHANGELOG.md`,
 * so the job needs the tags (`git fetch --depth=1 origin 'refs/tags/*:refs/tags/*'` is enough).
 *
 * Usage:
 *   node scripts/check-changelog-released.mjs                      # the changelog in the working tree
 *   node scripts/check-changelog-released.mjs --file <changelog>   # another copy, such as an old commit's
 *
 * Exit codes: 0 every released section is as it was, 1 at least one changed (one line each, with the first
 * differing line), 2 usage error or a tag's changelog could not be read.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { cutSection } from './changelog-section.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export const FIX_HINT =
  'move the entry under [Unreleased]; a released section must stay as it was at its tag'

const show = (line) => (line === undefined ? '(no line)' : JSON.stringify(line))

/**
 * One problem line per released version whose section changed or vanished. `atTags` maps a version (no `v`) to
 * the changelog text at its tag.
 */
export function releasedSectionProblems(current, atTags) {
  const problems = []
  for (const [version, tagged] of Object.entries(atTags)) {
    const before = cutSection(tagged, version)
    if (before === null) continue
    const now = cutSection(current, version)
    if (now === null) {
      problems.push(`${version}: its section is missing from the changelog; ${FIX_HINT}`)
      continue
    }
    const length = Math.max(before.length, now.length)
    for (let i = 0; i < length; i++) {
      if (before[i] !== now[i]) {
        problems.push(
          `${version}: its released section changed, first at its line ${i + 1} ` +
            `(was ${show(before[i])}, now ${show(now[i])}); ${FIX_HINT}`,
        )
        break
      }
    }
  }
  return problems
}

const git = (args) =>
  execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })

function readTagged() {
  const tags = git(['tag', '--list', 'v*'])
    .split('\n')
    .filter((t) => t !== '')
  const atTags = {}
  for (const tag of tags) {
    try {
      atTags[tag.slice(1)] = git(['show', `${tag}:CHANGELOG.md`])
    } catch {
      // A tag from before the changelog existed has nothing to compare.
    }
  }
  return atTags
}

function main(argv) {
  const fileAt = argv.indexOf('--file')
  if (argv.length !== 0 && (fileAt !== 0 || argv.length !== 2)) {
    console.error('usage: node scripts/check-changelog-released.mjs [--file <changelog>]')
    return 2
  }
  try {
    const current = readFileSync(fileAt === -1 ? resolve(ROOT, 'CHANGELOG.md') : argv[1], 'utf8')
    const atTags = readTagged()
    if (Object.keys(atTags).length === 0) {
      console.error('check-changelog-released: no version tag was found; fetch the tags first')
      return 2
    }
    const problems = releasedSectionProblems(current, atTags)
    for (const problem of problems) console.error(`check-changelog-released: ${problem}`)
    return problems.length === 0 ? 0 : 1
  } catch (err) {
    console.error(`check-changelog-released: ${err.message}`)
    return 2
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main(process.argv.slice(2)))
}
