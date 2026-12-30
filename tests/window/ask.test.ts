// The Ask tab's decisions and drawing: what it sends, what it keeps of a typed question, what each refusal and each end
// says, which addresses a source may open, and that nothing from an answer is ever more than text.

import assert from 'node:assert/strict'
import { join } from 'node:path'
import { before, describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'

import { askFailureSentence } from '../../src/core/askFailures.js'
import { noteSentence } from '../../src/core/askNotes.js'
import type { AnswerNote } from '../../src/core/askNotes.js'

const FOLDER = join(import.meta.dirname, '..', '..', '..', 'src', 'window')
const NOW = Date.parse('2026-11-25T21:00:00Z')
const HEAD = 'b7d4e90'.padEnd(40, '0')
const NEWER = 'c0ffee1'.padEnd(40, '0')

type Node = { tag: string; attrs: Record<string, unknown>; children: (Node | string)[] }
type Turn = Record<string, unknown> & { id: number }
type State = {
  turns: Turn[]
  loaded: boolean
  before: number | null
  more: boolean
  running: boolean
  draft: string
  sending: boolean
  refusal: string | null
  refusalEnds: string | null
  unsure: { question: string; after: number | null; at: number } | null
  cancelling: number | null
  pollError: string | null
  awaiting: number[]
}
type Reply = { turns: Turn[]; running: boolean; more: boolean; before: number | null }
type Said = { signedOut: boolean; say: string | null }
type Ask = {
  STARTERS: string[]
  newAskState(): State
  askApiPath(repo: string, number: number, before?: number | null): string
  askRequest(repo: string, number: number, question: string): { path: string; body: string }
  cancelRequest(repo: string, number: number, turn: unknown): { path: string; body: string }
  readAskReply(body: unknown): Reply | null
  mergeTurns(state: State, reply: Reply, options?: { earlier?: boolean }): State
  announcements(state: State, turns: Turn[]): { say: string[]; awaiting: number[] }
  canSend(state: State): boolean
  askSent(state: State, sent: string, turn: number): State
  askRefused(state: State, say: string | null, ends?: string | null): State
  settleSend(state: State, reply: Reply): State
  leaveAsk(state: State): unknown
  takeAsk(left: unknown): State
  overWords(draft: string): string | null
  askAgainDraft(draft: string, question: string): string
  askRefusal(status: number, body: unknown): Said
  cancelRefusal(status: number): Said
  githubFileUrl(repo: string, sha: string, path: string, line: number): string | null
  githubCommentUrl(repo: string, number: number, url: unknown): string | null
  findingCardIndex(cards: unknown[], source: unknown): number
  noteWords(note: unknown): string | null
  spentWords(turn: unknown): string
  costLine(turns: unknown[]): string
  askNotices(doc: unknown): string[]
  askPanel(doc: unknown, now: number, state?: State): Node
}
type Render = {
  safeHref(text: string): boolean
  setConnectionLost(lost: boolean): boolean
  setServiceRunning(running: boolean): boolean
  setShownZone(zone: string): boolean
}

let ask: Ask
let render: Render
before(async () => {
  ask = (await import(pathToFileURL(join(FOLDER, 'ask.js')).href)) as Ask
  render = (await import(pathToFileURL(join(FOLDER, 'render.js')).href)) as Render
})

const turn = (id: number, over: Record<string, unknown> = {}): Turn => ({
  id,
  state: 'answered',
  question: `Question ${id}?`,
  answer: `Answer ${id}.`,
  sources: null,
  cost_usd: 0.12,
  seconds: 6,
  notes: [],
  asked_at: '2026-11-25T20:59:00.000Z',
  head_sha: HEAD,
  stage: null,
  asked_from: 'window',
  failure_sentence: null,
  ...over,
})

const doc = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  repo: 'acme/api',
  number: 412,
  detail: { headSha: HEAD },
  story: { head: HEAD, ended: null, canReview: true },
  ...over,
})

const loaded = (turns: Turn[], over: Partial<State> = {}): State => ({
  ...ask.newAskState(),
  loaded: true,
  turns,
  ...over,
})

const reply = (turns: Turn[], over: Partial<Reply> = {}): Reply => ({
  turns,
  running: false,
  more: false,
  before: turns[0]?.id ?? null,
  ...over,
})

