import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { readJson } from '../../src/core/passOutput.js'

const value = (text: string): unknown => {
  const r = readJson(text)
  assert.ok(r.ok, text)
  return r.ok ? r.value : undefined
}
const fence = '```'

describe('readJson', () => {
  it('reads the whole text, or the whole text in one code fence', () => {
    assert.deepEqual(value(' {"a":1}\n'), { a: 1 })
    assert.deepEqual(value(`${fence}json\n{"a":1}\n${fence}`), { a: 1 })
    assert.deepEqual(value(`${fence}\n{"a":1}\n${fence}`), { a: 1 })
  })

  it('reads an answer with a sentence before it', () => {
    const text =
      'Checked the config loader; here are the verdicts.\n\n{"assessments":[{"id":"F1"}]}'
    assert.deepEqual(value(text), { assessments: [{ id: 'F1' }] })
  })

  it('reads an answer with prose, several paragraphs, and a fenced block at the end', () => {
    const text = `I found no blocking problems.\n\nThe parser is fine.\n\nNothing else stood out.\n\n${fence}json\n{"findings":[]}\n${fence}`
    assert.deepEqual(value(text), { findings: [] })
  })

  it('reads a fenced block in the middle followed by prose', () => {
    const text = `Here is the answer:\n${fence}json\n{"a":2}\n${fence}\nLet me know if you want more.`
    assert.deepEqual(value(text), { a: 2 })
  })

  it('takes the last fenced block', () => {
    const text = `${fence}json\n{"a":1}\n${fence}\nand then\n${fence}\n{"a":2}\n${fence}`
    assert.deepEqual(value(text), { a: 2 })
  })

  it('skips braces in the prose that do not start valid JSON', () => {
    assert.deepEqual(value('Use {name} and a stray { here, or } there. {"a":3} Done {oops'), {
      a: 3,
    })
    assert.deepEqual(value('Note { not closed. Then {"a":4}'), { a: 4 })
  })

  it('does not count braces, brackets or escaped quotes inside a JSON string', () => {
    const answer = { reason: 'a } b { c ] d [ "quoted" \\ end', id: 'F1' }
    assert.deepEqual(value(`Result: ${JSON.stringify(answer)} thanks`), answer)
  })

  it('takes the last of two objects', () => {
    assert.deepEqual(value('Draft {"a":1}\nFinal {"a":2}'), { a: 2 })
  })

  it('prefers an object to an array, so a bracketed note is not the answer', () => {
    assert.deepEqual(value('See [1] for why. {"a":5} Also [2].'), { a: 5 })
  })

  it('fails on text with no JSON, and on truncated JSON', () => {
    for (const text of [
      '',
      'I found nothing wrong.',
      'a { b } c',
      '{"a":1',
      'Here: {"a":[1,2',
      '{"a":"x}',
    ]) {
      assert.equal(readJson(text).ok, false, text)
    }
  })

  it('stays fast on a large text full of unbalanced braces', () => {
    const started = Date.now()
    assert.equal(readJson('{ '.repeat(200_000)).ok, false)
    assert.ok(Date.now() - started < 5000)
  })
})
