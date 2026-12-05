// Where the replay tooling may write: under a temp folder, judged by the real path, so a link inside /tmp that
// points elsewhere does not pass. A dangling link (one whose target is missing) is refused, not treated as a
// folder that does not exist yet, because writing through it would create the target outside the temp folder.

import { lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'

/**
 * The real path of the nearest entry that exists, plus the rest, so a link cannot lead out of the temp folder.
 * Throws when that nearest entry is a link that leads nowhere.
 */
export function realOf(path) {
  let head = resolve(path)
  const rest = []
  while (lstatSync(head, { throwIfNoEntry: false }) === undefined) {
    rest.unshift(basename(head))
    head = dirname(head)
  }
  try {
    return join(realpathSync(head), ...rest)
  } catch {
    throw new Error('refusing a path that goes through a link that leads nowhere')
  }
}

/** True when the real path of `path` is strictly inside one of the (real paths of the) roots. */
export function isUnderTemp(path, roots = ['/private/tmp', '/tmp']) {
  try {
    const real = realOf(path)
    return roots.map(realOf).some((root) => real.startsWith(root + sep))
  } catch {
    return false
  }
}
