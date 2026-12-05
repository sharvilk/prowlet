// Which Node versions run PRowlet. The same minimum is in bin/node-version.mjs (which has to run
// before dist/ loads, so it cannot import this) and in package.json `engines.node`; a test keeps
// the three together.

/** The oldest Node that runs PRowlet. */
export const NODE_MINIMUM = '22.15.0'

const parts = (version: string): number[] =>
  version.split('.').map((part) => Number.parseInt(part, 10))

/** True when `found` (a `process.versions.node` such as "22.15.0") is `needed` or newer. */
export function nodeIsNewEnough(found: string, needed: string = NODE_MINIMUM): boolean {
  const have = parts(found)
  const want = parts(needed)
  for (let i = 0; i < want.length; i++) {
    const a = have[i] ?? 0
    const b = want[i] ?? 0
    if (Number.isNaN(a)) return false
    if (a !== b) return a > b
  }
  return true
}
