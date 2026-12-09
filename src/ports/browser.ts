// Starts a browser for `prowlet open`. The program and its arguments are chosen by core/browser.ts; this file only
// checks that a file can be run and starts a program, through the process port's detached start (an argument vector, no
// shell). The browser gets a short list of the variables a window needs and nothing else, so no setting or token of
// PRowlet's own reaches it.

import { access, constants } from 'node:fs/promises'

import type { BrowserPort } from '../core/ports.js'
import { launchDetached } from './process.js'

/** The variables passed on: where the display and the user's folders are, and what Windows needs to start a program. */
export const BROWSER_ENV_NAMES = [
  'HOME',
  'USER',
  'LOGNAME',
  'PATH',
  'LANG',
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'XAUTHORITY',
  'XDG_RUNTIME_DIR',
  'XDG_CURRENT_DESKTOP',
  'XDG_DATA_DIRS',
  'XDG_CONFIG_HOME',
  'DBUS_SESSION_BUS_ADDRESS',
  'SystemRoot',
  'windir',
  'ComSpec',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'ProgramFiles',
  'ProgramFiles(x86)',
  'TEMP',
  'TMP',
] as const

/** The minimal environment of a browser start. */
export function browserEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const name of BROWSER_ENV_NAMES) {
    const value = env[name]
    if (value !== undefined && value !== '') out[name] = value
  }
  return out
}

export function nodeBrowser(deps: {
  env: Readonly<Record<string, string | undefined>>
}): BrowserPort {
  const env = browserEnv(deps.env)
  return {
    executable: (path) =>
      access(path, constants.X_OK).then(
        () => true,
        () => false,
      ),
    launch: (file, args) => launchDetached(file, args, env),
  }
}
