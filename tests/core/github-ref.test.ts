// The pull request and repository references every command reads: each accepted form, each refusal and the
// sentence it gets, and that no refusal repeats what it was given.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { parsePullReference, parseRepoReference } from '../../src/core/github-ref.js'

const PULL = { ok: true, ref: { repo: 'acme/api', number: 123 } }

describe('a pull request reference', () => {
  const accepted: string[] = [
    'acme/api#123',
    'ACME/Api#123',
    ' acme/api#123 ',
    'https://github.com/acme/api/pull/123',
    'http://github.com/acme/api/pull/123',
    'HTTPS://GitHub.COM/Acme/API/pull/123',
    'https://www.github.com/acme/api/pull/123',
    'www.github.com/acme/api/pull/123',
    'github.com/acme/api/pull/123',
    'acme/api/pull/123',
    'https://github.com/acme/api/pull/123/',
    'https://github.com/acme/api/pull/123/files',
    'https://github.com/acme/api/pull/123/commits',
    'https://github.com/acme/api/pull/123/commits/0123abc',
    'https://github.com/acme/api/pull/123/checks',
    'https://github.com/acme/api/pull/123/changes',
    'https://github.com/acme/api/pull/123/files/0123abc..4567def',
    'https://github.com/acme/api/pull/123?diff=split',
    'https://github.com/acme/api/pull/123/files?w=1#diff-abc',
    'https://github.com/acme/api/pull/123#discussion_r1',
    'https://github.com/acme/api/pull/123#issuecomment-2',
    'https://github.com/acme/api/pull/123#pullrequestreview-3',
    '<https://github.com/acme/api/pull/123>',
    '"https://github.com/acme/api/pull/123"',
    "'acme/api#123'",
    ' < "https://github.com/acme/api/pull/123" > ',
    'https://api.github.com/repos/acme/api/pulls/123',
    'https://API.github.com/repos/Acme/api/pulls/123/',
    'api.github.com/repos/acme/api/pulls/123',
    'acme/api.git#123',
    'https://github.com/acme/api.git/pull/123',
  ]
  for (const text of accepted) {
    it(`reads ${JSON.stringify(text)}`, () => {
      assert.deepEqual(parsePullReference(text), PULL)
    })
  }

  it("keeps today's name and number limits", () => {
    assert.deepEqual(parsePullReference('a-b/x_y.z-1#999999999'), {
      ok: true,
      ref: { repo: 'a-b/x_y.z-1', number: 999999999 },
    })
  })

  const refused: Array<[string, 'issue' | 'host' | 'other']> = [
    ['https://github.com/acme/api/issues/5', 'issue'],
    ['github.com/acme/api/issues/5#issuecomment-1', 'issue'],
    ['https://api.github.com/repos/acme/api/issues/5', 'issue'],
    ['https://github.example.com/acme/api/pull/5', 'host'],
    ['https://gitlab.com/acme/api/-/merge_requests/5', 'host'],
    ['https://github.com.evil.example/acme/api/pull/5', 'host'],
    ['https://evil.example/github.com/acme/api/pull/5', 'host'],
    ['ghe.example.com/acme/api/pull/5', 'host'],
    ['https://user@github.com/acme/api/pull/5', 'host'],
    ['https://github.com:8443/acme/api/pull/5', 'host'],
    ['https://github.com/acme/api', 'other'],
    ['https://github.com/acme/api/pulls', 'other'],
    ['https://github.com/acme/api/pull/0', 'other'],
    ['https://github.com/acme/api/pull/abc', 'other'],
    ['https://github.com/acme/api/pull/1000000000', 'other'],
    ['https://github.com/acme/api/pull/', 'other'],
    ['https://github.com/acme/api/pull/05', 'other'],
    ['https://github.com/acme/api/pull/5//files', 'other'],
    ['https://github.com/acme/api/pulls/5', 'other'],
    ['https://github.com/acme/api/commit/5', 'other'],
    ['https://api.github.com/repos/acme/api/pull/5', 'other'],
    ['https://api.github.com/repos/acme/api/pulls/5/files', 'other'],
    ['https://api.github.com/acme/api/pulls/5', 'other'],
    ['https://github.com/acme/api/Pull/5', 'other'],
    ['https://github.com/acme/api/ISSUES/5', 'other'],
    ['acme/api/pull/5?x=1', 'other'],
    ['acme/api/pull/5#frag', 'other'],
    ['github.com:8443/acme/api/pull/5', 'host'],
    ['user@github.com/acme/api/pull/5', 'host'],
    ['https://github.com/a/b/pull/7/../../c', 'other'],
    ['https://github.com/a/b/pull/7/./files', 'other'],
    ['a/b/pull/7/../../c', 'other'],
    ['./a/b/pull/7', 'other'],
    ['../a/b/pull/7', 'other'],
    ['C:\\a\\b\\pull\\7', 'other'],
    ['acme/api\t#5', 'other'],
    ['acme/api#\n5', 'other'],
    ['acme/api\n#5', 'other'],
    ['acme/api#5\u001b', 'other'],
    ['acme/api#5\u007f', 'other'],
    ['https://github.com/acme/api/pull/5\u001b[0m', 'other'],
    ['https://github.com/acme/api/pull/5/fi\u001bles', 'other'],
    ['https://github.com/acme/api/pull/5/fi\u007fles', 'other'],
    ['https://github.com/acme/api/pull/5/fi\tles', 'other'],
    ['https://github.com/acme/api/pull/5/fi\nles', 'other'],
    ['https:///github.com/acme/api/pull/5', 'other'],
    ['https://', 'other'],
    ['https://github.com/a/b/pull/7/%2e%2e/c', 'other'],
    ['https://github.com/a/b/pull/7/%2E/files', 'other'],
    ['https://github.com/a/b/pull/7/.%2e/c', 'other'],
    ['acme/api#', 'other'],
    ['acme/api#0', 'other'],
    ['acme/api#1#2', 'other'],
    ['acme/api#1000000000', 'other'],
    ['./api#5', 'other'],
    ['../api#5', 'other'],
    ['acme/.#5', 'other'],
    ['acme/..#5', 'other'],
    ['-acme/api#5', 'other'],
    ['https://github.com/-acme/api/pull/5', 'other'],
    ['https://github.com/acme/../pull/5', 'other'],
    ['<https://github.com/acme/api/pull/5>x', 'other'],
    ['<https://github.com/acme/api/pull/5', 'other'],
    ['"https://github.com/acme/api/pull/5\'', 'other'],
    ['https://github.com/acme/api/pull/5 extra', 'other'],
    ['acme/api#5 acme/api#6', 'other'],
    ['123', 'other'],
    ['#123', 'other'],
    ['', 'other'],
    ['   ', 'other'],
    ['acme/api', 'other'],
  ]
  for (const [text, why] of refused) {
    it(`refuses ${JSON.stringify(text)} as ${why}`, () => {
      assert.deepEqual(parsePullReference(text), { ok: false, why })
    })
  }
})