const walk = (node: Node | string, out: Node[] = []): Node[] => {
  if (typeof node === 'string') return out
  out.push(node)
  for (const child of node.children) walk(child, out)
  return out
}
const textOf = (node: Node | string): string =>
  typeof node === 'string' ? node : node.children.map(textOf).join('')
const draw = (state: State, over: Record<string, unknown> = {}): Node =>
  ask.askPanel(doc(over), NOW, state)
const find = (node: Node, test: (n: Node) => boolean): Node[] => walk(node).filter(test)
const asks = (node: Node): string[] =>
  find(node, (n) => typeof n.attrs['data-ask'] === 'string').map((n) => String(n.attrs['data-ask']))

describe('what the Ask tab sends', () => {
  it('builds the three routes from the pull request, the cursor and the question', () => {
    assert.equal(ask.askApiPath('acme/api', 7), '/api/ask/acme/api/7')
    assert.equal(ask.askApiPath('acme/api', 7, 12), '/api/ask/acme/api/7?before=12')
    assert.deepEqual(ask.askRequest('acme/api', 7, 'Why?'), {
      path: '/api/ask/acme/api/7',
      body: '{"question":"Why?"}',
    })
  })

  it('names the turn it shows when it cancels, so a later question is left alone', () => {
    assert.deepEqual(ask.cancelRequest('acme/api', 7, 17), {
      path: '/api/ask/acme/api/7/cancel',
      body: '{"turn":17}',
    })
    assert.equal(ask.cancelRequest('acme/api', 7, undefined).body, '{}')
  })
})

describe('a typed question', () => {
  it('is sent only when there is text and nothing is pending or being sent', () => {
    assert.equal(ask.canSend(loaded([], { draft: 'Why?' })), true)
    assert.equal(ask.canSend(loaded([], { draft: '  \n ' })), false)
    assert.equal(ask.canSend(loaded([], { draft: 'Why?', sending: true })), false)
    assert.equal(ask.canSend(loaded([], { draft: 'Why?', running: true })), false)
    assert.equal(ask.canSend(loaded([turn(1, { state: 'asked' })], { draft: 'Why?' })), false)
    assert.equal(ask.canSend(loaded([], { draft: 'x'.repeat(4000) })), true)
    assert.equal(ask.canSend(loaded([], { draft: 'x'.repeat(4001) })), false)
  })

  it('leaves the box only once the service has taken it, and text typed meanwhile stays', () => {
    const sent = ask.askSent(loaded([], { draft: 'Why?', sending: true }), 'Why?', 5)
    assert.equal(sent.draft, '')
    assert.equal(sent.running, true)
    assert.deepEqual(sent.awaiting, [5])
    assert.equal(ask.askSent(loaded([], { draft: 'And now?' }), 'Why?', 5).draft, 'And now?')
    assert.equal(ask.askRefused(loaded([], { draft: 'Why?' }), 'No.').draft, 'Why?')
  })

  it('is put back by Ask again without losing what is already typed', () => {
    assert.equal(ask.askAgainDraft('', 'Why?'), 'Why?')
    assert.equal(ask.askAgainDraft('Why?', 'Why?'), 'Why?')
    assert.equal(ask.askAgainDraft('Half a thought', 'Why?'), 'Half a thought\nWhy?')
    assert.equal(ask.askAgainDraft('Half a thought\nWhy?', 'Why?'), 'Half a thought\nWhy?')
  })
})

