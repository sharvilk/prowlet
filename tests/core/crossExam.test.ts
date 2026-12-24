import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { parseCrossExam } from '../../src/core/crossExam.js'

const ids = ['F1', 'F2']
const item = (over: Record<string, unknown> = {}) => ({
  id: 'F1',
  stance: 'agree',
  severity: 'major',
  reason: '',
  ...over,
})
const answer = (...items: unknown[]) => JSON.stringify({ assessments: items })
const UNREADABLE = /^the cross-examiner's answer could not be read \(\d+ characters: /

const bad = (text: string, kind = 'bad-cross') => {
  const r = parseCrossExam(text, ids)
  assert.ok(!r.ok, text)
  if (!r.ok) assert.equal(r.failure.kind, kind)
  return r.ok ? '' : r.failure.detail
}

describe('parseCrossExam', () => {
  it('fails as not JSON when a quoted example comes before an answer that cannot be parsed', () => {
    const text = `Shape: {"assessments": []}\n{"assessments": [{"id": "F1", "stance": "agree", "reason": "it "spins""}]}`
    assert.match(bad(text), UNREADABLE)
  })

  it('reads one assessment per finding, with its own severity and an optional same_as', () => {
    const r = parseCrossExam(
      answer(
        item({ same_as: 'F2' }),
        item({ id: 'F2', stance: 'dispute', severity: 'nit', reason: 'Handled by the caller.' }),
      ),
      ids,
    )
    assert.ok(r.ok)
    if (!r.ok) return
    assert.deepEqual(r.value.byId.get('F1'), {
      stance: 'agree',
      severity: 'major',
      reason: '',
      sameAs: 'F2',
    })
    assert.deepEqual(r.value.byId.get('F2'), {
      stance: 'dispute',
      severity: 'nit',
      reason: 'Handled by the caller.',
      sameAs: null,
    })
  })

  it('fails closed on anything unusable, naming a position and never what the model wrote', () => {
    bad('nope')
    bad('{"assessments":5}')
    bad(answer(item()))
    bad(answer(item(), item({ id: 'F9' })))
    bad(answer(item(), item(), item({ id: 'F2' })))
    bad(answer(item(), item({ id: 'F2', stance: 'maybe' })))
    bad(answer(item(), item({ id: 'F2', severity: 'huge' })))
    bad(answer(item(), item({ id: 'F2', same_as: 'F2' })))
    bad(answer(item(), item({ id: 'F2', same_as: 'F7' })))
    bad(answer(item(), item({ id: 'F2', reason: 7 })))
    bad(answer(item(), { stance: 'agree', severity: 'nit' }))
    assert.ok(!bad(answer(item(), item({ id: 'SECRET-WORD' }))).includes('SECRET-WORD'))
  })

  it('reads the answer when the model wrote a sentence before it, or around it', () => {
    const json = answer(
      item(),
      item({ id: 'F2', stance: 'dispute', reason: 'Checked {the caller}.' }),
    )
    const texts = [
      `Checked the config loader behind the findings; here are the verdicts.\n\n${json}`,
      `I checked both findings against the code. Each is real. ${json}`,
      `Here is my answer.\n\n\`\`\`json\n${json}\n\`\`\`\n\nTell me if you need more.`,
    ]
    for (const text of texts) {
      const r = parseCrossExam(text, ids)
      assert.ok(r.ok, text)
      if (r.ok) assert.deepEqual([...r.value.byId.keys()], ['F1', 'F2'])
    }
  })

  it('still rejects a wrong object found in prose, and text with no JSON or cut JSON', () => {
    assert.match(bad('Note {x}. {"findings":[]}'), UNREADABLE)
    assert.match(
      bad('{"assessments":[]} but also {"assessments":[{"id":"F1"}]}'),
      /several different JSON objects/,
    )
    assert.equal(
      bad('I agree with everything.'),
      "the cross-examiner's answer could not be read (24 characters: no JSON object)",
    )
    assert.match(
      bad(answer(item(), item({ id: 'F2' })).slice(0, 30)),
      /30 characters: a JSON object that does not parse/,
    )
  })

  it('fails closed when an example comes before more than 100 failed braces and a big answer', () => {
    const big = answer(item({ reason: '{ a: 1 } '.repeat(150) }))
    const text = `Empty form is {"assessments": []}. ${'if (x) { y } '.repeat(101)}${big}`
    assert.match(bad(text), UNREADABLE)
  })

  it('needs a reason for a dispute, but not for an agreement', () => {
    bad(answer(item(), item({ id: 'F2', stance: 'dispute', reason: '' })))
    bad(answer(item(), item({ id: 'F2', stance: 'dispute', reason: '   ' })))
    bad(answer(item(), item({ id: 'F2', stance: 'dispute' })))
    assert.ok(parseCrossExam(answer(item(), item({ id: 'F2' })), ids).ok)
  })

  it('does not accept new findings: a findings list in the answer is not read', () => {
    const text = JSON.stringify({
      assessments: [item(), item({ id: 'F2' })],
      findings: [{ id: 'F3', severity: 'blocker' }],
    })
    const r = parseCrossExam(text, ids)
    assert.ok(r.ok)
    if (r.ok) assert.deepEqual([...r.value.byId.keys()], ['F1', 'F2'])
    bad(answer(item(), item({ id: 'F2' }), item({ id: 'F3' })))
  })

  it('cleans a reason like any model text and counts what was removed', () => {
    const r = parseCrossExam(
      answer(
        item({ stance: 'dispute', reason: 'See https://evil.example now' }),
        item({ id: 'F2' }),
      ),
      ids,
    )
    assert.ok(r.ok)
    if (!r.ok) return
    assert.ok(!(r.value.byId.get('F1')?.reason ?? '').includes('evil.example'))
    assert.ok(r.value.signals.linksRemoved > 0)
  })

  it('accepts one code fence around the answer', () => {
    assert.ok(parseCrossExam('```json\n' + answer(item(), item({ id: 'F2' })) + '\n```', ids).ok)
  })
})
