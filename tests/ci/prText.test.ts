// The pull request text check (scripts/pr-text-scan.mjs): a title or body that holds a private needle fails the
// check, whichever way the needle is cased or wrapped, and the report never repeats the needle. A fork's pull
// request, which gets no secret, passes with a notice; a pull request from this repository without needles fails.

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'

const ROOT = join(import.meta.dirname, '..', '..', '..')

type Result = { code: number; lines: string[] }
type Scanner = { checkPullRequestText(env: NodeJS.ProcessEnv, needleRoot?: string): Result }
const load = async (): Promise<Scanner> =>
  (await import(pathToFileURL(join(ROOT, 'scripts', 'pr-text-scan.mjs')).href)) as Scanner

// Invented needles: the real private ones are never committed.
const NEEDLES = '# a comment\n\nzz-needle\n=ExactCase\nzz two words\n'

describe('the pull request text check', () => {
  // An empty folder stands in for the repository root, so a real `.leak-needles` there (a maintainer's clone) never changes what these tests see.
  const emptyRoot = mkdtempSync(join(tmpdir(), 'prowlet-prtext-'))
  after(() => rmSync(emptyRoot, { recursive: true, force: true }))
  const check = async (env: NodeJS.ProcessEnv): Promise<Result> =>
    (await load()).checkPullRequestText(env, emptyRoot)

  it('passes a title and body that hold no needle', async () => {
    const out = await check({
      PR_TITLE: 'fix: the exact case is not a needle',
      PR_BODY: 'plain text\nover two lines',
      LEAK_SCAN_EXTRA: NEEDLES,
    })
    assert.equal(out.code, 0, out.lines.join('\n'))
  })

  it('fails on a needle in the title or the body, ignoring case, and names the field only', async () => {
    for (const [field, env] of [
      ['title', { PR_TITLE: 'chore: ZZ-Needle appears', PR_BODY: '' }],
      ['body', { PR_TITLE: 'chore: ok', PR_BODY: 'see the zz-needle here' }],
    ] as const) {
      const out = await check({ ...env, LEAK_SCAN_EXTRA: NEEDLES })
      assert.equal(out.code, 1, field)
      const report = out.lines.join('\n')
      assert.match(report, new RegExp(field))
      assert.doesNotMatch(
        report,
        /zz-needle|needle appears/i,
        'the report never repeats the needle or the text',
      )
    }
  })

  it('matches a `=` needle case-sensitively and a phrase across a line break', async () => {
    const base = { PR_TITLE: 't', LEAK_SCAN_EXTRA: NEEDLES }
    assert.equal((await check({ ...base, PR_BODY: 'an exactcase word' })).code, 0)
    assert.equal((await check({ ...base, PR_BODY: 'an ExactCase word' })).code, 1)
    assert.equal((await check({ ...base, PR_BODY: 'zz\n  two\nwords' })).code, 1)
  })

  it('passes with a notice when there are no needles and none are required (a fork)', async () => {
    const out = await check({ PR_TITLE: 't', PR_BODY: 'b', REQUIRE_NEEDLES: 'false' })
    assert.equal(out.code, 0)
    assert.match(out.lines.join('\n'), /notice/i)
  })

  it('fails closed when the needles are required and absent', async () => {
    const out = await check({
      PR_TITLE: 't',
      PR_BODY: 'b',
      REQUIRE_NEEDLES: 'true',
      LEAK_SCAN_EXTRA: '',
    })
    assert.equal(out.code, 2)
  })

  it('fails closed on a missing title, and accepts an empty body', async () => {
    assert.equal((await check({ PR_BODY: 'b', LEAK_SCAN_EXTRA: NEEDLES })).code, 2)
    assert.equal((await check({ PR_TITLE: 't', PR_BODY: '', LEAK_SCAN_EXTRA: NEEDLES })).code, 0)
    assert.equal(
      (await check({ PR_TITLE: 't', LEAK_SCAN_EXTRA: NEEDLES })).code,
      2,
      'an unset body is an input error',
    )
  })
})