describe('a repository reference', () => {
  const accepted: string[] = [
    'acme/api',
    'ACME/Api',
    ' acme/api ',
    'acme/api.git',
    'https://github.com/acme/api',
    'http://github.com/acme/api',
    'HTTPS://GitHub.com/Acme/API',
    'https://www.github.com/acme/api',
    'https://github.com/acme/api/',
    'https://github.com/acme/api.git',
    'https://github.com/acme/api.git/',
    'https://github.com/acme/api/tree/main',
    'https://github.com/acme/api/tree/feature/x/y',
    'https://github.com/acme/api/blob/main/README.md',
    'https://github.com/acme/api/pulls',
    'https://github.com/acme/api/issues',
    'https://github.com/acme/api?tab=readme-ov-file',
    'https://github.com/acme/api#readme',
    'https://github.com/acme/api/pulls?q=is%3Aopen',
    'github.com/acme/api',
    'www.github.com/acme/api',
    'git@github.com:acme/api.git',
    'git@github.com:acme/api',
    'GIT@GitHub.com:Acme/API.git',
    'ssh://git@github.com/acme/api.git',
    'ssh://git@github.com/acme/api',
    'ssh://github.com/acme/api.git',
    'ssh://git@github.com/acme/api.git/',
    'ssh://git@ssh.github.com:443/acme/api.git',
    'https://github.com/acme/api/issues?q=is%3Aopen',
    '<https://github.com/acme/api>',
    '"git@github.com:acme/api.git"',
  ]
  for (const text of accepted) {
    it(`reads ${JSON.stringify(text)}`, () => {
      assert.deepEqual(parseRepoReference(text), { ok: true, repo: 'acme/api' })
    })
  }

  const refused: Array<[string, 'pull' | 'issue' | 'host' | 'other']> = [
    ['https://github.com/acme/api/pull/5', 'pull'],
    ['https://github.com/acme/api/pull/5?diff=split', 'pull'],
    ['https://github.com/acme/api/pulls/5', 'pull'],
    ['https://github.com/acme/api/issues/5', 'issue'],
    ['https://github.com/acme/api/issues/5#issuecomment-1', 'issue'],
    ['https://github.com/acme/api/pull', 'other'],
    ['https://github.com/acme/api/pull/abc', 'other'],
    ['https://github.com/acme/api/issues/abc', 'other'],
    ['https://github.com/acme/api/pulls/abc', 'other'],
    ['https://github.com/acme/api/tree/main/../x', 'other'],
    ['ssh://git@github.com/acme/api/tree/main', 'other'],
    ['ssh://git@github.com:22/acme/api', 'other'],
    ['ssh://git@gitlab.com:22/acme/api', 'host'],
    ['git@github.com:acme/api/', 'other'],
    ['git@github.com:acme/api/x', 'other'],
    ['github.com:8443/acme/api', 'host'],
    ['user@github.com/acme/api', 'host'],
    ['https:///github.com/acme/api', 'other'],
    ['git@github.com-work:acme/api.git', 'other'],
    ['ssh://git@github.com-work/acme/api', 'other'],
    ['ssh://git@ssh.github.com:22/acme/api', 'other'],
    ['ssh://git@ssh.github.com:443/acme/api/tree/main', 'other'],
    ['ssh://git@github.com.evil.example/acme/api', 'host'],
    ['https://github.com/acme/api/tree/main/%2e%2e/x', 'other'],
    ['https://github.com/acme/api/tree/%2E/x', 'other'],
    ['./acme/api', 'other'],
    ['../acme/api', 'other'],
    ['C:\\acme\\api', 'other'],
    ['https://github.com/acme/\tapi', 'other'],
    ['https://github.com/acme/api/tree/ma\u001bin', 'other'],
    ['https://github.com/acme/api/tree/ma\u007fin', 'other'],
    ['https://github.com/acme/api/pull/5/files#diff-1', 'pull'],
    ['acme/api#5', 'pull'],
    ['https://example.com/acme/api', 'host'],
    ['https://gitlab.com/acme/api', 'host'],
    ['git@gitlab.com:acme/api.git', 'host'],
    ['ssh://git@gitlab.com/acme/api.git', 'host'],
    ['https://api.github.com/repos/acme/api', 'other'],
    ['https://github.com/acme', 'other'],
    ['https://github.com/acme/api/unknown', 'other'],
    ['https://github.com/acme/.git', 'other'],
    ['acme/.', 'other'],
    ['acme/..', 'other'],
    ['-acme/api', 'other'],
    ['acme/api/extra', 'other'],
    ['acme/api;rm', 'other'],
    ['acme', 'other'],
    ['acme/api#', 'other'],
    ['', 'other'],
  ]
  for (const [text, why] of refused) {
    it(`refuses ${JSON.stringify(text)} as ${why}`, () => {
      assert.deepEqual(parseRepoReference(text), { ok: false, why })
    })
  }
})
