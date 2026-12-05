// The Node version check, kept free of imports so it runs before anything in dist/ is loaded:
// PRowlet uses `node:sqlite`, which older Nodes lack, and the failure there would be a stack trace.

/** The oldest Node that runs PRowlet; package.json `engines.node` says the same. */
export const NODE_MINIMUM = '22.15.0'

const parts = (version) => version.split('.').map((part) => Number.parseInt(part, 10))

/** True when `found` ("22.15.0", a `process.versions.node`) is `needed` or newer. */
export function nodeIsNewEnough(found, needed = NODE_MINIMUM) {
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

/** The one line to print for a Node that is too old, or `undefined` when it is new enough. */
export function nodeVersionProblem(found, needed = NODE_MINIMUM) {
  if (nodeIsNewEnough(found, needed)) return undefined
  return `prowlet needs Node ${needed} or newer; this is Node ${found}.`
}

/** Prints the line and exits 2 (the usage code) when `found` is too old; returns otherwise. */
export function requireNode(found, exit = (code) => process.exit(code), print = console.error) {
  const problem = nodeVersionProblem(found)
  if (problem === undefined) return
  print(problem)
  exit(2)
}
