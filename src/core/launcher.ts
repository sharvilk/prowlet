// The launcher file `prowlet open` hands the browser instead of an address that holds the one-time code.
//
//   prowlet open ─► <state folder>/window-open-<random>.html   (mode 0600, the folder 0700: only you can read it)
//        │              a form holding the code, posted to http://127.0.0.1:<port>/open the moment the file loads
//        ▼
//   browser at file:///…/window-open-<random>.html   ← the command line carries only this path, never the code
//        │ POST /open  code=…  (a top-level form navigation, Origin `null`)
//        ▼
//   the service spends the code, sets the session cookie and answers 303 to /
//
// On macOS any user can read another user's command-line arguments, so a code in an address on the browser's command
// line could be read, and redeemed first, by another account on the same Mac. The path of a file only that owner can
// read gives them nothing. The file holds no request to anywhere else and its one script only submits the form.
//
// The file's name is tied to its code: window-open-<first 32 hex of HMAC(token, label + code)>.html. The name tells
// nothing about the code, but the service, which holds the token, can name the file of a code the moment it spends
// that code and remove it, and `prowlet open` waits only until the file is gone. LAUNCHER_KEEP_MS is the most it
// waits (a browser that takes longer shows "file not found" and the command should be run again). The next
// `prowlet open` and the service's start remove any file that is left (a Ctrl-C, a crash), so a file holding a code
// never outlives the code's own 60 seconds for long.
//
// Every launch has its own name, so two opens at once never touch each other's file. The trade-off: Chrome probably
// keys an app window's remembered size and position by its start address, so a new name each time may mean the size
// is not remembered. A fixed name would let a second open replace the first one's file while its browser has not read
// it yet, and the spend of one code would then remove a file holding another's live code.

import type { FilePort } from './ports.js'

/** Launcher files are named `window-open-<random letters, digits, - and _>.html`. */
export const LAUNCHER_PREFIX = 'window-open-'
const LAUNCHER_NAME = /^window-open-[A-Za-z0-9_-]{8,64}\.html$/

/** The most `prowlet open` waits for the service to spend the code (which removes the file) before it removes the file itself. */
export const LAUNCHER_KEEP_MS = 10_000
/** How often `prowlet open` looks for the file while it waits. */
export const LAUNCHER_POLL_MS = 200
const LAUNCHER_LABEL = 'prowlet-window-launcher:'
/** A launcher file this old is spent whatever its code was: the code lives 60 seconds. */
export const LAUNCHER_STALE_MS = 60_000
export const LAUNCHER_MODE = 0o600

/** The file name for a code: the same on the command's side and the service's, and it does not reveal the code. */
export function launcherName(
  hmac: (key: string, text: string) => string,
  token: string,
  code: string,
): string {
  return `${LAUNCHER_PREFIX}${hmac(token, LAUNCHER_LABEL + code).slice(0, 32)}.html`
}

export const isLauncherName = (name: string): boolean => LAUNCHER_NAME.test(name)

/** The launcher page for a code and the port the service listens on; both are checked, because both go into markup. */
export function launcherHtml(port: number, code: string): string {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('the port is not a port')
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(code)) throw new Error('the code is not a code')
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="referrer" content="no-referrer">
<meta name="color-scheme" content="dark">
<title>PRowlet</title>
</head>
<body style="background:#010401;color:#6dff6d;font:16px monospace">
<form id="f" method="post" action="http://127.0.0.1:${port}/open">
<input type="hidden" name="code" value="${code}">
<noscript><p>Opening PRowlet needs one click.</p><button type="submit">Open PRowlet</button></noscript>
</form>
<script>document.getElementById('f').submit()</script>
</body>
</html>
`
}

/** The file:// address of an absolute path, each part percent-encoded. */
export function fileUrl(path: string): string {
  const parts = path
    .replaceAll('\\', '/')
    .split('/')
    .map((part) => (/^[A-Za-z]:$/.test(part) ? part : encodeURIComponent(part)))
  const joined = parts.join('/')
  return joined.startsWith('/') ? `file://${joined}` : `file:///${joined}`
}

/**
 * Removes the launcher files in `folder` that are at least `olderThanMs` old (0 removes them all); returns how many.
 * Only names of exactly the launcher shape are touched.
 */
export async function sweepLaunchers(
  folder: string,
  files: Pick<FilePort, 'list' | 'remove'>,
  olderThanMs: number,
  now: number,
): Promise<number> {
  let removed = 0
  for (const entry of await files.list(folder)) {
    if (!isLauncherName(entry.name) || now - entry.mtimeMs < olderThanMs) continue
    await files.remove(`${folder}/${entry.name}`)
    removed++
  }
  return removed
}
