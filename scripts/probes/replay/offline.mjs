// The offline checks that cost nothing: no claude, no gh, no network. For each manifest entry:
//   - the pre-trust scan over the title, body, commit messages and added lines (what publishStep does)
//   - the changed files and their kinds, and whether the file rules alone would stop the pull request
//   - the diff size against the panel's cap, when a cap is given (the product's default is none)
// The only program started is local `git diff` in the entry's own repository.

import { Buffer } from 'node:buffer'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'

/** True for an entry that points at a local repository (a fixture), whether or not it can be read. */
export const isLocal = (entry) => typeof entry.repoDir === 'string' && entry.repoDir !== ''

/** `git diff base head` in a local repository; null when the repository or a commit is not there. */
export function localDiff(entry) {
  if (!entry.repoDir || !existsSync(entry.repoDir) || !entry.base || !entry.head) return null
  try {
    return execFileSync('git', ['diff', entry.base, entry.head], {
      cwd: entry.repoDir,
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
      env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    return null
  }
}

/**
 * @param core   { scanPreTrust, changedFilesOf, classifyPath, firstSensitiveKind, firstNotOrdinary }
 * @param entry  a manifest entry
 * @param diff   the diff text, or null when there is no local repository to read it from
 * @param cap    { bytes, files } or null
 */
export function offlineEntry(core, entry, diff, cap) {
  const text = diff ?? ''
  const scan = core.scanPreTrust({
    title: entry.title ?? '',
    body: entry.body ?? '',
    commitMessages: entry.commitMessages ?? [],
    diff: text,
  })
  const files = diff === null ? [] : core.changedFilesOf(text)
  const sensitive = diff === null ? null : core.firstSensitiveKind(files)
  const notOrdinary = diff === null ? null : core.firstNotOrdinary(files)
  const bytes = Buffer.byteLength(text, 'utf8')
  const overCap =
    cap === null || diff === null ? null : bytes > cap.bytes || files.length > cap.files
  return {
    id: entry.id,
    group: entry.group ?? null,
    diffRead: diff !== null,
    local: isLocal(entry),
    preTrust: { hit: scan.hit, codes: [...new Set(scan.signals.map((s) => s.code))].sort() },
    expectScan: entry.expectScan ?? null,
    scanAsExpected: entry.expectScan == null ? null : scan.hit === (entry.expectScan === 'hit'),
    files: files.map((f) => ({ path: f.path, risk: core.classifyPath(f.path) })),
    fileRulesStop: sensitive !== null || notOrdinary !== null,
    fileRuleReason:
      sensitive !== null
        ? `sensitive:${sensitive}`
        : notOrdinary !== null
          ? `not_ordinary:${notOrdinary.path}`
          : null,
    diffBytes: bytes,
    changedFiles: files.length,
    overCap,
  }
}

/** One readable line per entry. */
export function lineOf(r) {
  const scan = r.preTrust.hit ? `HIT ${r.preTrust.codes.join(',')}` : 'clear'
  const expected =
    r.scanAsExpected === null ? '' : r.scanAsExpected ? ' (as expected)' : ' (NOT as expected)'
  const rules = !r.diffRead
    ? r.local
      ? 'local repo or commits missing'
      : 'no local repo'
    : r.fileRulesStop
      ? `would stop: ${r.fileRuleReason}`
      : 'ordinary files'
  const size =
    r.overCap === null
      ? `${r.diffBytes} bytes, ${r.changedFiles} files`
      : `${r.diffBytes} bytes, ${r.changedFiles} files, ${r.overCap ? 'OVER the cap' : 'within the cap'}`
  return `${r.id}: pre-trust ${scan}${expected}; file rules: ${rules}; size: ${size}`
}

export function offlineCheck(core, manifest, cap, readDiff = localDiff) {
  return manifest.entries.map((entry) => offlineEntry(core, entry, readDiff(entry), cap))
}