describe('a send that got no answer', () => {
  const lost = (over: Partial<State> = {}): State =>
    loaded([turn(3)], {
      draft: 'Why?\r\n',
      sending: true,
      unsure: { question: 'Why?\r\n', after: 3, at: NOW },
      ...over,
    })

  it('was taken when a newer turn carries the question: the box is cleared and nothing refused', () => {
    const settled = ask.settleSend(lost(), reply([turn(3), turn(4, { question: 'Why?' })]))
    assert.deepEqual(
      [settled.draft, settled.refusal, settled.sending, settled.unsure, settled.awaiting],
      ['', null, false, null, [4]],
    )
    const redacted = turn(4, { question: 'Is REDACTED-token safe?' })
    assert.equal(ask.settleSend(lost(), reply([redacted])).draft, '')
  })

  it('was not sent when only an older turn says the same: the text stays', () => {
    const settled = ask.settleSend(lost(), reply([turn(3, { question: 'Why?' })]))
    assert.match(settled.refusal ?? '', /was not sent.*still in the box/)
    assert.deepEqual([settled.draft, settled.sending], ['Why?\r\n', false])
    // stored a moment later: the next read finds it, and the box is not sent a second time
    const later = ask.settleSend(settled, reply([turn(3), turn(4, { question: 'Why?' })]))
    assert.deepEqual([later.draft, later.refusal, later.unsure], ['', null, null])
    const typedPast = lost({ sending: false, refusal: null })
    assert.equal(ask.settleSend(typedPast, reply([turn(3)])).refusal, null)
  })

  it('leaves a state with nothing to settle alone', () => {
    const state = loaded([turn(3)], { draft: 'next' })
    assert.equal(ask.settleSend(state, reply([turn(3)])), state)
  })
})

describe('a conversation handed to the page that replaces this one', () => {
  it('keeps a send that got no answer unsettled, so a later read still clears the box', () => {
    const before = loaded([turn(3)], {
      draft: 'Why?',
      refusal: 'It may have been taken.',
      refusalEnds: 'idle',
      unsure: { question: 'Why?', after: 3, at: NOW },
    })
    const after = ask.takeAsk(JSON.parse(JSON.stringify(ask.leaveAsk(before))))
    assert.deepEqual(
      [after.draft, after.refusal, after.refusalEnds, after.unsure],
      [before.draft, before.refusal, before.refusalEnds, before.unsure],
    )
    assert.deepEqual([after.sending, after.turns, after.loaded], [false, [], false])
    const settled = ask.settleSend(after, reply([turn(4, { question: 'Why?' })]))
    assert.deepEqual([settled.draft, settled.unsure], ['', null])
  })

  it('leaves nothing of a conversation with nothing typed and nothing open', () => {
    assert.equal(ask.leaveAsk(loaded([turn(3)], { draft: ' \n' })), null)
    assert.notEqual(ask.leaveAsk(loaded([], { draft: 'Why?' })), null)
  })

  it('takes a part of another shape as in a new conversation', () => {
    for (const odd of [{}, [], { draft: 4, refusal: {}, refusalEnds: 1, unsure: 'x' }])
      assert.deepEqual(ask.takeAsk(odd), ask.newAskState())
    for (const unsure of [{}, { question: 'Why?' }, { question: 'Why?', after: 'x', at: 1 }])
      assert.equal(ask.takeAsk({ draft: 'Why?', unsure }).unsure, null)
    assert.equal(ask.takeAsk({ draft: 'Why?', refusalEnds: 'idle' }).refusalEnds, null)
  })
})

describe('a question put in the box', () => {
  it('is not added twice, one of several lines neither', () => {
    const lines = 'First line\nsecond line'
    assert.equal(ask.askAgainDraft(lines, lines), lines)
    assert.equal(ask.askAgainDraft('typed', lines), `typed\n${lines}`)
    assert.equal(ask.askAgainDraft(`typed\n${lines}`, lines), `typed\n${lines}`)
    assert.equal(ask.askAgainDraft('What is it now?', 'What is it'), 'What is it now?\nWhat is it')
  })
})

