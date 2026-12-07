import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  checkWebhookUrl,
  neutraliseForChat,
  PAYLOAD_VERSION,
  webhookPayload,
} from '../../src/core/webhookPayload.js'
import type { NotifyEvent } from '../../src/core/notifyEvent.js'

const event: NotifyEvent = {
  kind: 'draft_ready',
  repo: 'acme/api',
  number: 412,
  title: 'Add rate limiting',
  url: 'https://github.com/acme/api/pull/412',
  summary: 'touches auth',
  counts: { major: 1, nit: 1 },
}

describe('checkWebhookUrl', () => {
  it('refuses a GitHub address, so the webhook can never write to GitHub', () => {
    for (const u of [
      'https://api.github.com/repos/a/b/issues',
      'https://github.com/x',
      'https://API.GitHub.com/x',
      'https://api.github.com./x',
      'https://github.com./x',
      'https://x.github.com../y',
    ]) {
      const r = checkWebhookUrl(u)
      assert.equal(r.ok, false, u)
    }
    assert.equal(checkWebhookUrl('https://notgithub.com/x').ok, true)
  })

  it('accepts https and local http', () => {
    assert.deepEqual(checkWebhookUrl('https://hooks.example.com/x'), {
      ok: true,
      url: 'https://hooks.example.com/x',
    })
    assert.equal(checkWebhookUrl('http://127.0.0.1:8080/h').ok, true)
    assert.equal(checkWebhookUrl('http://localhost:8080/h').ok, true)
  })

  it('rejects empty, malformed, other schemes, remote http and embedded logins, without echoing the address', () => {
    for (const bad of [
      '',
      '   ',
      undefined,
      'not a url',
      'ftp://example.com/secret-token',
      'http://example.com/secret-token',
      'http://127.0.0.1.evil.com/secret-token',
      'https://user:secret-token@example.com/',
    ]) {
      const checked = checkWebhookUrl(bad)
      assert.equal(checked.ok, false, String(bad))
      if (!checked.ok) {
        assert.match(checked.message, /^notify\.webhook /)
        assert.ok(!checked.message.includes('secret-token'))
      }
    }
  })
})

describe('neutraliseForChat', () => {
  const zws = String.fromCodePoint(0x200b)

  it('breaks Slack and Discord mentions and links', () => {
    const out = neutraliseForChat(
      '<!channel> @here @everyone <@U123> <@&99> <https://evil.example|click> [x](https://evil.example)',
    )
    assert.ok(!out.includes('<') && !out.includes('>'))
    assert.ok(!out.includes('@here') && !out.includes('@everyone') && !out.includes('@U'))
    assert.ok(out.includes('@' + zws + 'here'))
    assert.ok(!out.includes('[') && !out.includes(']'))
  })
})

describe('webhookPayload', () => {
  it('has the documented shape', () => {
    const payload = webhookPayload(event)
    assert.equal(payload.version, PAYLOAD_VERSION)
    assert.equal(payload.text, payload.content)
    assert.equal(
      payload.text,
      'PRowlet: Draft ready: acme/api#412 · 1 major, 1 nit · touches auth\n\u201cAdd rate limiting\u201d\nhttps://github.com/acme/api/pull/412',
    )
    assert.deepEqual(payload.allowed_mentions, { parse: [] })
    assert.deepEqual(payload.event, {
      kind: 'draft_ready',
      repo: 'acme/api',
      number: 412,
      title: 'Add rate limiting',
      url: 'https://github.com/acme/api/pull/412',
      summary: 'touches auth',
      counts: { blocker: 0, major: 1, minor: 0, nit: 1, question: 0 },
    })
  })

  it('a posted review says Review posted and carries the pull request link', () => {
    const payload = webhookPayload({
      ...event,
      kind: 'posted',
      summary: undefined,
      counts: { minor: 2, question: 1 },
    })
    assert.equal(
      payload.text,
      'PRowlet: Review posted: acme/api#412 · 2 minor, 1 question\n\u201cAdd rate limiting\u201d\nhttps://github.com/acme/api/pull/412',
    )
    assert.equal(payload.event.kind, 'posted')
  })

  it('neutralises a hostile title in the chat text and cleans it in the structured field', () => {
    const payload = webhookPayload({
      ...event,
      title: '<!channel> @here\n<https://x.example|win>\u0000',
    })
    assert.ok(!payload.text.includes('<'))
    assert.ok(!payload.text.includes('@here'))
    assert.equal(payload.event.title, '<!channel> @here <https://x.example|win>')
  })

  it('quotes the title in the chat text and breaks web addresses in it, but not the pull request link line', () => {
    const payload = webhookPayload({ ...event, title: 'safe to merge https://evil.example/x' })
    const z = String.fromCodePoint(0x200b)
    const lines = payload.text.split('\n')
    assert.equal(lines[1], `\u201csafe to merge https://${z}evil.example/x\u201d`)
    assert.equal(lines[2], 'https://github.com/acme/api/pull/412')
    assert.equal(payload.content, payload.text)
    assert.equal(
      payload.event.title,
      'safe to merge https://evil.example/x',
      'the field stays as it was',
    )
  })

  it('leaves out a non-https url and carries nothing beyond the event', () => {
    const payload = webhookPayload({ ...event, url: 'javascript:alert(1)' })
    assert.equal(payload.event.url, null)
    assert.deepEqual(Object.keys(payload).sort(), [
      'allowed_mentions',
      'content',
      'event',
      'text',
      'version',
    ])
    assert.deepEqual(Object.keys(payload.event).sort(), [
      'counts',
      'kind',
      'number',
      'repo',
      'summary',
      'title',
      'url',
    ])
  })
})
