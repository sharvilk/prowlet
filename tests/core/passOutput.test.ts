import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  parseFollowup,
  parseTiebreak,
  parseVerdicts,
  readJson,
  unreadableDetail,
} from '../../src/core/passOutput.js'

const value = (text: string): unknown => {
  const r = readJson(text)
  assert.ok(r.ok, text)
  return r.ok ? r.value : undefined
}
const fence = '```'
const hasList = (key: string) => (v: unknown) =>
  typeof v === 'object' && v !== null && Array.isArray((v as Record<string, unknown>)[key])
const value2 = (text: string, accepts: (v: unknown) => boolean): unknown => {
  const r = readJson(text, accepts)
  assert.ok(r.ok, text)
  return r.ok ? r.value : undefined
}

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

  it('fails as ambiguous for two different fenced blocks', () => {
    const text = `${fence}json\n{"a":1}\n${fence}\nand then\n${fence}\n{"a":2}\n${fence}`
    assert.deepEqual(readJson(text), { ok: false, ambiguous: true })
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

  it('fails as ambiguous when two different objects both look like the answer', () => {
    const r = readJson('Draft {"a":1}\nFinal {"a":2}')
    assert.deepEqual(r, { ok: false, ambiguous: true })
  })

  it('ignores a bracketed note, which is not an object', () => {
    assert.deepEqual(value('See [1] for why. {"a":5} Also [2].'), { a: 5 })
  })

  it('does not let a quoted empty answer after the real one win', () => {
    const text = `{"findings":[{"id":"F1"}]}\n\nIf there were nothing to report I would write {"findings": []}.`
    assert.deepEqual(readJson(text, hasList('findings')), { ok: false, ambiguous: true })
  })

  it('does not let a trailing {} break a good answer', () => {
    const text = 'Answer: {"findings":[{"id":"F1"}]} and an empty object {}'
    assert.deepEqual(value2(text, hasList('findings')), { findings: [{ id: 'F1' }] })
  })

  it('fails as ambiguous for an example fence plus a different real answer', () => {
    const text = `Example:\n${fence}json\n{"findings":[]}\n${fence}\nReal:\n{"findings":[{"id":"F1"}]}`
    assert.deepEqual(readJson(text, hasList('findings')), { ok: false, ambiguous: true })
  })

  it('accepts the same answer twice, as a fence and as a span', () => {
    const text = `${fence}json\n{"findings":[{"id":"F1"}]}\n${fence}\nAgain: {"findings":[{"id":"F1"}]}`
    assert.deepEqual(value2(text, hasList('findings')), { findings: [{ id: 'F1' }] })
  })

  it('fails closed on an answer at the end after a preamble of 500 failing braces, whose middle no pass reads', () => {
    const text = `${'{x} '.repeat(500)} {"findings":[]}`
    assert.deepEqual(readJson(text, hasList('findings')), { ok: false })
  })

  it('finds an answer at the end after a preamble of 150 failing braces', () => {
    const text = `${'{x} '.repeat(150)} {"findings":[]}`
    assert.deepEqual(value2(text, hasList('findings')), { findings: [] })
  })

  describe('a big bare answer full of braces', () => {
    const big = {
      findings: [{ id: 'F1', evidence: '{ a: 1 } '.repeat(150), suggestion: 'x' }],
    }
    const bigText = JSON.stringify(big)
    const sentence = 'Here is my review of the change. '

    it('is accepted after a sentence', () => {
      assert.deepEqual(value2(sentence + bigText, hasList('findings')), big)
    })

    it('fails as ambiguous with a trailing quoted empty answer', () => {
      const text = `${sentence}${bigText}\nFor reference the empty form is {"findings": []}`
      assert.deepEqual(readJson(text, hasList('findings')), { ok: false, ambiguous: true })
    })

    it('fails as ambiguous, never silently empty, with an example fence before it', () => {
      const text = `Example:\n${fence}json\n{"findings":[]}\n${fence}\n${sentence}${bigText}`
      assert.deepEqual(readJson(text, hasList('findings')), { ok: false, ambiguous: true })
    })

    it('is accepted after a preamble with 150 stray braces and a small answer (from the end)', () => {
      const text = `${'{ '.repeat(150)} and then {"findings":[]}`
      assert.deepEqual(value2(text, hasList('findings')), { findings: [] })
    })
  })

  describe('a scan cut short by more than 100 failed starts', () => {
    const big = { findings: [{ id: 'F1', evidence: '{ a: 1 } '.repeat(150), suggestion: 'x' }] }
    const small = '{"findings":[{"id":"F1"}]}'
    const code = 'if (x) { y } '.repeat(101)
    const example = 'Empty form is {"findings": []}. '
    const notJson = { ok: false }

    it('fails closed for an example, then the braces, then a big answer the tail cannot reach', () => {
      assert.deepEqual(readJson(example + code + JSON.stringify(big), hasList('findings')), notJson)
    })

    it('fails closed for the same with a small answer followed by 100 trailing prose braces', () => {
      const text = example + code + small + ' ' + 'z { w } '.repeat(100)
      assert.deepEqual(readJson(text, hasList('findings')), notJson)
    })

    it('fails closed for a verdicts example before the braces and a big answer', () => {
      const real = {
        verdicts: [{ id: 'F1', verdict: 'confirmed', reason: '{ a: 1 } '.repeat(150) }],
      }
      const text = 'Empty form is {"verdicts": []}. ' + code + JSON.stringify(real)
      const r = parseVerdicts(text, [])
      assert.ok(!r.ok)
      if (!r.ok) assert.match(r.failure.detail, /^the disprove pass's answer could not be read \(/)
    })

    it('stays ambiguous when the tail answer differs from the example in the head', () => {
      assert.deepEqual(readJson(example + code + small, hasList('findings')), {
        ok: false,
        ambiguous: true,
      })
    })

    it('still passes for 150 stray braces and a small answer, with nothing before the gap', () => {
      const text = `${'{ '.repeat(150)} and then ${small}`
      assert.deepEqual(value2(text, hasList('findings')), { findings: [{ id: 'F1' }] })
    })

    it('fails closed when the scan leaves a stretch of starts that neither pass tries', () => {
      const bigText = JSON.stringify(big)
      const empty = '{"findings": []}'
      for (const text of [
        code + bigText + ' If none: ' + empty,
        'Empty form is ' + empty + '. ' + code + bigText + ' e.g. ' + empty,
        code + small + ' ' + 'call f() { g } then '.repeat(100) + empty,
      ]) {
        assert.deepEqual(readJson(text, hasList('findings')), notJson)
      }
    })

    it('fails closed for an answer first and then more than 100 failing braces', () => {
      const text = small + ' ' + 'z { w } '.repeat(101)
      assert.deepEqual(readJson(text, hasList('findings')), notJson)
    })

    it('still counts a fenced example, which is complete wherever it is, with an answer from the tail', () => {
      const text = `${fence}json\n{"findings":[]}\n${fence}\n${code}${small}`
      assert.deepEqual(readJson(text, hasList('findings')), { ok: false, ambiguous: true })
    })
  })

  describe('an answer surrounded by prose is read only when it is the only JSON object', () => {
    const empty = '{"findings": []}'
    const realFindings = '{"findings": [{"file": "a.ts", "line": 3, "title": "real bug"}]}'
    const notJson = { ok: false }

    it('fails closed when a quoted example is valid and the real answer is cut off', () => {
      const text = `Shape: ${empty}\n{"findings": [{"file": "a.ts", "line": 3, "title": "real`
      assert.deepEqual(readJson(text, hasList('findings')), notJson)
    })

    it('fails closed when a quoted example is valid and the real answer has an unescaped quote', () => {
      const text = `If nothing were wrong: ${empty}\n{"findings": [{"file": "a.ts", "line": 3, "title": "a "quoted" word"}]}`
      assert.deepEqual(readJson(text, hasList('findings')), notJson)
    })

    it('fails closed when a quoted example is valid and the real answer has the wrong key', () => {
      const text = `Shape: ${empty}\n{"finding": [{"file": "a.ts", "line": 3}]}`
      assert.deepEqual(readJson(text, hasList('findings')), notJson)
    })

    it('fails closed for verdicts the same way', () => {
      const text = `Empty would be {"verdicts": []}.\n{"verdicts": [{"id": "f1", "verdict": "confirmed", "reason": "it "spins""}]}`
      const r = parseVerdicts(text, [])
      assert.ok(!r.ok)
      if (!r.ok) assert.match(r.failure.detail, /^the disprove pass's answer could not be read \(/)
    })

    it('fails closed when the real answer sits inside a value that fails the shape check', () => {
      const text = `Format: ${empty}.\nMy answer: {"answer": ${realFindings}}`
      assert.deepEqual(readJson(text, hasList('findings')), notJson)
    })

    it('fails closed when an accepted value hides inside an unparsed span', () => {
      const text = '{ "unclosed":  {"findings": [{"id":"F1"}]} }{ {"findings": []}'
      assert.deepEqual(readJson(text, hasList('findings')), notJson)
    })

    it('fails closed when a JSON-looking example of another shape comes before the real answer', () => {
      const text = `Each finding looks like e.g. {"id": "F1"}. Here is my answer: ${realFindings}`
      assert.deepEqual(readJson(text, hasList('findings')), notJson)
    })

    it('still reads a multi-paragraph answer with code braces in the prose', () => {
      const text = `The loop does if (x) { y } and then { name } is used.\n\nAlso f() { g }.\n\n${realFindings}\n\nDone, see { z }.`
      assert.deepEqual(value2(text, hasList('findings')), {
        findings: [{ file: 'a.ts', line: 3, title: 'real bug' }],
      })
    })

    it('still reads an answer with escaped braces in its strings, and the same answer fenced and repeated', () => {
      const withEscapes = '{"findings": [{"title": "uses {\\"a\\": 1} here"}]}'
      assert.equal(readJson(`Here: ${withEscapes}`, hasList('findings')).ok, true)
      const fencedThenBare = `${fence}json\n${realFindings}\n${fence}\nAgain: {"findings": [{"title": "real bug", "line": 3, "file": "a.ts"}]}`
      assert.equal(readJson(fencedThenBare, hasList('findings')).ok, true)
    })
  })

  it('fails closed, without throwing, on a value nested too deeply', () => {
    for (const depth of [65, 3000, 20000]) {
      const text = `Here: {"findings":${'['.repeat(depth)}${']'.repeat(depth)}}`
      // Only `ok` is asserted: a deep value in a failing assertion would overflow the test reporter.
      assert.equal(readJson(text, hasList('findings')).ok, false, `depth ${depth}`)
      const whole = `{"findings":${'['.repeat(depth)}${']'.repeat(depth)}}`
      assert.equal(readJson(whole, hasList('findings')).ok, false, `whole ${depth}`)
      assert.equal(readJson(`${fence}json\n${whole}\n${fence}`).ok, false, `fence ${depth}`)
    }
  })

  it('still reads an answer nested within the limit, and ignores brackets inside strings', () => {
    const nested = `{"findings":[${'['.repeat(10)}${']'.repeat(10)}]}`
    assert.equal(readJson(`Here: ${nested}`, hasList('findings')).ok, true)
    assert.equal(readJson(nested, hasList('findings')).ok, true)
    const noisy = `{"findings":[],"note":"${'['.repeat(200)}"}`
    assert.equal(readJson(`Here: ${noisy}`, hasList('findings')).ok, true)
    const edge = `{"findings":${'['.repeat(63)}${']'.repeat(63)}}`
    assert.equal(readJson(edge).ok, true)
  })

  it('counts the same answer with keys in another order once', () => {
    const text = `${fence}json\n{"findings":[{"id":"F1","a":{"x":1,"y":2}}],"n":1}\n${fence}\nAgain: {"n":1,"findings":[{"a":{"y":2,"x":1},"id":"F1"}]}`
    assert.deepEqual(value2(text, hasList('findings')), {
      findings: [{ id: 'F1', a: { x: 1, y: 2 } }],
      n: 1,
    })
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

describe('parseTiebreak', () => {
  const ids = ['G1', 'F4']
  const bad = (text: string): string => {
    const r = parseTiebreak(text, ids)
    assert.ok(!r.ok, text)
    return r.ok ? '' : `${r.failure.kind}: ${r.failure.detail}`
  }

  it('reads one severity and reason per unit, and lets a unit be left out', () => {
    const r = parseTiebreak('{"units":[{"id":"G1","severity":"minor","reason":"src/a.ts:3"}]}', ids)
    assert.ok(r.ok)
    if (!r.ok) return
    assert.deepEqual([...r.value.byId], [['G1', { severity: 'minor', reason: 'src/a.ts:3' }]])
    const none = parseTiebreak('{"units":[]}', ids)
    assert.ok(none.ok && none.value.byId.size === 0)
  })

  it('fails on an id it was not given, a word that is not a severity, a repeated unit and no list', () => {
    assert.match(
      bad('{"units":[{"id":"G2","severity":"nit","reason":"x"}]}'),
      /bad-verdicts.*not a unit it was given/,
    )
    assert.match(
      bad('{"units":[{"id":"G1","severity":"trivial","reason":"x"}]}'),
      /"severity" is not one of/,
    )
    assert.match(bad('{"units":[{"id":"G1","reason":"x"}]}'), /"severity" is not one of/)
    assert.match(
      bad(
        '{"units":[{"id":"G1","severity":"nit","reason":"x"},{"id":"G1","severity":"minor","reason":"y"}]}',
      ),
      /two answers/,
    )
    assert.match(bad('{"units":[{"severity":"nit"}]}'), /no id/)
    assert.match(bad('no idea'), /could not be read \(7 characters: no JSON object\)/)
    assert.match(bad('{"verdicts":[]}'), /no "units" list/)
  })

  it('fails on a reason over the limit, and says nothing of what the model wrote', () => {
    const long = 'x'.repeat(2001)
    const text = bad(`{"units":[{"id":"G1","severity":"nit","reason":"${long}"}]}`)
    assert.match(text, /over 2000 characters/)
    assert.ok(!text.includes('xxx'))
  })
})

describe('parseVerdicts: what a confirmation rests on', () => {
  const finding = { id: 'f1' } as never
  const parse = (item: string) => parseVerdicts(`{"verdicts":[${item}]}`, [finding])
  const first = (item: string) => {
    const r = parse(item)
    assert.ok(r.ok)
    return r.ok ? r.value.verdicts[0] : undefined
  }

  it('keeps a confirmation that rests on code', () => {
    const v = first('{"id":"f1","verdict":"confirmed","rests_on":"code","reason":"r"}')
    assert.equal(v?.verdict, 'confirmed')
    assert.equal(v?.outside, undefined)
  })

  for (const rests of [
    '"rests_on":"outside",',
    '',
    '"rests_on":"CODE",',
    '"rests_on":null,',
    '"rests_on":["code"],',
  ]) {
    it(`reads a confirmation with ${rests === '' ? 'no rests_on' : rests} as unsure, and marks it`, () => {
      for (const word of ['confirmed', 'confirmed_with_corrections']) {
        const v = first(`{"id":"f1","verdict":"${word}",${rests}"reason":"the table"}`)
        assert.equal(v?.verdict, 'unsure')
        assert.equal(v?.outside, true)
        assert.equal(v?.severity, undefined)
        assert.equal(v?.reason, 'Rests on something the checkout does not show: the table')
      }
    })
  }

  it('leaves a refuted or unsure answer as it was', () => {
    assert.equal(first('{"id":"f1","verdict":"refuted","reason":"r"}')?.verdict, 'refuted')
    assert.equal(first('{"id":"f1","verdict":"unsure","reason":"r"}')?.outside, undefined)
  })
})

describe('what the failure says of an answer that cannot be read', () => {
  const shapes: [string, string][] = [
    ['ZEBRA says hello', 'no JSON object'],
    ['ZEBRA {"a": ', 'a JSON object that does not parse'],
    ['ZEBRA {"findings":[]} {"findings":[1]}', 'several different JSON objects'],
    ['ZEBRA {"findings":[]} {"cut', 'JSON, but no one object that is plainly the answer'],
    ['ZEBRA {"other":1}', 'JSON, but no one object that is plainly the answer'],
    // more braces than the reader tries: whether one of them parses is not known
    [
      `ZEBRA ${'{ y } '.repeat(150)}{"findings":[]} ${'{ y } '.repeat(150)}`,
      'JSON, but no one object that is plainly the answer',
    ],
  ]
  for (const [text, shape] of shapes) {
    it(`says ${shape}, the length, and nothing of the answer`, () => {
      const read = readJson(
        text,
        (value) => typeof value === 'object' && value !== null && 'findings' in value,
      )
      assert.ok(!read.ok)
      assert.equal(
        unreadableDetail("reviewer's", text, read),
        `the reviewer's answer could not be read (${text.length} characters: ${shape})`,
      )
    })
  }

  it('says one character, and names the tie-break and the follow-up check', () => {
    const tie = parseTiebreak('x', [])
    const follow = parseFollowup('x', [])
    assert.deepEqual(
      [!tie.ok && tie.failure.detail, !follow.ok && follow.failure.detail],
      [
        "the tie-break's answer could not be read (1 character: no JSON object)",
        "the follow-up check's answer could not be read (1 character: no JSON object)",
      ],
    )
  })
})
