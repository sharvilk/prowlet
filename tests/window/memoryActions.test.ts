// What the window asks and says when the owner keeps a note, removes one, or dismisses a finding and keeps the reason as a
// note: the buttons' data, the dialogs' words, the requests and the sentences shown. Pure functions from render.js.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { before, describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'

const FOLDER = join(import.meta.dirname, '..', '..', '..', 'src', 'window')
const HEAD = 'a'.repeat(40)
const REF = '0123abcd'

type View = {
  title: string
  text: string
  facts: [string, string][]
  confirm: string
  reason?: { max: number; counted?: boolean }
}
type Action = Record<string, unknown>
type Render = {
  parseAction(data: unknown): Action | null
  actionRequest(action: unknown): { path: string; body: string }
  confirmView(action: unknown, doc?: unknown): View
  outcomeKind(action: unknown): string
  actionOutcome(status: number, body: unknown, kind: string): { say: string; ok?: boolean }
}
let render: Render
before(async () => {
  render = (await import(pathToFileURL(join(FOLDER, 'render.js')).href)) as Render
})

const finding = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'F1',
  title: 'The retry runs after the upload',
  path: 'src/uploader.ts',
  security: false,
  siblings: [],
  ...over,
})
const pullDoc = (f: Record<string, unknown>): unknown => ({
  repo: 'acme/api',
  number: 412,
  findings: { head: HEAD, gone: [], holding: [f] },
})
const REMEMBER = parseOf({
  action: 'dismiss-finding',
  remember: 'yes',
  repo: 'acme/api',
  number: '412',
  finding: 'F1',
  head: HEAD,
  ref: REF,
})
function parseOf(data: Record<string, unknown>): Action {
  return data
}

describe('Remember this', () => {
  it('is the dismissal of a finding that also asks for a note, and only a button that says yes', () => {
    const action = render.parseAction(REMEMBER)
    assert.deepEqual(action, {
      kind: 'dismiss-finding',
      repo: 'acme/api',
      number: 412,
      id: 'F1',
      head: HEAD,
      ref: REF,
      remember: true,
    })
    for (const value of ['no', 'true', '', undefined]) {
      assert.equal(
        'remember' in (render.parseAction({ ...REMEMBER, remember: value }) ?? {}),
        false,
        String(value),
      )
    }
    assert.equal(render.outcomeKind(action), 'remember-finding')
    assert.equal(render.outcomeKind({ ...action, remember: undefined }), 'dismiss-finding')
  })

  it('sends remember only when asked, with the reason the owner typed', () => {
    const asked = render.actionRequest({
      ...(render.parseAction(REMEMBER) as Action),
      reason: 'by design',
    })
    assert.equal(asked.path, '/api/findings/dismiss')
    assert.deepEqual(JSON.parse(asked.body), {
      repository: 'acme/api',
      number: 412,
      id: 'F1',
      head: HEAD,
      ref: REF,
      reason: 'by design',
      remember: true,
    })
    const plain = render.actionRequest({
      ...(render.parseAction({ ...REMEMBER, remember: undefined }) as Action),
      reason: 'by design',
    })
    assert.equal('remember' in JSON.parse(plain.body), false)
  })

  it('says in plain words what happens, shows the 300-character limit, and has no text from the finding in the dialog fields', () => {
    const view = render.confirmView(render.parseAction(REMEMBER), pullDoc(finding()))
    assert.equal(
      view.text.startsWith(
        'Dismisses this finding and keeps your reason as a note. Every later review of acme/api is told it, and it may set similar findings aside.',
      ),
      true,
    )
    assert.deepEqual(view.reason, { max: 300, counted: true })
    assert.equal(view.confirm, 'Dismiss and remember')
    assert.equal(view.text.includes('security'), false)
  })

  it('says before the click that a note can never set a security finding aside', () => {
    const view = render.confirmView(
      render.parseAction(REMEMBER),
      pullDoc(finding({ security: true })),
    )
    assert.ok(view.text.includes('a note can never set a security finding aside'), view.text)
    assert.ok(view.text.includes('the dismissal applies'))
  })

  it('words each answer of the command, and says both when the dismissal worked and the note could not be kept', () => {
    const say = (message: string, ok = true): string =>
      render.actionOutcome(
        ok ? 200 : 422,
        { ok, result: ok ? 'done' : 'failed', message },
        'remember-finding',
      ).say
    assert.equal(
      say('noted m-3f9a1c20 for acme/api; see: prowlet memory acme/api'),
      'The finding is dismissed and your reason is kept as note m-3f9a1c20 for acme/api. Every later review of it is told the note.',
    )
    assert.equal(
      say(
        'noted m-3f9a1c20 for acme/api; see: prowlet memory acme/api; this is a security finding, and a note can never set a security finding aside',
      ),
      'The finding is dismissed and your reason is kept as note m-3f9a1c20 for acme/api. A note can never set a security finding aside.',
    )
    assert.equal(
      say('already remembered for acme/api as m-3f9a1c20'),
      'The finding is dismissed. The same note was already kept for acme/api as m-3f9a1c20.',
    )
    assert.equal(
      say(
        'the finding was dismissed, but the note was not kept: acme/api already has 50 notes; remove one first with prowlet memory remove <id>',
        false,
      ),
      'Could not do that: The finding is dismissed, but the note was not kept: acme/api already has 50 notes; remove one first with prowlet memory remove <id>',
    )
    assert.equal(
      say(
        'the reason is longer than 300 characters, so it would be cut; shorten it to keep it as a note',
        false,
      ),
      'Could not do that: the reason is longer than 300 characters, so it would be cut; shorten it to keep it as a note',
    )
  })
})

