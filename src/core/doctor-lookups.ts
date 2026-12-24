// `prowlet doctor`, when `[review] lookups` is on: whether git runs and the lookup tool server starts and
// answers. Nothing is said when both do, or when the setting is off.

import { resolveConfigFile } from './doctor-config.js'
import { result } from './doctor-types.js'
import type { CheckResult } from './doctor-types.js'
import type { DoctorPorts } from './doctor-checks.js'
import { LOOKUP_COMMAND } from './lookups.js'
import type { ConfigFile } from './ports.js'

const START_MS = 15_000
const HELLO = '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n'

export async function lookupChecks(ports: DoctorPorts): Promise<CheckResult[]> {
  const { app, setup, processes } = ports
  let file: ConfigFile
  try {
    file = await app.readConfig()
  } catch {
    return []
  }
  const resolved = resolveConfigFile(app, file)
  if (resolved === null || !resolved.ok || !resolved.config.review.lookups) return []

  const runs = async (program: string, args: string[], stdin?: string): Promise<string | null> => {
    try {
      const ran = await processes.run(program, args, {
        // neither program cares where it runs, and PRowlet's own folder may not be there yet
        cwd: '/',
        env: setup.env,
        timeoutMs: START_MS,
        group: true,
        ...(stdin === undefined ? {} : { stdin }),
      })
      return !ran.timedOut && ran.exit.code === 0 ? ran.stdout : null
    } catch {
      return null
    }
  }
  const git = await runs('git', ['--version'])
  // Given a folder with no facts, the server still starts and answers.
  const server = await runs(setup.nodePath, [setup.cliPath, LOOKUP_COMMAND, '/nonexistent'], HELLO)
  if (git !== null && server !== null && server.includes('"serverInfo"')) return []
  const what = git === null ? 'git' : "PRowlet's lookup tool server"
  return [
    result(
      'lookups',
      'warn',
      `\`lookups\` is on in \`[review]\`, but ${what} does not start, so reviews run without the lookup tools.`,
      git === null ? 'Install git, or put it on PATH.' : 'Reinstall PRowlet.',
    ),
  ]
}
