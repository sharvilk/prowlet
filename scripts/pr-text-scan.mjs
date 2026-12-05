// The pull request text check: a pull request's title and body are public, so neither may hold a private
// needle. The needles are the package gate's: the LEAK_SCAN_EXTRA variable (a repository secret in CI), else a
// gitignored `.leak-needles` file, with the same line format (`=` makes a line case-sensitive, `#` starts a
// comment) and the same matching (literal, any whitespace run matches any whitespace run, so a phrase wrapped
// over a line break is found). A finding names the field, never the needle or the text: a public run's log is a
// second copy of whatever it prints.
//
//   PR_TITLE=... PR_BODY=... node scripts/pr-text-scan.mjs
//
//   PR_TITLE         required, non-empty
//   PR_BODY          required but may be empty (a pull request can have no body)
//   REQUIRE_NEEDLES  `true` when the needles must be there (the workflow sets it for a pull request from this
//                    repository): without them the check fails. A fork's pull request gets no secret and runs
//                    with the value `false`: it passes with a notice, because there is nothing to compare with.
//
// Exit 0 clean (or no needles and none required); 1 a finding; 2 an input that is missing or needles that
// are required and absent. It fails closed: anything it cannot read is a failure, never a pass.

import { pathToFileURL } from 'node:url'

import { loadNeedles, needlePattern } from './package-gate.mjs'

/**
 * @param {NodeJS.ProcessEnv} env
 * @param {string} [needleRoot] where the `.leak-needles` fallback is read (default: this repository's root)
 * @returns {{ code: number, lines: string[] }}
 */
export function checkPullRequestText(env, needleRoot) {
  const title = env.PR_TITLE
  const body = env.PR_BODY
  if (title === undefined || title.trim() === '') {
    return { code: 2, lines: ['pr-text-scan: PR_TITLE is missing or empty'] }
  }
  if (body === undefined) {
    return {
      code: 2,
      lines: ['pr-text-scan: PR_BODY is not set (an empty body is fine, an unset one is not)'],
    }
  }
  const needles = loadNeedles(env, needleRoot)
  if (needles.length === 0) {
    if (env.REQUIRE_NEEDLES === 'true') {
      return {
        code: 2,
        lines: [
          'pr-text-scan: no private needles, and this pull request must be checked with them',
        ],
      }
    }
    return {
      code: 0,
      lines: [
        '::notice::pr-text-scan: no private needles available (a fork or a bot pull request), nothing to compare with',
      ],
    }
  }
  const patterns = needles.map((needle) => needlePattern(needle))
  const lines = []
  for (const [field, text] of [
    ['title', title],
    ['body', body],
  ]) {
    const hits = patterns.filter((pattern) => pattern.test(text)).length
    if (hits > 0)
      lines.push(`pr-text-scan: the ${field} holds ${hits} private needle${hits === 1 ? '' : 's'}`)
  }
  return lines.length > 0 ? { code: 1, lines } : { code: 0, lines: ['pr-text-scan: ok'] }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { code, lines } = checkPullRequestText(process.env)
  for (const line of lines) (code === 0 ? console.log : console.error)(line)
  process.exit(code)
}
