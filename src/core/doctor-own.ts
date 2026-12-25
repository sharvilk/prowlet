// The doctor's one line about the owner's own pull requests, for somebody who does not know the setting is there:
// it is off everywhere, and the watcher left one of theirs alone lately in a listed repository. What the state database
// holds is all it reads, so GitHub is asked nothing; a pull request nothing was ever heard about is not seen. It is
// information, never a warning.

import { resolveConfigFile } from './doctor-config.js'
import { result } from './doctor-types.js'
import type { CheckResult, StateView } from './doctor-types.js'
import type { Ports } from './ports.js'
import { ownScopesOf, resolveRepo } from './watch-scope.js'

export const OWN_CHECK_ID = 'watch.own'
const LATELY_DAYS = 14
const DAY_MS = 86_400_000
const LINE =
  `Your own pull requests are not reviewed, and PRowlet saw some in a listed repository in the last ${LATELY_DAYS} days. ` +
  'To have them reviewed for your eyes only, set `own_pull_requests = "private"` under [watch].'

export async function ownPullChecks(
  ports: Pick<Ports, 'app' | 'clock'>,
  store: StateView | null,
): Promise<CheckResult[]> {
  const { app, clock } = ports
  try {
    const resolved = resolveConfigFile(app, await app.readConfig())
    if (store === null || resolved === null || !resolved.ok) return []
    const { watch } = resolved.config
    if (ownScopesOf(watch).length > 0) return []
    const seen = store
      .listOwnSkips(clock.now() - LATELY_DAYS * DAY_MS)
      .some((repo) => resolveRepo(watch, repo).allowed)
    return seen ? [result(OWN_CHECK_ID, 'ok', LINE)] : []
  } catch {
    // an unreadable file or state database is its own check's to report
    return []
  }
}