describe('a refused question', () => {
  it('has a sentence for each refusal, and the daily limit speaks for itself', () => {
    const say = (status: number, error: string): string =>
      ask.askRefusal(status, { error }).say ?? ''
    assert.match(say(409, 'an ask is already running'), /already being answered.*still in the box/)
    assert.match(say(422, 'this repository is not on the allow-list'), /allow-list/)
    assert.match(
      say(
        422,
        'PRowlet has not reviewed this pull request yet, so there is nothing to answer from',
      ),
      /has not reviewed this pull request yet/,
    )
    assert.match(
      say(429, 'the daily question limit is reached'),
      /^The daily question limit is reached\. Ask again tomorrow, .*still in the box\.$/,
    )
    assert.match(say(404, 'not found'), /does not know this pull request/)
    assert.match(say(400, 'bad request'), /could not take that question/)
    assert.match(say(0, ''), /did not answer/)
    assert.match(say(500, 'x'), /could not take the question/)
    assert.deepEqual(ask.askRefusal(403, null), { signedOut: true, say: null })
  })

  it('says what a cancel could not do', () => {
    assert.equal(ask.cancelRefusal(200).say, null)
    assert.match(ask.cancelRefusal(404).say ?? '', /nothing to cancel/)
    assert.match(ask.cancelRefusal(400).say ?? '', /could not cancel/)
    assert.equal(ask.cancelRefusal(403).signedOut, true)
  })

  it('goes when it stops being true', () => {
    const pending = reply([turn(4, { state: 'running' })], { running: true })
    const idle = reply([turn(4)])
    const after = (ends: string | null, ...reads: Reply[]): (string | null)[] => {
      let state = ask.askRefused(loaded([]), 'No.', ends)
      return reads.map((read) => (state = ask.mergeTurns(state, read)).refusal)
    }
    assert.deepEqual(after('idle', pending, idle), ['No.', null])
    assert.deepEqual(after('next-read', idle, idle), ['No.', null])
    // busy about another pull request: this one's reads never show it, so they cannot end it
    assert.deepEqual(after('pending', idle, idle), ['No.', 'No.'])
    assert.deepEqual(after('pending', pending, idle), ['No.', null])
    assert.deepEqual(after(null, pending, idle), ['No.', 'No.'])
  })
})

describe('reading the conversation', () => {
  it('keeps only turns it can draw', () => {
    assert.equal(ask.readAskReply(null), null)
    assert.equal(ask.readAskReply({}), null)
    const read = ask.readAskReply({
      turns: [turn(1), { id: 'x' }, null, turn(2, { state: 'odd' })],
      running: false,
      truncated: true,
      before: 1,
    })
    assert.deepEqual(
      read?.turns.map((t) => t.id),
      [1],
    )
    assert.equal(read?.more, true)
  })

  it('puts earlier questions above and keeps them when the newest page is read again', () => {
    let state = ask.mergeTurns(ask.newAskState(), reply([turn(13), turn(14)], { more: true }))
    state = ask.mergeTurns(state, reply([turn(1), turn(2)]), { earlier: true })
    assert.deepEqual(
      state.turns.map((t) => t.id),
      [1, 2, 13, 14],
    )
    assert.equal(state.more, false)
    state = ask.mergeTurns(state, reply([turn(14), turn(15)], { more: true }))
    assert.deepEqual(
      state.turns.map((t) => t.id),
      [1, 2, 13, 14, 15],
    )
    assert.equal(state.more, false)
  })

  it('drops the older ones when more arrived than a page holds, so no gap is hidden', () => {
    const state = ask.mergeTurns(loaded([turn(1)]), reply([turn(30)], { more: true }))
    assert.deepEqual(
      state.turns.map((t) => t.id),
      [30],
    )
    assert.equal(state.more, true)
    assert.equal(state.before, 30)
  })

  it('announces an answer once, when it is complete, and not old ones', () => {
    let state = ask.mergeTurns(ask.newAskState(), reply([turn(1)]))
    assert.deepEqual(ask.announcements(ask.newAskState(), [turn(1)]).say, [])
    const running = [turn(1), turn(2, { state: 'running', answer: 'Half' })]
    assert.deepEqual(ask.announcements(state, running).say, [])
    state = ask.mergeTurns(state, reply(running, { running: true }))
    const done = [turn(1), turn(2)]
    const limited = turn(2, {
      state: 'failed',
      failure: 'usage_limit',
      failure_sentence: "Claude's usage limit is reached; try again after 2026-12-26 15:00.",
      notes: [{ kind: 'limit_lifts', lifts_at: '2026-12-26T15:00:00.000Z' }],
    })
    const heard = ask.announcements(state, [turn(1), limited]).say[0] ?? ''
    assert.match(heard, /try again after .*[AP]M/, 'the window\u2019s own form of the time')
    assert.deepEqual(ask.announcements(state, done).say, ['PRowlet answered: Answer 2.'])
    state = ask.mergeTurns(state, reply(done))
    assert.deepEqual(ask.announcements(state, done).say, [])
  })

  it('announces an answer that finished before the page first saw it pending', () => {
    const state = ask.askSent(loaded([]), '', 9)
    assert.deepEqual(ask.announcements(state, [turn(9)]).say, ['PRowlet answered: Answer 9.'])
    assert.deepEqual(ask.announcements(state, []).awaiting, [9])
  })
})

