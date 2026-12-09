// `prowlet open [--print]`: opens the PRowlet window on the running service, signed in without the long-lived token
// ever leaving its file, and without the one-time code on any command line.
//
//   status says the service is serving?  ──no──► one sentence, nothing opened
//        │ yes
//   the state folder and <state folder>/window-token are yours and closed to other users?   else one sentence
//        │
//   POST /api/proof { nonce }  ─► the answer must be HMAC(token, nonce)     else "another program holds the port"
//        │ (the token is not sent: only the real service can answer)
//   POST /api/code  Authorization: Bearer <token>  ─► a one-time code (60 s, single use)
//        │
//        ├─ --print   http://127.0.0.1:<port>/#c=<code> is printed (the page posts the code itself)
//        └─ else      <state folder>/window-open-<id>.html (0600; the id is derived from the code) holds a form that
//                     posts the code to /open; the browser (Chrome or Edge app mode, else the default browser) is
//                     started at that file, so its command line holds only the file's path. The service removes the
//                     file when it spends the code and the command returns when the file is gone, or after 10 seconds
//                     at most, when the command removes it. Any that is left is removed by the next `open` and by the
//                     service's start (core/launcher.ts).
//
// With `open_links_with` set to Chrome incognito or a Chrome profile, the window is started in that context
// (`--incognito` or `--profile-directory=<name>` beside `--app`), so a link in the page opens where GitHub is signed in;
// without Chrome one sentence says so and the usual browser is used. The code is still only in the launcher file.
//
// A state folder that is a link is followed: the owner and mode checks, the token and the launcher all use the
// folder the link leads to, so a link into a folder that is not yours or is open to others is refused like one.

import { chooseBrowser } from './browser.js'
import {
  LAUNCHER_KEEP_MS,
  LAUNCHER_MODE,
  LAUNCHER_POLL_MS,
  LAUNCHER_STALE_MS,
  fileUrl,
  launcherHtml,
  launcherName,
  sweepLaunchers,
} from './launcher.js'
import type { CommandContext } from './commands.js'
import { EXIT_FAILED, EXIT_OK, usage, withState } from './command-common.js'
import { WINDOW_RESTART, WINDOW_TOKEN_NAME, windowProof } from './localApi.js'
import type { State } from './command-common.js'
import type { WatchState } from './watch-types.js'

const SYNOPSIS = 'open [--print]'
const CODE = /^[A-Za-z0-9_-]{16,128}$/
const TOKEN = /^[A-Za-z0-9_-]{20,128}$/

const UNREADABLE_FOLDER =
  'the state folder can be read by other users; run `chmod 700` on it, then try again'

const PORT_HELD =
  'another program is answering on the window port, not PRowlet; nothing was sent to it. Find what holds the port, or set window.port in config.toml and run `prowlet restart`'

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

/** What `prowlet open` says while config.toml has the window switched off. */
const WINDOW_OFF =
  'the window is switched off; set `[window] enabled = true` in config.toml and the service picks it up when it restarts (`prowlet restart`)'

/** What `prowlet open` says when config.toml has the window off but the running service, started with it on, still serves it. */
const WINDOW_OFF_PENDING = `the window is switched off in config.toml, but the running service still serves it until it restarts; ${WINDOW_RESTART}, or set \`[window] enabled = true\` to keep it`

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
  if (window.error === 'off') {
    return { sentence: `the window was switched off when the service started; ${WINDOW_RESTART}` }
  }
  if (window.error === 'in_use') {
    return {
      sentence: `the window is unavailable: port ${window.port} is in use; set window.port in config.toml and run \`prowlet restart\``,
    }
  }
  if (window.error === 'no_page') {
    return {
      sentence:
        'the window is unavailable: its page files are missing from this install; reinstall PRowlet and run `prowlet restart`',
    }
  }
  if (window.error !== null) {
    return {
      sentence: `the window is unavailable: it could not start on port ${window.port}; the service log says why`,
    }
  }
  return { port: window.port }
}

