// Which program opens the window on each system: an installed Chrome, else an installed Edge, else the default
// opener, from fixed absolute paths only. A fake says which files can be run; nothing is started.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { chooseBrowser } from '../../src/core/browser.js'

const URL_ = 'file:///Users/me/.prowlet/window-open-0123456789abcdef.html'
const choose = (
  platform: string,
  installed: string[],
  env: Record<string, string | undefined> = {},
  home = '/Users/me',
) =>
  chooseBrowser(
    { platform, home, env, browser: { executable: (p) => Promise.resolve(installed.includes(p)) } },
    URL_,
  )

const MAC_CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const MAC_EDGE = '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'

describe('the browser for the window', () => {
  it('macOS: Chrome in app mode, else Edge in app mode, else open', async () => {
    assert.deepEqual(await choose('darwin', [MAC_CHROME, MAC_EDGE]), {
      name: 'Google Chrome',
      file: MAC_CHROME,
      args: [`--app=${URL_}`],
    })
    assert.deepEqual(await choose('darwin', [MAC_EDGE]), {
      name: 'Microsoft Edge',
      file: MAC_EDGE,
      args: [`--app=${URL_}`],
    })
    const home = '/Users/me/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    assert.equal((await choose('darwin', [home]))?.file, home)
    assert.deepEqual(await choose('darwin', []), {
      name: 'your default browser',
      file: '/usr/bin/open',
      args: [URL_],
    })
  })

  it('Linux: google-chrome, else microsoft-edge, else xdg-open', async () => {
    assert.equal(
      (await choose('linux', ['/usr/bin/google-chrome-stable']))?.file,
      '/usr/bin/google-chrome-stable',
    )
    assert.equal((await choose('linux', ['/opt/google/chrome/chrome']))?.name, 'Google Chrome')
    assert.equal(
      (await choose('linux', ['/usr/bin/microsoft-edge', '/usr/bin/google-chrome']))?.name,
      'Google Chrome',
    )
    assert.deepEqual(await choose('linux', ['/opt/microsoft/msedge/msedge']), {
      name: 'Microsoft Edge',
      file: '/opt/microsoft/msedge/msedge',
      args: [`--app=${URL_}`],
    })
    assert.deepEqual(await choose('linux', []), {
      name: 'your default browser',
      file: '/usr/bin/xdg-open',
      args: [URL_],
    })
  })

  it('Windows: chrome.exe from Program Files, Program Files (x86) or the user folder, else msedge.exe, else start', async () => {
    const env = {
      ProgramFiles: 'C:\\PF',
      'ProgramFiles(x86)': 'C:\\PF86',
      LOCALAPPDATA: 'C:\\Users\\me\\AL',
      SystemRoot: 'C:\\WIN',
    }
    for (const path of [
      'C:\\PF\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\PF86\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Users\\me\\AL\\Google\\Chrome\\Application\\chrome.exe',
    ]) {
      assert.deepEqual(await choose('win32', [path], env), {
        name: 'Google Chrome',
        file: path,
        args: [`--app=${URL_}`],
      })
    }
    const edge = 'C:\\PF86\\Microsoft\\Edge\\Application\\msedge.exe'
    assert.equal((await choose('win32', [edge], env))?.name, 'Microsoft Edge')
    assert.deepEqual(await choose('win32', [], env), {
      name: 'your default browser',
      file: 'C:\\WIN\\System32\\cmd.exe',
      args: ['/c', 'start', '', URL_],
    })
  })

  it('Windows without the install variables falls back to the usual folders', async () => {
    const path = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
    assert.equal((await choose('win32', [path], {}, 'C:\\Users\\me'))?.file, path)
    assert.equal(
      (await choose('win32', [], {}, 'C:\\Users\\me'))?.file,
      'C:\\Windows\\System32\\cmd.exe',
    )
  })

  it('another system has nothing to try', async () => {
    assert.equal(await choose('freebsd', [MAC_CHROME]), null)
  })

  it('never takes a program from the environment or a search path', async () => {
    const asked: string[] = []
    await chooseBrowser(
      {
        platform: 'linux',
        home: '/home/me',
        env: { PATH: '/tmp/evil', BROWSER: '/tmp/evil/browser' },
        browser: {
          executable: (p) => {
            asked.push(p)
            return Promise.resolve(false)
          },
        },
      },
      URL_,
    )
    assert.ok(asked.length > 0)
    assert.ok(asked.every((p) => p.startsWith('/usr/') || p.startsWith('/opt/')))
  })
})
