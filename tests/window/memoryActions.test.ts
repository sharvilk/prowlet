// What the window asks and says when the owner keeps a note, removes one, or dismisses a finding and keeps the reason as a
// note: the buttons' data, the dialogs' words, the requests and the sentences shown. Pure functions from render.js.

import assert from 'node:assert/strict'
import { join } from 'node:path'
import { before, describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'

import { REASON_MAX as CORE_REASON_MAX } from '../../src/core/findingDismissals.js'
import { NOTE_MAX_CHARS } from '../../src/core/memory.js'

const FOLDER = join(import.meta.dirname, '..', '..', '..', 'src', 'window')
const HEAD = 'a'.repeat(40)
const REF = '0123abcd'

type View = {
  title: string
  text: string
  facts: [string, string][]
  confirm: string
  reason?: { max: number }
}
type Action = Record<string, unknown>
type Render = {
  parseAction(data: unknown): Action | null
  actionRequest(action: unknown): { path: string; body: string }
  confirmView(action: unknown, doc?: unknown): View
  outcomeKind(action: unknown): string
  actionOutcome(
    status: number,
    body: unknown,
    kind: string,
    reason?: string,
  ): { say: string; ok?: boolean; warning?: boolean }
  noticeLifetime(outcome: unknown): number | null
  checkAnswers(
    view: unknown,
    typed: { reason?: string; include?: boolean },
  ): { ok: boolean; say?: string; reason?: string }
  countWords(length: number, max: number): string
  NOTE_MAX: number
  REASON_MAX: number
  ACTION_PENDING: string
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
    assert.deepEqual(view.reason, { max: 300 })
    assert.equal(view.confirm, 'Dismiss and remember')
    assert.equal(view.text.includes('security'), false)
  })

  it('says before the click that a note can never set a security finding aside', () => {
    const view = render.confirmView(
      render.parseAction(REMEMBER),
      pullDoc(finding({ security: true })),
    )
    assert.equal(
      view.text,
      'This is a security finding. The dismissal works as usual, and your reason is kept as a note that every later review of acme/api is told. A note never sets a security finding aside.',
    )
    assert.equal(view.text.includes('may set similar findings aside'), false)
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
        'the reason is longer than 300 characters, so it would be cut; shorten it to keep it as a note',
        false,
      ),
      'Could not do that: the reason is longer than 300 characters, so it would be cut; shorten it to keep it as a note',
    )
  })
})

describe('a dismissal that worked while its note was not kept', () => {
  const half =
    'the finding was dismissed, but the note was not kept: acme/api already has 50 notes; remove one first with prowlet memory remove <id>'
  const outcome = (
    ...args: Parameters<Render['actionOutcome']>
  ): ReturnType<Render['actionOutcome']> => render.actionOutcome(...args)

  it('says the finding is dismissed first, never "Could not do that", in the page words and not the terminal ones', () => {
    const got = outcome(
      422,
      { ok: false, result: 'failed', message: half },
      'remember-finding',
      'Bounded by the caller',
    )
    assert.equal(
      got.say,
      'The finding is dismissed. Its note was not kept: acme/api already has 50 notes; remove one first with Remove note on the repository\'s Memory page. Your reason, to keep yourself: "Bounded by the caller"',
    )
    assert.equal(got.say.includes('prowlet memory'), false)
  })

  it('is a warning: neither an error nor a success, and it stays until the next action', () => {
    const got = outcome(422, { ok: false, result: 'failed', message: half }, 'remember-finding')
    assert.equal(got.ok, true, 'the dismissal worked')
    assert.equal(got.warning, true)
    assert.equal(render.noticeLifetime(got), null)
    const plain = outcome(
      200,
      { ok: true, result: 'done', message: 'noted m-3f9a1c20 for acme/api;' },
      'remember-finding',
    )
    assert.equal(plain.warning, undefined)
    assert.equal(render.noticeLifetime(plain), 15000)
  })

  it('keeps the sentence when there is no reason to repeat, and ends the command text with a full stop', () => {
    const got = outcome(
      422,
      {
        ok: false,
        result: 'failed',
        message:
          'the finding was dismissed, but the note was not kept: the reason cannot be kept as a note',
      },
      'remember-finding',
    )
    assert.equal(
      got.say,
      'The finding is dismissed. Its note was not kept: the reason cannot be kept as a note.',
    )
  })
})

describe('the limits the page shows', () => {
  it('are the limits the core keeps', () => {
    assert.equal(render.NOTE_MAX, NOTE_MAX_CHARS)
    assert.equal(render.REASON_MAX, CORE_REASON_MAX)
  })
})