async function open({ config, store, context }: State, print: boolean): Promise<number> {
  const { app, window, windowClient, browser, setup } = context.ports
  if (!config.window.enabled) {
    const holder = await app.lock.inspect()
    const running = store.getState().windowStatus
    const serving = holder.held && running?.pid === holder.pid && running.error === null
    return fail(context, serving ? WINDOW_OFF_PENDING : WINDOW_OFF)
  }
  const served = notServing(store.getState(), await app.lock.inspect())
  if ('sentence' in served) return fail(context, served.sentence)
  const { port } = served

  // Another user's account must not be able to read the token file or the launcher file, so the folder and the token
  // are checked before anything is read or written there (owner checks only where the system has user ids).
  const folderPath = (await setup.files.realpath(app.paths.folder)) ?? app.paths.folder
  const folder = await setup.files.stat(folderPath)
  if (folder === undefined || folder.kind !== 'dir') {
    return fail(context, 'the state folder is missing; run `prowlet init` or `prowlet start`')
  }
  const mine = (uid: number): boolean => setup.uid < 0 || uid === setup.uid
  if (!mine(folder.uid)) return fail(context, 'the state folder belongs to another user')
  if ((folder.mode & 0o077) !== 0) return fail(context, UNREADABLE_FOLDER)

  const tokenPath = `${folderPath}/${WINDOW_TOKEN_NAME}`
  const info = await setup.files.stat(tokenPath)
  if (info === undefined || info.kind !== 'file') {
    return fail(
      context,
      'the window token is missing from the state folder; run `prowlet restart` to make a new one',
    )
  }
  if (!mine(info.uid)) return fail(context, 'the window token file belongs to another user')
  if ((info.mode & 0o077) !== 0) {
    return fail(
      context,
      'the window token file can be read by other users; run `prowlet restart` to replace it with a private one',
    )
  }
  const token = ((await setup.files.read(tokenPath)) ?? '').trim()
  if (!TOKEN.test(token)) {
    return fail(
      context,
      'the window token file is not a token; run `prowlet restart` to make a new one',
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
      'the service did not give a code; the token file may be from an older start, so run `prowlet restart`',
    )
  }

  if (print) {
    context.io.out(`http://127.0.0.1:${port}/#c=${code}\n`)
    context.io.err(
      'prowlet: this address works once and expires in 60 seconds; paste it into your own browser at once, because anyone who sees it first can use it\n',
    )
    return EXIT_OK
  }

  await sweepLaunchers(folderPath, setup.files, LAUNCHER_STALE_MS, context.ports.clock.now())
  const launcher = `${folderPath}/${launcherName(window.hmac, token, code)}`
  try {
    await setup.files.writeAtomic(launcher, launcherHtml(port, code), LAUNCHER_MODE)
  } catch {
    return fail(
      context,
      'the launcher file could not be written to the state folder; run `prowlet open --print` and paste the address into a browser',
    )
  }
  try {
    const choice = await chooseBrowser(
      { platform: setup.platform, home: setup.home, env: setup.env, browser },
      fileUrl(launcher),
      config.openLinksWith,
    )
    if (choice === null || !(await browser.launch(choice.file, choice.args))) {
      return fail(
        context,
        'no browser could be started; run `prowlet open --print` and paste the address into one',
      )
    }
    if (choice.note !== undefined) context.io.err(`prowlet: ${choice.note}\n`)
    context.io.out(`Opened PRowlet in ${choice.name}.\n`)
    // The file holds a live code: the service removes it when the browser's form spends the code. Wait for that, but
    // no longer than LAUNCHER_KEEP_MS; the `finally` then removes whatever is left.
    const looks = Math.ceil(LAUNCHER_KEEP_MS / LAUNCHER_POLL_MS)
    for (let look = 0; look < looks && (await setup.files.exists(launcher)); look++) {
      await context.ports.sleeper.sleep(LAUNCHER_POLL_MS, new AbortController().signal)
    }
    return EXIT_OK
  } finally {
    await setup.files.remove(launcher).catch(() => undefined)
  }
}
