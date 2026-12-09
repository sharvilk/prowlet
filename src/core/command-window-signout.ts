// `prowlet window sign-out`: ends every open PRowlet window's sign-in at once.
//
//   <state folder>/window-token  ──replaced by a new random token (temporary file in the same folder, then renamed;
//                                  mode 0600)──►  every session cookie, which is signed with the old token, is refused
//
// The running service looks in the token file again at most once a second, so a window that refreshes within about a
// second still gets in on its old cookie and every one after that gets the "needs a new link" page. `prowlet open`
// then works with the new token. Nothing is sent to the service, and the command works the same when the service is
// stopped: the next start keeps the new token.

import type { CommandContext } from './commands.js'
import { EXIT_FAILED, EXIT_OK, usage } from './command-common.js'
import { WINDOW_TOKEN_NAME } from './localApi.js'

const SYNOPSIS = 'window sign-out'
const TOKEN_MODE = 0o600

export const SIGNED_OUT_SENTENCE =
  'Signed every PRowlet window out; run prowlet open to open one again.'

export async function windowCommand(context: CommandContext): Promise<number> {
  const { args, io } = context
  if (args.length !== 1 || args[0] !== 'sign-out') return usage(context, SYNOPSIS)
  const { app, window, setup } = context.ports
  const folder = (await setup.files.realpath(app.paths.folder)) ?? app.paths.folder
  const path = `${folder}/${WINDOW_TOKEN_NAME}`
  try {
    const info = await setup.files.stat(path)
    if (info === undefined) {
      io.out('No PRowlet window is signed in: there is no window token yet.\n')
      return EXIT_OK
    }
    await setup.files.writeAtomic(path, window.randomId(), TOKEN_MODE)
  } catch {
    io.err('prowlet: the window token could not be replaced; no window was signed out\n')
    return EXIT_FAILED
  }
  io.out(`${SIGNED_OUT_SENTENCE}\n`)
  return EXIT_OK
}
