import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'

import { factsOf, useThisComputer, NO_FACTS } from '../../src/core/localFacts.js'
import { LAST_LOOK_REFUSED, lastLook } from '../../src/core/lastLook.js'
import { redactionClause } from '../../src/core/publishStep.js'
import { lookAt } from '../../src/core/lastLook.js'
import { parseDiff } from '../../src/core/diffParse.js'
import { validateFindings } from '../../src/core/findings.js'
import { finding } from '../findingFixtures.js'
import { build, outcomeOf } from '../publishStepRig.js'
import type { PublishStepInput } from '../../src/core/publishStep.js'
import type { RedactionKinds } from '../../src/core/redact.js'
import { githubWriter } from '../../src/ports/githubWriter.js'

const HEAD = 'a'.repeat(40)
// one planted fact of each kind, with the part of it that must never be sent
const PLANTED = [
  ['/Users/riley/work/x.ts', 'riley'],
  ['/private/var/folders/j_/abc123/T/x', 'abc123'],
  ['/Volumes/Acme Disk/x', 'Disk/x'],
  ['/Users/riley/.prowlet/state.db', '.prowlet'],
  ['-Users-riley-work-shop-api', 'shop-api'],
  ['Rileys-MacBook-Pro', 'MacBook'],
  ['uid=501(riley)', '(riley)'],
  [`ghp_${'Ab1'.repeat(12)}`, 'Ab1Ab1'],
] as const
const ALL = PLANTED.map(([text]) => text).join(' and ')

describe('the last look before a GitHub write', () => {
  afterEach(() => useThisComputer(NO_FACTS))

  const rig = () => {
    useThisComputer(
      factsOf({
        home: '/Users/riley',
        user: 'riley',
        hostName: 'Rileys-MacBook-Pro',
        temp: '/var/folders/j_/abc123/T',
        stateFolder: '/Users/riley/.prowlet',
        configFolder: '/Volumes/Acme Disk/prowlet-config',
      }),
    )
    const sent: string[] = []
    const found: RedactionKinds[] = []
    const writer = lastLook(
      githubWriter({
        tokens: { get: () => Promise.resolve('t'), invalidate: () => undefined },
        fetchImpl: (url: string | URL | Request, init?: RequestInit) => {
          sent.push(`${String(url)} ${String(init?.body ?? '')}`)
          const state = /dismissals/.test(String(url)) ? 'DISMISSED' : 'PENDING'
          return Promise.resolve(
            new Response(JSON.stringify({ id: 7, state, commit_id: HEAD }), { status: 200 }),
          )
        },
      }),
      (_target, kinds) => found.push(kinds),
    )
    return { writer, sent, found }
  }

  const clean = (sent: string[]): void => {
    for (const [, part] of PLANTED) assert.ok(!sent.join('\n').includes(part), part)
  }

  for (const call of [
    'createPendingReview',
    'createCommentReview',
    'createApprovalReview',
    'createChangesReview',
  ] as const) {
    it(`${call} sends the body and every comment without a planted fact`, async () => {
      const { writer, sent, found } = rig()
      await writer[call]({
        repo: 'acme/shop_api',
        number: 1,
        commitId: HEAD,
        body: `Body ${ALL}`,
        comments: [{ path: 'src/refund.ts', line: 1, side: 'RIGHT', body: `Line ${ALL}` }],
      })
      assert.equal(sent.length, 1)
      clean(sent)
      assert.equal(found.length, 1)
      assert.ok(!JSON.stringify(found).includes('riley'))
    })

    it(`${call} refuses a comment on a rooted path, and sends nothing`, async () => {
      const { writer, sent } = rig()
      for (const planted of ['/Users/riley/work', '/private/var/folders/j_/abc123/T']) {
        const done = await writer[call]({
          repo: 'acme/shop_api',
          number: 1,
          commitId: HEAD,
          body: 'ok',
          comments: [{ path: `${planted}/refund.ts`, line: 1, side: 'RIGHT', body: 'ok' }],
        })
        assert.equal(!done.ok && done.message, LAST_LOOK_REFUSED, planted)
      }
      assert.deepEqual(sent, [])
    })
  }

  it('sends a comment on a file whose name looks like a Windows path', async () => {
    const { writer, sent } = rig()
    const path = 'C:\\work\\refund.ts'
    const done = await writer.createApprovalReview({
      repo: 'acme/shop_api',
      number: 1,
      commitId: HEAD,
      body: 'ok',
      comments: [{ path, line: 1, side: 'RIGHT', body: 'ok' }],
    })
    assert.ok(done.ok || done.message !== LAST_LOOK_REFUSED)
    assert.ok(sent.join('\n').includes(JSON.stringify(path)))
  })

  it('dismissReview sends the message without a planted fact', async () => {
    const { writer, sent } = rig()
    await writer.dismissReview({
      repo: 'acme/shop_api',
      number: 1,
      reviewId: 7,
      message: `Gone ${ALL}`,
    })
    assert.equal(sent.length, 1)
    clean(sent)
  })

  it('leaves a clean review exactly as it is and says nothing', async () => {
    const { writer, sent, found } = rig()
    const body =
      'Fine: see src/refund.ts and `/api/users/42`.\n<!-- prowlet:reviewed-head=' + HEAD + ' -->'
    await writer.createPendingReview({
      repo: 'acme/shop_api',
      number: 1,
      commitId: HEAD,
      body,
      comments: [],
    })
    assert.ok(sent[0]!.includes(JSON.stringify(body)))
    assert.deepEqual(found, [])
  })
})

