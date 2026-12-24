// Runs the menu bar applet's own handlers with `osascript`: its `run` is renamed, so nothing is put in the menu bar
// and no command is started; a test's script supplies `run` and, where it must, stands in for other handlers.

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { appletSource } from '../src/core/menubar-applet.js'
import { nodeProcesses } from '../src/ports/process.js'

export const RIG_INPUT = {
  nodePath: '/opt/node/bin/node',
  cliPath: '/opt/prowlet/bin/prowlet.mjs',
  stateFolder: '/home/test/.prowlet',
}

/** The applet's source without its `run`; each name in `replaced` is renamed so that `script` can define its own. */
export function appletHandlers(
  replaced: readonly string[] = [],
  input: Parameters<typeof appletSource>[0] = RIG_INPUT,
): string {
  let source = appletSource(input)
    .replace('on run\n', 'on startApplet()\n')
    .replace('end run\n', 'end startApplet\n')
  for (const name of replaced) {
    source = source
      .replace(`on ${name}()\n`, `on real_${name}()\n`)
      .replace(`end ${name}\n`, `end real_${name}\n`)
  }
  return source
}

/** Runs `script` with `args` in a temporary folder and returns what it printed. */
export async function osascript(script: string, args: readonly string[] = []): Promise<string> {
  const folder = mkdtempSync(join(tmpdir(), 'prowlet-applet-rig-'))
  try {
    writeFileSync(join(folder, 'harness.applescript'), script)
    const ran = await nodeProcesses.run(
      '/usr/bin/osascript',
      [join(folder, 'harness.applescript'), ...args],
      { cwd: folder, env: { PATH: '/usr/bin:/bin' }, timeoutMs: 60_000 },
    )
    assert.equal(ran.exit.code, 0, ran.stderr)
    return ran.stdout.trimEnd()
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

/** What the applet reads of the state folder to know whether PRowlet wrote something. */
export const stateMark = (folder: string): Promise<string> =>
  osascript(
    `${appletHandlers()}
on run argv
\treturn my stateMark(item 1 of argv)
end run
`,
    [folder],
  )
