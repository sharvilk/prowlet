// Opens a pull request's link where `open_links_with` says. Only an address that is exactly
// `https://github.com/<owner>/<repo>/pull/<number>` is accepted; any other is refused before a program is started.
// Every start is a program and an argument vector through the browser port's detached start (no shell, a short list of
// environment variables), and the link is the only thing PRowlet puts in it: no token, code or setting.
//
//   default           /usr/bin/open <url>                                 (xdg-open on Linux, cmd /c start on Windows)
//   chrome-incognito  <Chrome binary> --incognito <url>                   Chrome as found for `prowlet open`
//   chrome-profile    <Chrome binary> --profile-directory=<name> <url>
//   command           <program> <the arguments, each {url} replaced>      a bare program name is found on PATH
//
// Chrome asked for and not installed: the link opens in the default browser and the outcome says so in one sentence.

import { chromeFlag, defaultOpener, findChrome } from '../core/browser.js'
import type { BrowserDeps } from '../core/browser.js'
import { commandArgs, isPullPageUrl } from '../core/openLinks.js'
import type { LinkOutcome, LinkPort, ProgramFinder } from '../core/ports.js'
import type { BrowserPort } from '../core/ports.js'

export const NOT_A_PULL_LINK =
  'only a pull request link on github.com can be opened; nothing was started'
export const NO_CHROME_FOR_LINK =
  'Google Chrome is not installed, so the link opened in your default browser'
export const NO_OPENER = 'this system has no way to open a link; nothing was started'
const COULD_NOT_START = 'the program that opens links could not be started'
const PROGRAM_NOT_FOUND = 'the program in open_links_with was not found'
const DEFAULT_PATH = '/usr/bin:/bin'

export function nodeLinks(
  deps: BrowserDeps & { browser: BrowserPort; programs: ProgramFinder },
): LinkPort {
  const start = async (
    file: string,
    args: string[],
    via: string,
    note?: string,
  ): Promise<LinkOutcome> =>
    (await deps.browser.launch(file, args))
      ? { ok: true, via, ...(note === undefined ? {} : { note }) }
      : { ok: false, sentence: COULD_NOT_START }

  const byDefault = async (url: string, note?: string): Promise<LinkOutcome> => {
    const opener = defaultOpener(deps.platform, deps.env, url)
    if (opener === null) return { ok: false, sentence: NO_OPENER }
    return start(opener.file, opener.args, opener.name, note)
  }

  return {
    async open(url, setting) {
      if (!isPullPageUrl(url)) return { ok: false, sentence: NOT_A_PULL_LINK }
      switch (setting.kind) {
        case 'default':
          return byDefault(url)
        case 'chrome-incognito':
        case 'chrome-profile': {
          const chrome = await findChrome(deps)
          const flag = chromeFlag(setting)
          if (chrome === null || flag === null) return byDefault(url, NO_CHROME_FOR_LINK)
          return start(chrome, [flag, url], 'Google Chrome')
        }
        case 'command': {
          const program = setting.program.startsWith('/')
            ? setting.program
            : await deps.programs.find(setting.program, deps.env['PATH'] ?? DEFAULT_PATH)
          if (program === undefined) return { ok: false, sentence: PROGRAM_NOT_FOUND }
          return start(program, commandArgs(setting, url), 'your command')
        }
      }
    },
  }
}
