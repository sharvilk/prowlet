/**
 * Print one version's section of the root CHANGELOG.md, as the notes of that version's GitHub Release.
 *
 * The release workflow feeds this straight into `gh release create --notes-file`, so the release notes and
 * the changelog cannot drift: there is one source of truth and the Release only quotes it. It is a tested
 * script rather than a line of `awk` in the workflow because a silent mis-extraction publishes empty or wrong
 * notes, and a workflow one-liner cannot be tested before the tag is already pushed. It fails loudly on a
 * missing section, an empty one and one past GitHub's size cap.
 *
 * The `verify` job of the release workflow runs it before anything is published, because a changelog is a
 * two-line edit while an npm tarball is immutable outside a 72-hour window; the notes it writes travel in the
 * release artifact, and the `github-release` job, after the publish, uses that file and runs nothing itself.
 *
 * Usage:
 *   node scripts/changelog-section.mjs 0.1.0
 *   node scripts/changelog-section.mjs v0.1.0                    # a leading `v` is accepted, tags carry it
 *   node scripts/changelog-section.mjs 0.1.0 --file path/to/CHANGELOG.md
 */
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

// GitHub rejects a release body over 125,000 characters; the margin leaves room for anything a caller appends.
export const MAX_BODY_LIMIT = 125_000
export const MAX_BODY = 120_000

/**
 * One version's section exactly as written: its `## ` heading line through the line before the next `## `
 * heading, as an array of lines, or `null` when the version has no section. Shared by the release notes and the
 * check that a released section never changes, so both cut a section the same way.
 */
export function cutSection(markdown, version) {
  const v = String(version).replace(/^v/, '')
  const lines = markdown.split('\n')
  // `## [0.1.0] — 2026-12-05`, `## [0.1.0]` and `## 0.1.0` all match: the brackets are Keep a Changelog style
  // but not universal, and a release must not fail over a formatting variant.
  const escaped = v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const heading = new RegExp(`^##\\s+\\[?${escaped}\\]?(\\s|$)`)
  const start = lines.findIndex((l) => heading.test(l))
  if (start === -1) return null

  let end = lines.length
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s/.test(lines[i])) {
      end = i
      break
    }
  }
  return lines.slice(start, end)
}

/**
 * The body of `## [<version>] ...` up to (not including) the next `## ` heading, trimmed. Throws, with the
 * reason, when the version has no section, the section is empty, or it is past the size cap.
 */
export function extractSection(markdown, version) {
  const v = String(version).replace(/^v/, '')
  const section = cutSection(markdown, version)
  if (section === null) throw new Error(`no "## [${v}]" section in the changelog`)

  let body = section.slice(1).join('\n').trim()

  // Drop trailing HTML comments: editorial notes to whoever maintains the changelog, invisible when rendered,
  // which the last section would otherwise absorb into the Release. Peeled one at a time from the end.
  while (body.endsWith('-->')) {
    const previousClose = body.lastIndexOf('-->', body.length - 4)
    const open = body.indexOf('<!--', previousClose === -1 ? 0 : previousClose + 3)
    if (open === -1 || open > body.length - 7) break // a stray `-->` that closes no comment
    body = body.slice(0, open).trimEnd()
  }
  body = body.trim()

  if (body === '') throw new Error(`the "## [${v}]" section is empty`)

  // Fail here, with the real number, rather than letting `gh release create` fail opaquely after the tag is public.
  if (body.length > MAX_BODY) {
    throw new Error(
      `the "## [${v}]" section is ${body.length} characters, over the ${MAX_BODY} this script allows ` +
        `(GitHub's limit for a release body is ${MAX_BODY_LIMIT}). Write curated notes instead and link to ` +
        'the changelog: a section this large is usually an accumulated development log.',
    )
  }
  return body
}

function main(argv) {
  const fileAt = argv.indexOf('--file')
  const file = fileAt === -1 ? resolve(ROOT, 'CHANGELOG.md') : argv[fileAt + 1]
  const fileValueAt = fileAt === -1 ? -1 : fileAt + 1
  const version = argv.find((a, i) => !a.startsWith('--') && i !== fileValueAt)
  if (!version || !file) {
    console.error('usage: node scripts/changelog-section.mjs <version> [--file <changelog>]')
    return 2
  }
  try {
    process.stdout.write(`${extractSection(readFileSync(file, 'utf8'), version)}\n`)
  } catch (err) {
    console.error(`changelog-section: ${err.message}`)
    return 1
  }
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main(process.argv.slice(2)))
}