describe('Keep a note and Remove note', () => {
  it('parses the two buttons from their data, and nothing else', () => {
    assert.deepEqual(render.parseAction({ action: 'add-note', repo: 'acme/api' }), {
      kind: 'add-note',
      repo: 'acme/api',
    })
    assert.deepEqual(
      render.parseAction({ action: 'remove-note', repo: 'acme/api', note: 'm-3f9a1c20' }),
      { kind: 'remove-note', repo: 'acme/api', id: 'm-3f9a1c20' },
    )
    for (const data of [
      { action: 'add-note' },
      { action: 'add-note', repo: '../x' },
      { action: 'add-note', repo: 'acme/api/extra' },
      { action: 'remove-note', repo: 'acme/api' },
      { action: 'remove-note', repo: 'acme/api', note: 'm-3F9A1C20' },
      { action: 'remove-note', repo: 'acme/api', note: 'm-3f9a1c2' },
      { action: 'remove-note', repo: 'acme/api', note: 'm-3f9a1c200' },
      { action: 'remove-note', repo: 'acme/api', note: 'F1' },
      { action: 'remove-note', note: 'm-3f9a1c20' },
    ]) {
      assert.equal(render.parseAction(data), null, JSON.stringify(data))
    }
  })

  it('asks the two memory endpoints with exactly the keys the service takes', () => {
    const add = render.actionRequest({
      kind: 'add-note',
      repo: 'acme/api',
      text: 'Retries are on purpose',
    })
    assert.equal(add.path, '/api/memory/remember')
    assert.deepEqual(JSON.parse(add.body), {
      repository: 'acme/api',
      text: 'Retries are on purpose',
    })
    const remove = render.actionRequest({ kind: 'remove-note', repo: 'acme/api', id: 'm-3f9a1c20' })
    assert.equal(remove.path, '/api/memory/remove')
    assert.deepEqual(JSON.parse(remove.body), { id: 'm-3f9a1c20' })
  })

  it('asks for confirmation to remove a note, showing its text and what follows', () => {
    const doc = {
      repository: 'acme/api',
      notes: [{ id: 'm-3f9a1c20', fact: 'SQL migrations are applied by hand' }],
    }
    const view = render.confirmView(
      { kind: 'remove-note', repo: 'acme/api', id: 'm-3f9a1c20' },
      doc,
    )
    assert.equal(view.title, 'Remove this note?')
    assert.ok(
      view.text.includes(
        'Reviews are no longer told it, and any finding it set aside holds again.',
      ),
    )
    assert.deepEqual(view.facts[0], ['Note', 'SQL migrations are applied by hand'])
    assert.equal(view.confirm, 'Remove note')
    // a note that is not on the screen any more is still named by its id
    const gone = render.confirmView(
      { kind: 'remove-note', repo: 'acme/api', id: 'm-3f9a1c20' },
      null,
    )
    assert.ok(gone.text.includes('m-3f9a1c20'))
    assert.equal(
      gone.facts.some((row) => row[0] === 'Note'),
      false,
    )
  })

  it('words the command answers for a kept note and a removed one, and shows a refusal whole', () => {
    const answer = (kind: string, message: string, ok = true): string =>
      render.actionOutcome(ok ? 200 : 422, { ok, result: ok ? 'done' : 'failed', message }, kind)
        .say
    assert.equal(
      answer(
        'add-note',
        'noted m-3f9a1c20 for acme/api; the next review of a pull request in it is told about it',
      ),
      'Kept note m-3f9a1c20. The next review of a pull request in acme/api is told it.',
    )
    assert.equal(
      answer(
        'remove-note',
        'removed m-3f9a1c20 from acme/api; profile/log.md keeps a line with its text',
      ),
      'Removed note m-3f9a1c20. Reviews are no longer told it, and what it set aside holds again.',
    )
    const refusal = 'a note holds up to 500 characters'
    assert.equal(answer('add-note', refusal, false), `Could not do that: ${refusal}`)
  })
})

describe('the page script', () => {
  const app = readFileSync(join(FOLDER, 'app.js'), 'utf8')

  it('keeps the typed note across a redraw, clears it only when the note was kept, and reads the field when the button is pressed', () => {
    assert.match(app, /if \(action\.kind === 'add-note' && outcome\.ok\) noteDraft = ''/)
    assert.match(app, /memoryRepoView\(doc, now, \{ noteDraft \}\)/)
    assert.match(app, /document\.getElementById\('note-text'\)/)
  })

  it('opens the remember dialog with an empty reason, never one made from the finding', () => {
    assert.match(app, /reasonField\.value = ''/)
    assert.equal(/reasonField\.value = (view|finding|action)\b/.test(app), false)
  })

  it('asks first for every button but the add button: the only action run straight from a button is the add', () => {
    const body = /function askFor\(button\) \{[\s\S]*?\n\}/.exec(app)?.[0] ?? ''
    assert.ok(body.length > 0)
    assert.equal(body.split('perform(').length - 1, 1, 'one direct run, for the add button')
    assert.match(body, /action\.kind === 'add-note'/)
    assert.match(body, /else ask\(action, button\.dataset\.key\)/)
  })
})
