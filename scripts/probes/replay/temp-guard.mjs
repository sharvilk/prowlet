// Where the replay tooling may write: under a temp folder, judged by the real path, so a link inside /tmp that
// points elsewhere does not pass. A dangling link (one whose target is missing) is refused, not treated as a
// folder that does not exist yet, because writing through it would create the target outside the temp folder.

import { lstatSync, realpathSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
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

/**
 * The folders the replay tooling that only writes (select.mjs, replay run.mjs, make-hostile.mjs) may use: `/tmp`,
 * `/private/tmp`, and the OS temp folder (`$TMPDIR`) as its real path, but only when that is a private folder of this
 * user: a real folder (not a link), owned by the current user, closed to group and others (mode 700), and neither the
 * account's home folder, inside it, nor above it. So one variable cannot widen the boundary to `/Users`, `/usr/local`,
 * the home folder or a shared folder. `home` is the account's own home from the user database, not `$HOME`.
 */
export function tempRoots(temp = tmpdir(), home = userInfo().homedir) {
  const roots = ['/private/tmp', '/tmp']
  try {
    if (lstatSync(temp).isSymbolicLink()) return roots
    const real = realpathSync(temp)
    // owner and mode are read from the real folder itself, the one that is then returned
    const stat = lstatSync(real)
    if (!stat.isDirectory()) return roots
    const uid = process.getuid?.()
    if (uid !== undefined && stat.uid !== uid) return roots
    if ((stat.mode & 0o077) !== 0) return roots
    const realHome = realpathSync(home)
    const related =
      real === realHome || real.startsWith(realHome + sep) || realHome.startsWith(real + sep)
    if (!related) roots.push(real)
  } catch {
    // an unreadable temp folder or home adds nothing
  }
  return roots
}