const diffOf = (paths: readonly string[]): string =>
  paths
    .map((p) =>
      [
        `diff --git a/${p} b/${p}`,
        'index 111..222 100644',
        `--- a/${p}`,
        `+++ b/${p}`,
        '@@ -10,4 +10,6 @@ function f() {',
        ' keep',
        '-old',
        '+new one',
        '+new two',
        ' keep',
        ' keep',
        '+tail',
        '',
      ].join('\n'),
    )
    .join('')

/** What the publish step sends for one finding on each path, with and without the last look. */
async function posted(
  paths: readonly string[],
  over: { title?: string; anchor?: 'general'; line?: null } = {},
): Promise<{ sent: string; asWritten: string; told: number }> {
  let told = 0
  const run = async (looked: boolean): Promise<string> => {
    const kept = paths.map((path, i) =>
      finding(`f${i}`, {
        path,
        line: 11,
        severity: 'major',
        title: 'The expiry is never checked',
        body: 'A stale session passes.',
        ...over,
      }),
    )
    const rig = build({ publish: 'post', outcome: outcomeOf({ diff: diffOf(paths), kept }) })
    if (looked) {
      const inner = rig.input.writer as unknown as (
        ...a: unknown[]
      ) => Parameters<typeof lastLook>[0]
      rig.input.writer = ((...args: unknown[]) =>
        lastLook(inner(...args), () => told++)) as unknown as PublishStepInput['writer']
    }
    await rig.step()
    return JSON.stringify([...rig.w.commented(), ...rig.w.created()])
  }
  const asWritten = await run(false)
  return { sent: await run(true), asWritten, told }
}

const same = async (
  paths: readonly string[],
  over: Parameters<typeof posted>[1] = {},
): Promise<void> => {
  const got = await posted(paths, over)
  assert.ok(got.asWritten.includes(paths[0]!.split('/').at(-1)!), `nothing written: ${paths[0]}`)
  assert.equal(got.sent, got.asWritten, paths.join(' '))
  assert.equal(got.told, 0, paths.join(' '))
}