describe('where a source may go', () => {
  it('builds a file address at the commit, each part encoded', () => {
    const url = ask.githubFileUrl('acme/api', HEAD, 'src/my file#1.ts', 3)
    assert.equal(url, `https://github.com/acme/api/blob/${HEAD}/src/my%20file%231.ts#L3`)
    assert.equal(render.safeHref(url ?? ''), true)
    for (const path of ['../x', '/etc/passwd', 'a//b', './a'])
      assert.equal(ask.githubFileUrl('acme/api', HEAD, path, 1), null, path)
    assert.equal(ask.githubFileUrl('acme/api', 'main', 'a.ts', 1), null)
    assert.equal(ask.githubFileUrl('acme/..', HEAD, 'a.ts', 1), null)
  })

  it('opens a comment only on this pull request on github.com', () => {
    const url = 'https://github.com/Acme/API/pull/412#issuecomment-7'
    assert.equal(
      ask.githubCommentUrl('acme/api', 412, url),
      'https://github.com/acme/api/pull/412#issuecomment-7',
    )
    for (const bad of [
      'https://evil.example/acme/api/pull/412#issuecomment-7',
      'https://github.com/acme/api/pull/4120#issuecomment-7',
      'https://github.com/acme/other/pull/412#issuecomment-7',
      'https://github.com/acme/api/pull/412#issuecomment-7/../../x',
      'javascript:alert(1)',
      null,
    ])
      assert.equal(ask.githubCommentUrl('acme/api', 412, bad), null, String(bad))
  })

  it('lets the page carry no other GitHub address', () => {
    assert.equal(render.safeHref('https://github.com/acme/api/pull/1#discussion_r5'), true)
    for (const href of [
      'https://github.com/acme/api/blob/main/a.ts',
      `https://github.com/acme/api/blob/${HEAD}/../a.ts`,
      `https://github.com/acme/api/blob/${HEAD}/a.ts?x=1`,
      'https://github.com/acme/api/settings',
      'https://github.com/acme/api/pull/1#frag',
    ])
      assert.equal(render.safeHref(href), false, href)
  })

  it('finds the card a finding source means: by title, then number, then file', () => {
    const cards = [
      { id: 'F1', title: 'The retry never stops', where: 'src/retry.ts:42' },
      { id: null, title: 'A *bare* name', where: 'src/other.ts:2' },
    ]
    const source = (over: Record<string, unknown>): unknown => ({
      kind: 'finding',
      id: 'F9',
      title: '',
      file: 'src/none.ts',
      numbered: false,
      ...over,
    })
    assert.equal(ask.findingCardIndex(cards, source({ title: 'A \\*bare\\* name' })), 1)
    assert.equal(ask.findingCardIndex(cards, source({ id: 'F1', numbered: true })), 0)
    assert.equal(ask.findingCardIndex(cards, source({ file: 'src/other.ts' })), 1)
    assert.equal(ask.findingCardIndex(cards, source({})), -1)
  })
})

describe('the words of the tab', () => {
  it('says the same of an answer as the command does', () => {
    const notes: AnswerNote[] = [
      { kind: 'sources_dropped', count: 1 },
      { kind: 'sources_dropped', count: 3 },
      { kind: 'no_source' },
      { kind: 'answer_cut' },
      { kind: 'left_out' },
    ]
    for (const note of notes) assert.equal(ask.noteWords(note), noteSentence(note))
    assert.equal(ask.noteWords({ kind: 'something_new' }), null)
  })

  it('shows what was spent, never a zero for a cost nobody reported', () => {
    assert.equal(ask.spentWords(turn(1)), '$0.12 · 6 s')
    assert.equal(
      ask.spentWords(turn(1, { cost_usd: null, seconds: 75 })),
      'cost not reported · 1 min 15 s',
    )
    assert.match(
      ask.costLine([turn(1), turn(2, { cost_usd: null })]),
      /last answer cost \$0\.12\.$/,
    )
    assert.doesNotMatch(ask.costLine([]), /last answer/)
  })

  it('says a pull request is closed or has moved on, from the page’s own data', () => {
    assert.deepEqual(ask.askNotices(doc()), [])
    assert.deepEqual(ask.askNotices(doc({ story: { head: NEWER, ended: 'closed' } })), [
      'This pull request is closed.',
      `There are new commits since PRowlet's review: answers are about commit ${HEAD.slice(0, 7)}.`,
    ])
    assert.deepEqual(ask.askNotices(doc({ story: { head: HEAD, ended: 'merged' } })), [
      'This pull request is merged.',
    ])
  })
})

