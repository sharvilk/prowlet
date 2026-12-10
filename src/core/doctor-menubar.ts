// The menu bar check of `prowlet doctor` (macOS only): not installed is fine, it is optional; installed is checked for
// being whole, built by this PRowlet and known to launchd. A quit owl is not a fault: it starts again at login.

import { result } from './doctor-types.js'
import type { CheckResult } from './doctor-types.js'
import { describeStatus, menubarStatus } from './menubar-install.js'
import type { Ports } from './ports.js'

export async function menubarChecks(
  ports: Pick<Ports, 'processes' | 'setup' | 'app' | 'clock' | 'sleeper'>,
): Promise<CheckResult[]> {
  const status = await menubarStatus(ports)
  if (status.kind === 'unsupported') return []
  const { ok, line, fix } = describeStatus(status)
  return [
    result(
      'menubar',
      ok ? 'ok' : 'warn',
      line.replace(/^Menu bar: /, 'The menu bar: ').replace(/\.?$/, '.'),
      fix,
    ),
  ]
}
