import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { resolveConfig } from '../../src/core/config.js'
import {
  applyEdits,
  describeChanges,
  newConfigText,
  parseRepoList,
} from '../../src/core/init-config.js'

const read = (text: string) => {
  const result = resolveConfig(text, 'UTC')
  assert.ok(result.ok)
  return result.config
}

describe('the repository list', () => {
  it('lower-cases, trims and drops repeats', () => {
    assert.deepEqual(parseRepoList(' Octo/App, octo/app ,octo/*'), ['octo/app', 'octo/*'])
  })
  it('refuses anything malformed or empty', () => {
    for (const bad of [
      '',
      ' , ',
      'octo',
      'octo/',
      '/app',
      'a/b/c',
      'octo/app;rm',
      'octo/*x',
      'octo/.',
      'octo/..',
    ]) {
      assert.equal(parseRepoList(bad), null, bad)
    }
  })
})

describe('a new config', () => {
  it('reads back with the strict reader, with the repositories and the webhook', () => {
    const config = read(
      newConfigText({ repos: ['octo/app', 'octo/*'], webhook: 'https://h.example/x', macos: true }),
    )
    assert.deepEqual(
      config.watch.repos.map((r) => r.pattern),
      ['octo/app', 'octo/*'],
    )
    assert.equal(config.notify.webhook, 'https://h.example/x')
    assert.equal(config.notify.macos, true)
    assert.equal(config.schedule.waitForInteractive, false)
    assert.equal(config.watch.allow, 'list')
  })
})

describe('a pinned account in a new config', () => {
  it('writes [github] account, and no table when there is no account to pin', () => {
    const input = { repos: ['octo/app'], webhook: '', macos: false }
    const pinned = newConfigText({ ...input, account: 'octo-owner' })
    assert.ok(pinned.includes('[github]\naccount = "octo-owner"\n'))
    assert.equal(read(pinned).github.account, 'octo-owner')
    assert.equal(newConfigText(input).includes('[github]'), false)
    assert.equal(newConfigText({ ...input, account: null }).includes('[github]'), false)
  })
})

describe('edits to the pinned account', () => {
  const unpinned = '[watch]\nallow = "list"\n'

  it('describes pinning an account that was not pinned, and a change of account, in words', () => {
    assert.deepEqual(describeChanges(read(unpinned), { account: 'octo-owner' }), [
      'GitHub account: not pinned -> pinned to @octo-owner',
    ])
    const pinned = '[github]\naccount = "octo-owner"\n'
    assert.deepEqual(describeChanges(read(pinned), { account: 'other-one' }), [
      'GitHub account: @octo-owner -> pinned to @other-one',
    ])
  })

  it('sees the same account in another letter case, and no wanted account, as no change', () => {
    const pinned = read('[github]\naccount = "octo-owner"\n')
    assert.deepEqual(describeChanges(pinned, { account: 'Octo-Owner' }), [])
    assert.deepEqual(describeChanges(pinned, {}), [])
  })

  it('adds the table, or replaces the key, leaving the rest of the file as it was', () => {
    const added = applyEdits(`# mine\n${unpinned}`, { account: 'octo-owner' }, 'UTC') ?? ''
    assert.ok(added.startsWith('# mine\n[watch]\nallow = "list"\n'))
    assert.equal(read(added).github.account, 'octo-owner')
    const replaced =
      applyEdits('[github]\naccount = "old-one" # mine\n', { account: 'octo-owner' }, 'UTC') ?? ''
    assert.equal(replaced, '[github]\naccount = "octo-owner" # mine\n')
  })
})

describe('edits', () => {
  const base = '[watch]\nallow = "all"\n\n[notify]\nwebhook = "https://old.example/x" # mine\n'

  it('describes an allow-list that was "all" and never a webhook address', () => {
    const lines = describeChanges(read(base), {
      repos: ['octo/app'],
      webhook: 'https://new.example/secret',
    })
    assert.deepEqual(lines, ['allow-list: every repository -> octo/app', 'webhook: set -> changed'])
  })

  it('sets allow = "list", adds the tables and replaces the webhook line', () => {
    const text = applyEdits(base, { repos: ['octo/app'], webhook: '' }, 'UTC') ?? ''
    assert.ok(text.includes('allow = "list"'))
    assert.ok(text.includes('webhook = ""'))
    assert.ok(text.includes('[repos."octo/app"]'))
    assert.ok(text.includes('webhook = "" # mine'), 'a trailing comment on the replaced line stays')
    assert.equal(read(text).watch.allow, 'list')
  })

  it('keeps a trailing comment on the allow line', () => {
    const text =
      applyEdits('[watch]\nallow = "all"  # keep\n', { repos: ['octo/app'] }, 'UTC') ?? ''
    assert.ok(text.includes('allow = "list"  # keep'))
  })

  it('adds a table that is missing', () => {
    const text =
      applyEdits('', { repos: ['octo/app'], webhook: 'https://h.example/x' }, 'UTC') ?? ''
    const config = read(text)
    assert.equal(config.notify.webhook, 'https://h.example/x')
    assert.equal(config.watch.repos.length, 1)
  })

  it('returns null rather than a file that would not read', () => {
    assert.equal(applyEdits('[notify]\nmacos = "yes"\n', { webhook: '' }, 'UTC'), null)
  })
})
