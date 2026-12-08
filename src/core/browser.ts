// Which program opens the window. Chrome or Microsoft Edge in app mode (`--app=<url>`: a window with no tabs or
// address bar) when one is installed in a usual place and can be run; otherwise the system's way of opening an address in the default
// browser. Only fixed, absolute paths are tried, so nothing from the environment or the request picks a program.
//
//   darwin  /Applications and ~/Applications: Google Chrome.app, Microsoft Edge.app   default: /usr/bin/open <url>
//   linux   /usr/bin and /opt: google-chrome(-stable), microsoft-edge(-stable)        default: /usr/bin/xdg-open <url>
//   win32   Program Files, Program Files (x86), %LOCALAPPDATA%: chrome.exe, msedge.exe default: cmd.exe /c start "" <url>

import type { BrowserPort } from './ports.js'

export type BrowserChoice = {
  /** What to tell the owner it opened in. */
  name: 'Google Chrome' | 'Microsoft Edge' | 'your default browser'
  file: string
  args: string[]
}

type Candidate = { name: 'Google Chrome' | 'Microsoft Edge'; paths: string[] }

function candidates(
  platform: string,
  home: string,
  env: Readonly<Record<string, string | undefined>>,
): Candidate[] {
  switch (platform) {
    case 'darwin':
      return [
        {
          name: 'Google Chrome',
          paths: [
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            `${home}/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`,
          ],
        },
        {
          name: 'Microsoft Edge',
          paths: [
            '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
            `${home}/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge`,
          ],
        },
      ]
    case 'linux':
      return [
        {
          name: 'Google Chrome',
          paths: [
            '/usr/bin/google-chrome',
            '/usr/bin/google-chrome-stable',
            '/opt/google/chrome/chrome',
          ],
        },
        {
          name: 'Microsoft Edge',
          paths: [
            '/usr/bin/microsoft-edge',
            '/usr/bin/microsoft-edge-stable',
            '/opt/microsoft/msedge/msedge',
          ],
        },
      ]
    case 'win32': {
      const files = env['ProgramFiles'] ?? 'C:\\Program Files'
      const files86 = env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'
      const local = env['LOCALAPPDATA'] ?? `${home}\\AppData\\Local`
      return [
        {
          name: 'Google Chrome',
          paths: [
            `${files}\\Google\\Chrome\\Application\\chrome.exe`,
            `${files86}\\Google\\Chrome\\Application\\chrome.exe`,
            `${local}\\Google\\Chrome\\Application\\chrome.exe`,
          ],
        },
        {
          name: 'Microsoft Edge',
          paths: [
            `${files86}\\Microsoft\\Edge\\Application\\msedge.exe`,
            `${files}\\Microsoft\\Edge\\Application\\msedge.exe`,
          ],
        },
      ]
    }
    default:
      return []
  }
}

function defaultOpener(
  platform: string,
  env: Readonly<Record<string, string | undefined>>,
  url: string,
): BrowserChoice | null {
  switch (platform) {
    case 'darwin':
      return { name: 'your default browser', file: '/usr/bin/open', args: [url] }
    case 'linux':
      return { name: 'your default browser', file: '/usr/bin/xdg-open', args: [url] }
    case 'win32':
      return {
        name: 'your default browser',
        file: `${env['SystemRoot'] ?? 'C:\\Windows'}\\System32\\cmd.exe`,
        args: ['/c', 'start', '', url],
      }
    default:
      return null
  }
}

/** The program that opens `url` (the launcher file's file:// address): an installed Chrome, else an installed Edge, else the default opener; null where there is none to try. */
export async function chooseBrowser(
  deps: {
    platform: string
    home: string
    env: Readonly<Record<string, string | undefined>>
    browser: Pick<BrowserPort, 'executable'>
  },
  url: string,
): Promise<BrowserChoice | null> {
  for (const candidate of candidates(deps.platform, deps.home, deps.env)) {
    for (const path of candidate.paths) {
      if (await deps.browser.executable(path)) {
        return { name: candidate.name, file: path, args: [`--app=${url}`] }
      }
    }
  }
  return defaultOpener(deps.platform, deps.env, url)
}
