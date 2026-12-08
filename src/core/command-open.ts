// `prowlet open [--print]`: opens the PRowlet window on the running service, signed in without the long-lived token
// ever leaving its file.
//
//   status says the service is serving?  ──no──► one sentence, nothing opened
//        │ yes
//   read <state folder>/window-token (owner-only)
//        │
//   POST /api/proof { nonce }  ─► the answer must be HMAC(token, nonce)     else "another program holds the port"
//        │ (the token is not sent: only the real service can answer)
//   POST /api/code  Authorization: Bearer <token>  ─► a one-time code (60 s, single use)
//        │
//   http://127.0.0.1:<port>/#c=<code>  ──► printed (--print), or opened in Chrome or Edge app mode, else the default browser
//
// The page takes the code from the address bar, removes it, and trades it once for its session cookie.

import { chooseBrowser } from './browser.js'
import type { CommandContext } from './commands.js'
import { EXIT_FAILED, EXIT_OK, usage, withState } from './command-common.js'
import { WINDOW_TOKEN_NAME, windowProof } from './localApi.js'
import type { State } from './command-common.js'
import type { WatchState } from './watch-types.js'

const SYNOPSIS = 'open [--print]'
const CODE = /^[A-Za-z0-9_-]{16,128}$/
const TOKEN = /^[A-Za-z0-9_-]{20,128}$/

const PORT_HELD =
  'another program is answering on the window port, not PRowlet; nothing was sent to it. Find what holds the port, or set window.port in config.toml and restart the service'

export async function openCommand(context: CommandContext): Promise<number> {
  const { args } = context
  const print = args.length === 1 && args[0] === '--print'
  if (args.length > 0 && !print) return usage(context, SYNOPSIS)
  return withState(context, (state) => open(state, print))
}

function fail(context: CommandContext, sentence: string): number {
  context.io.err(`prowlet: ${sentence}\n`)
  return EXIT_FAILED
}

/** The port the service serves the window on, or the one sentence for why it is not serving. */
function notServing(
  status: WatchState,
  holder: { held: false } | { held: true; pid: number },
): { sentence: string } | { port: number } {
  const window = status.windowStatus
  if (!holder.held) {
    return {
      sentence:
        'PRowlet is not running, so there is no window to open; run `prowlet start`, or see `prowlet status`',
    }
  }
  if (window === null || window === undefined || window.pid !== holder.pid) {
    return {
      sentence:
        'the running PRowlet is not serving the window (it may still be starting, or it was started by an older version); see `prowlet status`',
    }
  }
  if (window.error === 'in_use') {
    return {
      sentence: `the window is unavailable: port ${window.port} is in use; set window.port in config.toml and restart the service`,
    }
  }
  if (window.error !== null) {
    return {
      sentence: `the window is unavailable: it could not start on port ${window.port}; the service log says why`,
    }
  }
  return { port: window.port }
}

async function open({ store, context }: State, print: boolean): Promise<number> {
  const { app, window, windowClient, browser, setup } = context.ports
  const served = notServing(store.getState(), await app.lock.inspect())
  if ('sentence' in served) return fail(context, served.sentence)
  const { port } = served

  const tokenPath = `${app.paths.folder}/${WINDOW_TOKEN_NAME}`
  const info = await setup.files.stat(tokenPath)
  if (info === undefined || info.kind !== 'file') {
    return fail(
      context,
      'the window token is missing from the state folder; restart the service to make a new one',
    )
  }
  if ((info.mode & 0o077) !== 0) {
    return fail(
      context,
      'the window token file can be read by other users; restart the service to replace it with a private one',
    )
  }
  const token = ((await setup.files.read(tokenPath)) ?? '').trim()
  if (!TOKEN.test(token)) {
    return fail(
      context,
      'the window token file is not a token; restart the service to make a new one',
    )
  }

  const nonce = window.randomId()
  const proof = await windowClient.post({
    port,
    path: '/api/proof',
    body: JSON.stringify({ nonce }),
  })
  if (!proof.ok) {
    return fail(
      context,
      `nothing answered on port ${port}; the window is not reachable (see \`prowlet status\`)`,
    )
  }
  let given: unknown
  try {
    given = (JSON.parse(proof.body) as { proof?: unknown } | null)?.proof
  } catch {
    given = undefined
  }
  if (
    proof.status !== 200 ||
    typeof given !== 'string' ||
    !window.safeEqual(given, windowProof(window.hmac, token, nonce))
  ) {
    return fail(context, PORT_HELD)
  }

  const minted = await windowClient.post({
    port,
    path: '/api/code',
    headers: { Authorization: `Bearer ${token}` },
    body: '{}',
  })
  if (!minted.ok) return fail(context, `the service on port ${port} stopped answering`)
  if (minted.status === 429) {
    return fail(
      context,
      'four one-time codes are already waiting; use one, or try again in a minute',
    )
  }
  let code: unknown
  try {
    code = (JSON.parse(minted.body) as { code?: unknown } | null)?.code
  } catch {
    code = undefined
  }
  if (minted.status !== 200 || typeof code !== 'string' || !CODE.test(code)) {
    return fail(
      context,
      'the service did not give a code; the token file may be from an older start, so restart the service',
    )
  }
  const url = `http://127.0.0.1:${port}/#c=${code}`

  if (print) {
    context.io.out(`${url}\n`)
    context.io.err('prowlet: this address works once and expires in 60 seconds\n')
    return EXIT_OK
  }
  const choice = await chooseBrowser(
    { platform: setup.platform, home: setup.home, env: setup.env, browser },
    url,
  )
  if (choice === null || !(await browser.launch(choice.file, choice.args))) {
    return fail(
      context,
      'no browser could be started; run `prowlet open --print` and paste the address into one',
    )
  }
  context.io.out(`Opened PRowlet in ${choice.name}.\n`)
  return EXIT_OK
}