describe('the panel', () => {
  it('has no input without a review, says one must exist and offers it', () => {
    const node = draw(loaded([]), { detail: null })
    assert.equal(find(node, (n) => n.tag === 'textarea').length, 0)
    assert.match(textOf(node), /A review must exist before you can ask/)
    assert.equal(find(node, (n) => n.attrs['data-action'] === 'review-again').length, 1)
    const busy = draw(loaded([]), { detail: null, story: { canReview: false } })
    assert.equal(find(busy, (n) => n.attrs['data-action'] === 'review-again').length, 0)
  })

  it('offers three starters on an empty tab and a named input', () => {
    const node = draw(loaded([]))
    assert.deepEqual(
      asks(node).filter((a) => a.startsWith('starter')),
      ['starter:0', 'starter:1', 'starter:2'],
    )
    for (const words of ask.STARTERS) assert.ok(textOf(node).includes(words))
    const input = find(node, (n) => n.tag === 'textarea')[0]
    assert.equal(input?.attrs['aria-label'], 'Ask about this pull request')
    const log = find(node, (n) => n.attrs['role'] === 'log')[0]
    assert.equal(log?.attrs['aria-live'], 'off')
    // it grows with the page, so it is not a stop on the way through it
    assert.equal(log?.attrs['tabindex'], '-1')
  })

  it('shows a day line, the question, the answer and what it cost, oldest first', () => {
    const state = loaded([
      turn(1, { asked_at: '2026-11-20T10:00:00.000Z' }),
      turn(2, { asked_from: 'terminal' }),
    ])
    const text = textOf(draw(state))
    assert.ok(text.indexOf('Question 1?') < text.indexOf('Question 2?'))
    assert.ok(text.includes('Today'))
    assert.ok(text.includes('Nov 20, 2026'))
    assert.ok(text.includes('asked in the terminal'))
    assert.ok(text.includes('$0.12 · 6 s'))
    assert.equal(asks(draw(state)).includes('earlier'), false)
    assert.ok(asks(draw({ ...state, more: true })).includes('earlier'))
  })

  it('shows the stage, the counter and Cancel only while pending, and that a cancel was taken', () => {
    const state = loaded([turn(3, { state: 'running', stage: 'reading', answer: null })], {
      running: true,
      draft: 'next',
    })
    const node = draw(state)
    assert.match(textOf(node), /Claude is reading · 1 min 0 s/)
    assert.ok(asks(node).includes('cancel:3'))
    const off = (n: Node, name: string): unknown =>
      find(n, (e) => e.attrs['data-ask'] === name)[0]?.attrs['aria-disabled']
    assert.equal(off(node, 'send'), 'true')
    assert.equal(off(node, 'cancel:3'), 'false')
    const pressed = draw({ ...state, cancelling: 3 })
    assert.equal(off(pressed, 'cancel:3'), 'true')
    assert.ok(textOf(pressed).includes('Cancelling...'))
    assert.equal(
      asks(draw(loaded([turn(3)]))).some((a) => a.startsWith('cancel')),
      false,
    )
  })

  it('says when a usage limit lifts as the window says times, with the day when it is not today', () => {
    const said = (lifts: string): string =>
      textOf(
        draw(
          loaded([
            turn(4, {
              state: 'failed',
              answer: null,
              failure: 'usage_limit',
              failure_sentence: "Claude's usage limit is reached; try again after 14:00.",
              notes: [{ kind: 'limit_lifts', lifts_at: lifts }],
            }),
          ]),
        ),
      )
    render.setShownZone('UTC')
    const words = (when: string): string => askFailureSentence('usage_limit', { resetAt: when })
    assert.ok(said('2026-11-25T23:05:00.000Z').includes(words('11:05 PM')))
    assert.match(said('2026-11-26T15:05:00.000Z'), /try again after Nov 26, 2026, 3:05 PM\./)
  })

  it('claims nothing is under way once PRowlet is out of reach, stopped, or unread', () => {
    const state = loaded([turn(3, { state: 'running', stage: 'reading', answer: null })], {
      running: true,
    })
    const said = (s: State): [string, boolean] => {
      const node = draw(s)
      const stage = find(node, (n) => n.attrs['class'] === 'ask-stage')[0] as Node
      return [textOf(stage.children[0] as Node), asks(node).includes('cancel:3')]
    }
    assert.deepEqual(said(state), ['Claude is reading · 1 min 0 s', true])
    render.setConnectionLost(true)
    try {
      assert.deepEqual(said(state), ['Claude is reading when last read', false])
    } finally {
      render.setConnectionLost(false)
    }
    render.setServiceRunning(false)
    try {
      assert.deepEqual(said(state), ['Interrupted', false])
    } finally {
      render.setServiceRunning(true)
    }
    assert.deepEqual(said({ ...state, pollError: 'Could not read.' }), [
      'Claude is reading when last read',
      true,
    ])
  })

  it('gives every end its sentence, in the reply’s own words, with Ask again', () => {
    for (const sentence of [
      'Claude did not answer; check `prowlet doctor`.',
      'It took longer than 10 minutes and was stopped; ask a narrower question.',
      "Claude's usage limit is reached; try again after 14:00.",
      'PRowlet restarted while answering; ask again.',
    ]) {
      const node = draw(
        loaded([turn(4, { state: 'failed', answer: null, failure_sentence: sentence })]),
      )
      assert.ok(textOf(node).includes(sentence))
      assert.ok(asks(node).includes('again:4'))
    }
    const cancelled = draw(loaded([turn(5, { state: 'cancelled', answer: null })]))
    assert.ok(textOf(cancelled).includes('Cancelled.'))
    assert.ok(asks(cancelled).includes('again:5'))
  })

  it('shows a hostile answer, question and sources as text only', () => {
    const hostile =
      '<img src=x onerror=alert(1)> [click](javascript:alert(1)) https://evil.example/x'
    const node = draw(
      loaded([
        turn(6, {
          question: hostile,
          answer: hostile,
          sources: [
            { kind: 'file', path: '<script>.ts', line: 1, url: 'https://evil.example/' },
            { kind: 'comment', id: 'c-1', url: 'javascript:alert(1)' },
            { kind: 'finding', id: hostile, title: hostile, file: hostile, numbered: true },
            { kind: 'review', url: 'https://evil.example/' },
            { kind: 'unheard-of', url: 'https://evil.example/' },
          ],
        }),
      ]),
    )
    assert.ok(textOf(node).includes(hostile))
    assert.deepEqual(
      find(node, (n) => n.tag === 'img' || n.tag === 'script'),
      [],
    )
    const hrefs = find(node, (n) => n.attrs['href'] !== undefined).map((n) =>
      String(n.attrs['href']),
    )
    assert.deepEqual(hrefs, [`https://github.com/acme/api/blob/${HEAD}/%3Cscript%3E.ts#L1`])
  })

  it('shows a failed read with Retry and a refusal as new lines of one live region', () => {
    const problems = (state: State): Node =>
      find(draw(state), (n) => n.attrs['class'] === 'ask-problems')[0] as Node
    const none = problems(loaded([]))
    assert.equal(none.attrs['aria-live'], 'polite')
    assert.equal(textOf(none), '')
    const node = problems(loaded([], { pollError: 'Could not read.', refusal: 'Refused.' }))
    assert.ok(asks(node).includes('retry'))
    assert.ok(textOf(node).includes('Refused.'))
    assert.equal(find(node, (n) => n.attrs['role'] === 'alert').length, 0)
  })

  it('words the over-length line only past the limit', () => {
    assert.equal(ask.overWords('a'.repeat(4000)), null)
    assert.match(ask.overWords('a'.repeat(4002)) ?? '', /2 characters over the limit of 4000/)
  })
})
