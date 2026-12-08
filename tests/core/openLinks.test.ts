// `open_links_with`: each form it accepts, each it refuses with its sentence, how it sits in config.toml, and which
// addresses count as a pull request link.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { describeLinks, describeSettings, resolveConfig } from '../../src/core/config.js'
import { settingsDocument } from '../../src/core/views.js'
import {
  COMMAND_IN_OPEN_FILE,
  commandArgs,
  describeOpenLinksWith,
  isPullPageUrl,
  parseOpenLinksWith,
} from '../../src/core/openLinks.js'
import type { OpenLinksWith } from '../../src/core/openLinks.js'

const PIN = '[github]\naccount = "octo-owner"\n'
const parsed = (value: unknown): OpenLinksWith => {
  const result = parseOpenLinksWith(value)
  assert.ok(result.ok, JSON.stringify(result))
  return result.value
}
const refused = (value: unknown): string => {
  const result = parseOpenLinksWith(value)
  assert.ok(!result.ok, 'should be refused')
  return result.message
}

describe('open_links_with: the four forms', () => {
  it('default, chrome-incognito and a profile', () => {
    assert.deepEqual(parsed('default'), { kind: 'default' })
    assert.deepEqual(parsed('chrome-incognito'), { kind: 'chrome-incognito' })
    assert.deepEqual(parsed('chrome-profile:Profile 2'), {
      kind: 'chrome-profile',
      profile: 'Profile 2',
    })
  })

  it('trims the profile name after the colon', () => {
    assert.deepEqual(parsed('chrome-profile: Profile 2 '), {
      kind: 'chrome-profile',
      profile: 'Profile 2',
    })
    assert.match(refused('chrome-profile:   '), /^the Chrome profile name must be/)
  })

  it('a command is split into a program and arguments, with quotes keeping spaces', () => {
    const one = parsed('command:open -a Firefox {url}')
    assert.deepEqual(one, {
      kind: 'command',
      program: 'open',
      args: ['-a', 'Firefox', '{url}'],
    })
    const two = parsed('command:/usr/bin/open -a "Google Chrome" --args --app={url}')
    assert.ok(two.kind === 'command')
    assert.deepEqual(two.args, ['-a', 'Google Chrome', '--args', '--app={url}'])
  })

  it('puts the link into every {url} as part of one argument, whatever is in it', () => {
    const setting = parsed('command:tool --to={url} {url}')
    assert.ok(setting.kind === 'command')
    assert.deepEqual(commandArgs(setting, 'https://github.com/a/b/pull/1'), [
      '--to=https://github.com/a/b/pull/1',
      'https://github.com/a/b/pull/1',
    ])
    assert.deepEqual(commandArgs(setting, 'x; rm -rf ~ $(id)'), [
      '--to=x; rm -rf ~ $(id)',
      'x; rm -rf ~ $(id)',
    ])
  })
})

describe('open_links_with: what is refused', () => {
  it('a command without {url}', () => {
    assert.equal(
      refused('command:open -a Firefox'),
      'the command must contain {url}, which PRowlet replaces with the link',
    )
  })

  it('a profile name with a slash, a backslash, a control character, or no name', () => {
    const sentence =
      'the Chrome profile name must be 1 to 64 characters, with no slash, backslash or control character'
    for (const bad of [
      'chrome-profile:a/b',
      'chrome-profile:..\\x',
      'chrome-profile:a\nb',
      'chrome-profile:',
      'chrome-profile:..',
      `chrome-profile:${'x'.repeat(65)}`,
    ]) {
      assert.equal(refused(bad), sentence, bad)
    }
  })

  it('an empty command, an open quote, {url} as the program, a program that is not a path or a name', () => {
    assert.equal(refused('command:   '), 'the command is empty')
    assert.equal(refused('command:open "{url}'), 'the command has a quote that is never closed')
    assert.equal(
      refused('command:{url} x'),
      'the command must start with a program: an absolute path or a plain name',
    )
    assert.equal(
      refused('command:./run {url}'),
      'the command must start with a program: an absolute path or a plain name',
    )
    assert.equal(
      refused('command:a{url}b x'),
      'the command must start with a program: an absolute path or a plain name',
    )
    assert.equal(
      refused('command:open {url}\nrm x'),
      'the command must not contain a control character',
    )
  })

  it('anything else, and a value that is not text, never repeating the value', () => {
    const forms = refused('firefox')
    assert.match(forms, /^must be "default", "chrome-incognito"/)
    assert.equal(forms.includes('firefox'), false)
    assert.match(refused(true), /in quotes$/)
    assert.match(refused('Default'), /^must be "default"/)
  })
})

