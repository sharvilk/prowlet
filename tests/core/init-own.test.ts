// `prowlet init` asks once whether to review the owner's own pull requests: what it writes, when it asks, and that
// nothing is written without a yes.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { resolveConfig } from '../../src/core/config.js'
import { CONFIG, rig } from '../setup-rig.js'

const QUESTION = 'Review your own pull requests too? Only you see what it finds. [y/N] '
const AFTER =
  'Your own pull requests will be reviewed for your eyes only; `own_pull_requests = "post"` posts the reviews. The ones already open wait in the backlog. A webhook, if you set one, gets their notices too, with the pull request’s title.'
const EXISTING =
  '# mine\n[watch]\nallow = "list" # keep\n\n[repos."octo/app"]\n\n[notify]\nmacos = false\n\n[github]\naccount = "octo-cat"\n'
const WITH_OWN = EXISTING.replace('[watch]\n', '[watch]\nown_pull_requests = "private"\n')

type Rig = Awaited<ReturnType<typeof rig>>
const written = (r: Rig): string => r.files.files.get(CONFIG)?.text ?? ''

describe('init: your own pull requests', () => {
  it('asks after the webhook and before anything else; yes writes private under [watch]', async () => {
    const r = await rig({
      interactive: true,
      answers: ['octo/app', '', 'y', 'n', 'n'],
      passOnSleep: 1,
    })
    const { code, out } = await r.prowlet('init')
    assert.equal(code, 0)
    assert.deepEqual(r.terminal.asked.slice(1, 4), [
      'Webhook address (blank = none): ',
      QUESTION,
      'Run PRowlet in the background now? [Y/n] ',
    ])
    assert.ok(written(r).includes('[watch]\nallow = "list"\nown_pull_requests = "private"\n'))
    const resolved = resolveConfig(written(r), 'UTC')
    assert.ok(resolved.ok)
    assert.equal(resolved.config.watch.ownPullRequests, 'private')
    assert.equal(out.split(AFTER).length, 2)
  })

  for (const answer of ['', 'n', 'maybe']) {
    it(`the answer ${JSON.stringify(answer)} is no: the key is not written`, async () => {
      const r = await rig({
        interactive: true,
        answers: ['octo/app', '', answer, 'n', 'n'],
        passOnSleep: 1,
      })
      const { code, out } = await r.prowlet('init')
      assert.equal(code, 0)
      assert.ok(r.terminal.asked.includes(QUESTION))
      assert.equal(written(r).includes('own_pull_requests'), false)
      assert.equal(out.includes(AFTER), false)
    })
  }

  for (const [key, interrupted, code] of [
    ['Ctrl-C', true, 130],
    ['Ctrl-D', false, 1],
  ] as const) {
    it(`${key} at the question stops init with nothing written`, async () => {
      const r = await rig({ interactive: true, answers: ['octo/app', ''] })
      r.terminal.interrupted = () => interrupted
      const result = await r.prowlet('init')
      assert.equal(r.terminal.asked.at(-1), QUESTION)
      assert.equal(result.code, code)
      assert.equal(result.err, 'prowlet: stopped at a question. Nothing was written.\n')
      assert.equal(r.files.files.size, 0)
    })
  }

  it('--yes and a run that is not at a terminal do not ask, and leave the key out', async () => {
    for (const interactive of [true, false]) {
      const r = await rig({ interactive, answers: ['y'], passOnSleep: 1 })
      await r.prowlet('init', '--yes', '--repos', 'octo/app')
      assert.deepEqual(r.terminal.asked, [])
      assert.equal(written(r).includes('own_pull_requests'), false)
    }
    const piped = await rig({ answers: ['y'], passOnSleep: 1 })
    await piped.prowlet('init', '--repos', 'octo/app')
    assert.equal(piped.terminal.asked.includes(QUESTION), false)
    assert.equal(written(piped).includes('own_pull_requests'), false)
  })

  for (const [where, text] of [
    ['[watch]', EXISTING.replace('[watch]\n', '[watch]\nown_pull_requests = "off"\n')],
    [
      "a repository's entry",
      EXISTING.replace('[repos."octo/app"]\n', '[repos."octo/app"]\nown_pull_requests = "post"\n'),
    ],
  ] as const) {
    it(`a config with the key in ${where} is not asked about and not changed`, async () => {
      const r = await rig({
        files: { [CONFIG]: text },
        interactive: true,
        answers: ['n', 'n'],
        passOnSleep: 1,
      })
      const { code } = await r.prowlet('init')
      assert.equal(code, 0)
      assert.equal(r.terminal.asked.includes(QUESTION), false)
      assert.equal(written(r), text)
    })
  }

  it('an existing config without the key: yes adds that line and nothing else', async () => {
    const r = await rig({
      files: { [CONFIG]: EXISTING },
      interactive: true,
      answers: ['y', 'n', 'n'],
      passOnSleep: 1,
    })
    const { code, out } = await r.prowlet('init')
    assert.equal(code, 0)
    assert.equal(r.terminal.asked[0], QUESTION)
    assert.equal(written(r), WITH_OWN)
    assert.ok(out.includes(AFTER))
    assert.equal(out.includes('nothing to change'), false)
  })

  it('an existing config without the key: no leaves it byte for byte', async () => {
    const r = await rig({
      files: { [CONFIG]: EXISTING },
      interactive: true,
      answers: ['n', 'n', 'n'],
      passOnSleep: 1,
    })
    const { out } = await r.prowlet('init')
    assert.equal(written(r), EXISTING)
    assert.deepEqual(r.files.writes, [])
    assert.ok(out.includes('nothing to change'))
  })

  it('the other changes declined and yes to this one: only this line is added', async () => {
    const r = await rig({
      files: { [CONFIG]: EXISTING },
      interactive: true,
      answers: ['n', 'y', 'n', 'n'],
      passOnSleep: 1,
    })
    const { code, out } = await r.prowlet('init', '--repos', 'new/*')
    assert.equal(code, 0)
    assert.deepEqual(r.terminal.asked.slice(0, 2), ['Apply these changes? [y/N] ', QUESTION])
    assert.equal(written(r), WITH_OWN)
    assert.ok(
      out.includes(
        'Left the other settings as they were. To apply those changes, run init again with --yes.',
      ),
    )
  })

  it('the other changes and this one can both be taken', async () => {
    const r = await rig({
      files: { [CONFIG]: EXISTING },
      interactive: true,
      answers: ['y', 'y', 'n', 'n'],
      passOnSleep: 1,
    })
    await r.prowlet('init', '--repos', 'new/*')
    assert.ok(written(r).includes('[repos."new/*"]'))
    assert.ok(written(r).includes('own_pull_requests = "private"'))
  })
})
