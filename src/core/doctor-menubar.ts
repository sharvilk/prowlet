// The menu bar check of `prowlet doctor` (macOS only), one line:
//   nothing installed          ok: the owl is optional, and "not loaded" is expected when there is nothing to load
//   installed                  ok when the agent file and the app are both PRowlet's and the source was built by this
//                              PRowlet and this Node; a warning otherwise, with `prowlet menubar install` as the fix
//   a file at PRowlet's paths  a warning: it was not written by PRowlet; the fix is to move it aside
// Whether launchd has it loaded or running is only reported: a quit owl is not a fault, it starts again at login.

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
