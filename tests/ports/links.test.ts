// The link port: the exact program and argument vector for each setting, with fakes only. Nothing is started.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { parseOpenLinksWith } from '../../src/core/openLinks.js'
import type { OpenLinksWith } from '../../src/core/openLinks.js'
import { NOT_A_PULL_LINK, NO_CHROME_FOR_LINK, nodeLinks } from '../../src/ports/links.js'
import { fakeBrowser } from '../fakes.js'

const URL_ = 'https://github.com/acme/api/pull/412'
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const setting = (text: string): OpenLinksWith => {
  const result = parseOpenLinksWith(text)
  assert.ok(result.ok)
  return result.value
}

function rig(
  over: { installed?: string[]; platform?: string; found?: Record<string, string> } = {},
) {
  const browser = fakeBrowser(over.installed ?? [])
  const looked: string[] = []
  const links = nodeLinks({
    platform: over.platform ?? 'darwin',
    home: '/Users/me',
    env: { PATH: '/usr/bin:/opt/bin' },
    browser,
    programs: {
      find: (name, pathValue) => {
        looked.push(`${name} in ${pathValue}`)
        return Promise.resolve(over.found?.[name])
      },
    },
  })
  return { links, browser, looked }
}

describe('the link port: the argument vector of each choice', () => {
  it('default: /usr/bin/open <url>', async () => {
    const r = rig()
    const out = await r.links.open(URL_, { kind: 'default' })
    assert.deepEqual(out, { ok: true, via: 'your default browser' })
    assert.deepEqual(r.browser.launched, [{ file: '/usr/bin/open', args: [URL_] }])
  })

  it('chrome-incognito: the Chrome binary with --incognito', async () => {
    const r = rig({ installed: [CHROME] })
    const out = await r.links.open(URL_, { kind: 'chrome-incognito' })
    assert.deepEqual(out, { ok: true, via: 'Google Chrome' })
    assert.deepEqual(r.browser.launched, [{ file: CHROME, args: ['--incognito', URL_] }])
  })

  it('chrome-profile: --profile-directory=<name>, as one argument', async () => {
    const r = rig({ installed: [CHROME] })
    await r.links.open(URL_, setting('chrome-profile:Profile 2'))
    assert.deepEqual(r.browser.launched, [
      { file: CHROME, args: ['--profile-directory=Profile 2', URL_] },
    ])
  })

  it('command: the program by absolute path, the link inside its argument', async () => {
    const r = rig()
    const out = await r.links.open(URL_, setting('command:/usr/bin/open -a Firefox --url={url}'))
    assert.deepEqual(out, { ok: true, via: 'your command' })
    assert.deepEqual(r.browser.launched, [
      { file: '/usr/bin/open', args: ['-a', 'Firefox', `--url=${URL_}`] },
    ])
  })

  it('command: a plain program name is found on PATH, and not found means nothing is started', async () => {
    const found = rig({ found: { open: '/usr/bin/open' } })
    await found.links.open(URL_, setting('command:open {url}'))
    assert.deepEqual(found.looked, ['open in /usr/bin:/opt/bin'])
    assert.deepEqual(found.browser.launched, [{ file: '/usr/bin/open', args: [URL_] }])
    const missing = rig()
    const out = await missing.links.open(URL_, setting('command:nothere {url}'))
    assert.deepEqual(out, { ok: false, sentence: 'the program in open_links_with was not found' })
    assert.deepEqual(missing.browser.launched, [])
  })

  it('never starts a shell: the program is the first thing launched and no argument is a command line', async () => {
    const r = rig()
    await r.links.open(URL_, setting('command:/usr/bin/open {url} ; rm -rf ~'))
    const [launched] = r.browser.launched
    assert.equal(launched?.file, '/usr/bin/open')
    assert.deepEqual(launched?.args, [URL_, ';', 'rm', '-rf', '~'])
  })
})

describe('the link port: what it refuses and how it falls back', () => {
  it('refuses a hostile address before anything is looked up or started, for every setting', async () => {
    const hostile = [
      'https://evil.example/acme/api/pull/1',
      'https://github.com/acme/api/pull/1 --incognito',
      '--new-window',
      'file:///etc/passwd',
    ]
    for (const text of ['default', 'chrome-incognito', 'chrome-profile:P', 'command:open {url}']) {
      const r = rig({ installed: [CHROME], found: { open: '/usr/bin/open' } })
      for (const url of hostile) {
        assert.deepEqual(await r.links.open(url, setting(text)), {
          ok: false,
          sentence: NOT_A_PULL_LINK,
        })
      }
      assert.deepEqual(r.browser.launched, [])
      assert.deepEqual(r.looked, [])
    }
  })

  it('Chrome not installed: the default browser, with one sentence saying so', async () => {
    const r = rig()
    const out = await r.links.open(URL_, { kind: 'chrome-incognito' })
    assert.deepEqual(out, { ok: true, via: 'your default browser', note: NO_CHROME_FOR_LINK })
    assert.deepEqual(r.browser.launched, [{ file: '/usr/bin/open', args: [URL_] }])
  })

  it('a program that cannot be started is a sentence, not a throw', async () => {
    const r = rig()
    r.browser.launchWorks = false
    const out = await r.links.open(URL_, { kind: 'default' })
    assert.deepEqual(out, {
      ok: false,
      sentence: 'the program that opens links could not be started',
    })
  })

  it('a system with no opener says so', async () => {
    const r = rig({ platform: 'plan9' })
    const out = await r.links.open(URL_, { kind: 'default' })
    assert.equal(out.ok, false)
    assert.deepEqual(r.browser.launched, [])
  })
})