describe('open_links_with: in config.toml', () => {
  const resolve = (text: string) => resolveConfig(text, 'UTC')

  it('is the default browser when unset, and is read as a top-level key', () => {
    const none = resolve(PIN)
    assert.ok(none.ok)
    assert.deepEqual(none.config.openLinksWith, { kind: 'default' })
    const set = resolve(`open_links_with = "chrome-incognito"\n${PIN}`)
    assert.ok(set.ok)
    assert.deepEqual(set.config.openLinksWith, { kind: 'chrome-incognito' })
  })

  it('a bad value is one issue naming the key and its line, without the value', () => {
    const result = resolve(`\nopen_links_with = "command:open -a Secret"\n${PIN}`)
    assert.ok(!result.ok)
    assert.deepEqual(result.issues, [
      {
        key: 'open_links_with',
        line: 2,
        message: 'the command must contain {url}, which PRowlet replaces with the link',
      },
    ])
  })

  it('under a table it is an unknown setting there', () => {
    const result = resolve(`${PIN}open_links_with = "default"\n`)
    assert.ok(!result.ok)
    assert.equal(result.issues[0]?.key, 'github.open_links_with')
    assert.equal(result.issues[0]?.message, 'unknown setting')
  })

  it('refuses a command, and only a command, when the file or its folder is writable by others', () => {
    const text = 'open_links_with = "command:open {url}"\n' + PIN
    const loose = resolveConfig(text, 'UTC', { writableByOthers: true })
    assert.ok(!loose.ok)
    assert.deepEqual(loose.issues, [
      { key: 'open_links_with', line: 1, message: COMMAND_IN_OPEN_FILE },
    ])
    assert.match(COMMAND_IN_OPEN_FILE, /chmod 600.*chmod 700/)
    assert.ok(resolveConfig(text, 'UTC', { writableByOthers: false }).ok)
    assert.ok(resolveConfig(text, 'UTC').ok)
    for (const other of ['default', 'chrome-incognito', 'chrome-profile:Profile 2']) {
      const fine = resolveConfig(`open_links_with = "${other}"\n${PIN}`, 'UTC', {
        writableByOthers: true,
      })
      assert.ok(fine.ok, other)
    }
  })

  it('is shown by describeLinks only when it is not the default, and never by describeSettings', () => {
    const none = resolve(PIN)
    assert.ok(none.ok)
    assert.deepEqual(describeSettings(none.config), [])
    const set = resolve(`open_links_with = "chrome-profile:Profile 2"\n${PIN}`)
    assert.ok(set.ok)
    assert.deepEqual(describeSettings(set.config), [])
    assert.equal(describeLinks(none.config), null)
    assert.equal(describeLinks(set.config), 'open_links_with = "chrome-profile:Profile 2"')
    assert.equal(describeOpenLinksWith({ kind: 'default' }), 'open_links_with = "default"')
  })

  it('is in the window Settings document, ahead of the limits, and never with a command argument', () => {
    const text = `open_links_with = "command:/opt/bin/tool --token=s3cret {url}"\n${PIN}[limits]\nmax_diff_chars = 900000\n`
    const result = resolve(text)
    assert.ok(result.ok)
    assert.deepEqual(settingsDocument(result.config).other, [
      'open_links_with = "command:tool …"',
      'max_diff_chars = 900000',
    ])
    assert.equal(JSON.stringify(settingsDocument(result.config)).includes('s3cret'), false)
    const none = resolve(PIN)
    assert.ok(none.ok)
    assert.deepEqual(settingsDocument(none.config).other, [])
  })

  it('shows a command as its program and an ellipsis, never its arguments', () => {
    const secret = 'Authorization: Bearer s3cret'
    const result = resolve(
      `open_links_with = "command:/usr/local/bin/tool --header '${secret}' {url}"\n${PIN}`,
    )
    assert.ok(result.ok)
    assert.equal(describeLinks(result.config), 'open_links_with = "command:tool …"')
    assert.equal(JSON.stringify(describeLinks(result.config)).includes('s3cret'), false)
  })
})

describe('which addresses are pull request links', () => {
  it('accepts only https://github.com/<owner>/<repo>/pull/<number>', () => {
    assert.equal(isPullPageUrl('https://github.com/acme/api/pull/412'), true)
    assert.equal(isPullPageUrl('https://github.com/acme/my.repo_x/pull/1'), true)
  })

  it('refuses every other shape', () => {
    for (const url of [
      'http://github.com/acme/api/pull/412',
      'https://github.com.evil.example/acme/api/pull/412',
      'https://evil.example/https://github.com/acme/api/pull/412',
      'https://github.com@evil.example/acme/api/pull/412',
      'https://github.com/acme/api/pull/412\n',
      'https://github.com/acme/api/pull/412?x=1',
      'https://github.com/acme/api/pull/412#c',
      'https://github.com/acme/api/pull/412/files',
      'https://github.com/acme/api/pull/0',
      'https://github.com/acme/../pull/1',
      'https://github.com/acme/api/pull/412\n--flag',
      'https://github.com/acme/api/pull/412 --incognito',
      'file:///etc/passwd',
      '--help',
      '',
    ]) {
      assert.equal(isPullPageUrl(url), false, url)
    }
  })
})