describe('the last look changes nothing GitHub already shows', () => {
  afterEach(() => useThisComputer(NO_FACTS))

  it('keeps links to files whose names say auth, token or password', async () => {
    for (const path of [
      'src/auth.ts',
      'src/author.ts',
      'src/tokenizer.py',
      'src/authMiddleware.ts',
      'src/token.ts',
      'src/secret.ts',
      'src/password.ts',
      'src/credentials.ts',
      'src/api-key.ts',
      'src/passphrase.ts',
      'src/passcode.ts',
    ]) {
      await same([path])
    }
  })

  it('keeps titles that end in such a word', async () => {
    for (const title of [
      'The route has no auth',
      'The reset link leaks the token',
      'An empty form clears the password',
      'Logs show the client secret',
      'The retry reuses stale credentials',
      'A reader sees another author',
    ]) {
      await same(['src/a.ts'], { title })
      assert.equal(lookAt(`${title}: [x](y) 11`).text, `${title}: [x](y) 11`)
    }
  })

  it('posts a review of files named like a computer or user name that says nothing', async () => {
    const rows: [Partial<Parameters<typeof factsOf>[0]>, string][] = [
      [{ hostName: 'MacBook-Pro.local' }, 'docs/macbook-pro/setup.md'],
      [{ hostName: 'iMac.local' }, 'assets/imac.svg'],
      [{ hostName: 'Mac-mini.local' }, 'docs/runners/mac-mini.md'],
      [{ hostName: 'apollo.local' }, 'src/apollo/client.ts'],
      [{ hostName: 'riley' }, 'docs/riley/notes.md'],
      [{ user: 'max', home: '/Users/max' }, 'src/app/private/max.ts'],
      [{ user: 'riley', home: '/Users/riley' }, 'src/Users/riley/index.ts'],
      [{ hostName: 'atlas' }, '~types/index.d.ts'],
      [{ hostName: 'riley-mbp', home: '/Users/riley' }, 'docs/riley-mbp/setup.md'],
    ]
    for (const [facts, path] of rows) {
      useThisComputer(factsOf(facts))
      await same([path])
      await same([path], { anchor: 'general', line: null })
    }
  })

  it('takes an ordinary, model or one-word computer name only where it is a host', () => {
    for (const hostName of [
      'MacBook-Pro',
      'MacBook-Air-2',
      'iMac',
      'Mac-mini',
      'Mac-Studio',
      'atlas',
    ]) {
      useThisComputer(factsOf({ hostName: `${hostName}.local` }))
      for (const text of [
        `breaks on a 14-inch ${hostName.replace(/-/g, ' ')}`,
        `runs-on: [self-hosted, ${hostName.toLowerCase()}]`,
        `[x](https://github.com/acme/api/blob/main/src/${hostName}/index.ts)`,
        `import x from "@${hostName.toLowerCase()}/client"`,
      ]) {
        assert.equal(lookAt(text).text, text)
      }
      for (const text of [
        `ssh riley@${hostName}`,
        `ping ${hostName}.local`,
        `HOSTNAME=${hostName}`,
        `"hostname":"${hostName}"`,
      ]) {
        assert.ok(!lookAt(text).text.includes(hostName), `${text} -> ${lookAt(text).text}`)
      }
    }
  })

  it('accepts a finding on a file of the commit whatever it is called', () => {
    useThisComputer(factsOf({ hostName: 'MacBook-Pro.local', home: '/Users/riley', user: 'riley' }))
    for (const path of ['docs/macbook-pro/setup.md', 'Users/riley/notes.md']) {
      const done = validateFindings(
        {
          findings: [
            { id: 'F1', severity: 'minor', category: 'tests', path, title: 'A title', body: 'B' },
          ],
        },
        parseDiff(diffOf(['src/a.ts'])),
        { pass: 'reviewer', lens: 'tests' },
        new Set(['src/a.ts', path]),
      )
      assert.ok(done.ok, done.ok ? '' : done.rejection.detail)
      assert.equal(done.value.findings[0]?.path, path)
    }
  })
})

describe('what the owner is told about the kinds', () => {
  it('calls every local kind a local detail, and only home paths local paths', () => {
    assert.match(redactionClause(2, { 'home-path': 2 }), /^2 local paths were/)
    assert.match(
      redactionClause(2, { 'computer-name': 1, 'home-path': 1 }),
      /^2 local details were/,
    )
    assert.match(
      redactionClause(2, { 'computer-name': 1, secret: 1 }),
      /secrets or local paths were/,
    )
  })
})