describe('the reason of a dismissal', () => {
  const view = (): View => render.confirmView(render.parseAction(REMEMBER), pullDoc(finding()))
  const plainView = (): View =>
    render.confirmView(render.parseAction({ ...REMEMBER, remember: undefined }), pullDoc(finding()))

  it('is refused, saying its length and the limit, when it is over 300 characters, in both dialogs', () => {
    for (const v of [view(), plainView()]) {
      const refused = render.checkAnswers(v, { reason: 'x'.repeat(301) })
      assert.equal(refused.ok, false)
      assert.match(refused.say ?? '', /The reason is 301 characters and the limit is 300/)
      assert.match(refused.say ?? '', /Shorten it by 1/)
      assert.match(refused.say ?? '', /nothing was dismissed/)
      assert.equal(refused.reason, undefined, 'nothing is cut')
      assert.equal(render.checkAnswers(v, { reason: 'x'.repeat(300) }).ok, true)
    }
  })

  it('counts characters as the command does: an emoji is one, and the text is trimmed first', () => {
    const v = view()
    assert.equal(render.checkAnswers(v, { reason: `  ${'\u{1F600}'.repeat(300)}  ` }).ok, true)
    const over = render.checkAnswers(v, { reason: '\u{1F600}'.repeat(302) })
    assert.match(over.say ?? '', /302 characters/)
  })

  it('shows the count in words, and when it is over, by how many', () => {
    assert.equal(render.countWords(5, 500), '5 of 500 characters')
    assert.equal(render.countWords(500, 500), '500 of 500 characters')
    assert.equal(render.countWords(501, 500), '501 of 500 characters: 1 too many')
  })
})

describe("the command's instructions to type a command, in the window's words", () => {
  it('names what to press where the terminal sentence names a command', () => {
    const answer = (kind: string, message: string): string =>
      render.actionOutcome(422, { ok: false, result: 'failed', message }, kind).say
    assert.equal(
      answer(
        'add-note',
        'acme/api already has 50 notes; remove one first with prowlet memory remove <id>',
      ),
      "Could not do that: acme/api already has 50 notes; remove one first with Remove note on the repository's Memory page",
    )
    assert.equal(
      answer('remove-note', 'no note m-3f9a1c20; see prowlet memory <owner/repo>'),
      'Could not do that: there is no note m-3f9a1c20 any more; the Memory page lists the notes there are',
    )
    assert.equal(
      answer(
        'remove-note',
        'no note m-3f9a1c20; see prowlet memory <owner/repo> (could not be read: acme__old.md)',
      ),
      'Could not do that: there is no note m-3f9a1c20 any more; the Memory page lists the notes there are (could not be read: acme__old.md)',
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
        'Reviews are no longer told it, and any finding it set aside holds again from the next review.',
      ),
    )
    assert.deepEqual(view.facts[0], ['Note', 'SQL migrations are applied by hand'])
    assert.deepEqual(view.facts[1], [
      'On this Mac',
      "Its text stays in PRowlet's notes log on this Mac",
    ])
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
      'Removed note m-3f9a1c20. Reviews are no longer told it, and what it set aside holds again from the next review.',
    )
    const refusal = 'a note holds up to 500 characters'
    assert.equal(answer('add-note', refusal, false), `Could not do that: ${refusal}`)
  })

  it('says repository, not pull request, when adding a note for a repository PRowlet does not know', () => {
    assert.equal(
      render.actionOutcome(404, { error: 'not found' }, 'add-note').say,
      'PRowlet has no record of this repository.',
    )
    assert.equal(
      render.actionOutcome(404, { error: 'not found' }, 'review-again').say,
      'PRowlet has no record of this pull request.',
    )
  })
})

describe('Remember this: what the page says about the review it asked for and about a stopped service', () => {
  const kept = 'noted m-3f9a1c20 for acme/api; see: prowlet memory acme/api'
  const refused = '; no review could be queued (acme/api is not on the allow-list)'
  it('says when no new review could be queued, after the kept note', () => {
    const said = render.actionOutcome(
      200,
      { ok: true, result: 'done', message: `${kept}${refused}` },
      'remember-finding',
    ).say
    assert.equal(
      said,
      'The finding is dismissed and your reason is kept as note m-3f9a1c20 for acme/api. Every later review of it is told the note. No new review could be queued (acme/api is not on the allow-list); ask for one with Review again on the pull request.',
    )
  })
  it('says it beside a note that was not kept too, and says nothing when a review was queued', () => {
    const half = `the finding was dismissed, but the note was not kept: acme/api already has 50 notes.${refused}`
    const said = render.actionOutcome(
      200,
      { ok: true, result: 'done', message: half },
      'remember-finding',
      'why',
    ).say
    assert.ok(said.startsWith('The finding is dismissed. Its note was not kept: '), said)
    assert.ok(
      said.includes('No new review could be queued (acme/api is not on the allow-list)'),
      said,
    )
    assert.ok(said.endsWith('Your reason, to keep yourself: "why"'), said)
    const queued = render.actionOutcome(
      200,
      { ok: true, result: 'done', message: kept },
      'remember-finding',
    ).say
    assert.ok(!queued.includes('No new review'), queued)
  })
  it('does not promise the note when the service stopped before an answer', () => {
    const said = render.actionOutcome(0, null, 'remember-finding').say
    assert.ok(!said.includes('the change shows once it is done'), said)
    assert.match(said, /whether the note was kept shows on the repository's Memory page/)
    assert.equal(render.actionOutcome(0, null, 'dismiss').say, render.ACTION_PENDING)
  })
})
