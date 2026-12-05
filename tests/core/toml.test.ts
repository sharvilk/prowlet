import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { parseToml } from '../../src/core/toml.js'

function ok(text: string) {
  const r = parseToml(text)
  assert.ok(r.ok, r.ok ? '' : `line ${r.error.line}: ${r.error.message}`)
  return { value: JSON.parse(JSON.stringify(r.parsed.value)) as unknown, lines: r.parsed.lines }
}
function bad(text: string) {
  const r = parseToml(text)
  assert.ok(!r.ok, 'expected an error')
  return r.error
}

describe('the TOML reader', () => {
  it('reads tables, quoted and dotted keys, and every scalar kind', () => {
    const { value, lines } = ok(`
# a comment
top = "hello"   # trailing comment
[watch]
allow = "all"
safety_net_search_minutes = 5
ratio = -1.5
big = 1e3
on = true
off = false
[repos."acme/api"]
teams = false
[repos."acme/*"]
a.b = 'literal \\n stays'
[a.b.c]
x = "tab\\tquote\\"\\u00e9"
`)
    assert.deepEqual(value, {
      top: 'hello',
      watch: {
        allow: 'all',
        safety_net_search_minutes: 5,
        ratio: -1.5,
        big: 1000,
        on: true,
        off: false,
      },
      repos: { 'acme/api': { teams: false }, 'acme/*': { a: { b: 'literal \\n stays' } } },
      a: { b: { c: { x: 'tab\tquote"é' } } },
    })
    assert.equal(lines.get('watch.allow'), 5)
    assert.equal(lines.get('repos.acme/api.teams'), 12)
    assert.equal(lines.get('repos.acme/*.a.b'), 14)
  })

  it('reads lists of text, over several lines, with comments and a trailing comma', () => {
    const { value } = ok(`
[skip]
labels = ["a", 'b']
authors = [
  "one",  # why
  # nothing here
  "two",
]
none = []
`)
    assert.deepEqual(value, { skip: { labels: ['a', 'b'], authors: ['one', 'two'], none: [] } })
  })

  it('keeps `#` inside text and reads CRLF line ends', () => {
    assert.deepEqual(ok('a = "x # y"\r\nb = 1\r\n').value, { a: 'x # y', b: 1 })
  })

  it('does not let a key named __proto__ reach the prototype', () => {
    const r = parseToml('[__proto__]\npolluted = true\n')
    assert.ok(r.ok)
    assert.equal(({} as Record<string, unknown>)['polluted'], undefined)
    assert.deepEqual(Object.keys(r.parsed.value), ['__proto__'])
  })

  const rejected: [string, string, number, string | null][] = [
    ['an unquoted word', 'macos = yes', 1, 'macos'],
    ['an unclosed text', '\nname = "oops', 2, 'name'],
    ['multi-line text', 'a = """x"""', 1, 'a'],
    ['an inline table', 'a = { b = 1 }', 1, 'a'],
    ['a list of numbers', 'a = [1, 2]', 1, 'a'],
    ['an unclosed list', 'a = ["x",\n', 2, 'a'],
    ['a list without commas', 'a = ["x" "y"]', 1, 'a'],
    ['an array of tables', '[[x]]', 1, null],
    ['a key set twice', 'a = 1\na = 2', 2, 'a'],
    ['a table twice', '[a]\n[a]', 2, 'a'],
    ['a table over a value', 'a = 1\n[a]', 2, 'a'],
    ['a dotted key through a value', 'a = 1\na.b = 2', 2, 'a.b'],
    ['a date', 'a = 2026-11-25', 1, 'a'],
    ['an underscore number', 'a = 1_000', 1, 'a'],
    ['a hex number', 'a = 0x10', 1, 'a'],
    ['inf', 'a = inf', 1, 'a'],
    ['text after a value', 'a = 1 2', 1, 'a'],
    ['text after a table name', '[a] b', 1, 'a'],
    ['a bad escape', 'a = "\\q"', 1, 'a'],
    ['a bad key', 'a b = 1', 1, null],
    ['a missing key', '= 1', 1, null],
    ['a control character', 'a = "x\u0001y"', 1, 'a'],
  ]
  for (const [name, text, line, key] of rejected) {
    it(`rejects ${name}, naming line ${line}`, () => {
      const error = bad(text)
      assert.equal(error.line, line)
      assert.equal(error.key, key)
    })
  }

  it('never repeats a value in its message', () => {
    const secret = 'https://hooks.example.com/SECRET-PATH'
    for (const text of [
      `webhook = ${secret}`,
      `webhook = "${secret}`,
      `webhook = ["${secret}", 3]`,
      `webhook = "${secret}" extra`,
    ]) {
      assert.ok(!bad(text).message.includes('SECRET'))
    }
  })
  it('reports a stray line by its number only, never its text', () => {
    for (const text of [
      '"https://hook.example/T0KEN"',
      'supersecrettoken123',
      'ok = 1\n  "T0KEN"  ',
    ]) {
      const e = bad(text)
      assert.equal(e.key, null)
      assert.equal(e.message, 'a line that is not `key = value`')
      assert.ok(!JSON.stringify(e).includes('T0KEN') && !JSON.stringify(e).includes('supersecret'))
    }
    assert.equal(bad('[T0KEN extra]').message, 'a table header that is not `[name]`')
  })

  it('rejects a list whose items are not separated by a comma across a line break', () => {
    assert.equal(bad('a = ["x"\n"y"]').message, 'list items must be separated by commas')
    assert.equal(bad('a = ["x" # one\n  "y"]').line, 2)
    assert.deepEqual(ok('a = ["x",\n"y"\n]').value, { a: ['x', 'y'] })
  })

  it('rejects dotted keys that define a table which a header then reopens', () => {
    assert.equal(bad('a.b = 1\n[a]\nc = 2').message, 'the table is defined twice')
    assert.equal(bad('[a]\nc.d = 1\n[a.c]\ne = 2').message, 'the table is defined twice')
    assert.deepEqual(ok('[a.b]\nx = 1\n[a]\ny = 2').value, { a: { b: { x: 1 }, y: 2 } })
  })

  it('rejects a lone carriage return, a delete character in text, and a byte-order mark', () => {
    assert.deepEqual(
      [bad('a = 1\rb = 2').line, bad('a = 1\rb = 2').message],
      [1, 'a line must end with a newline, not a lone carriage return'],
    )
    assert.equal(bad('x = 1\r\na = 1\rb = 2').line, 2)
    assert.deepEqual(ok('a = 1\r\nb = 2\r\n').value, { a: 1, b: 2 })
    assert.equal(bad('a = "x\x7fy"').message, 'a text value holds a control character')
    const bom = bad('\ufeffa = 1')
    assert.deepEqual(
      [bom.line, bom.message],
      [1, 'the file starts with a byte-order mark; save it as plain UTF-8'],
    )
  })
})
