// How raw terminal input becomes key names.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { parseKeys } from '../../src/core/tui-keys.js'

describe('parseKeys', () => {
  it('names the arrow keys, both encodings', () => {
    assert.deepEqual(parseKeys('\u001b[A\u001b[B\u001b[C\u001b[D'), ['up', 'down', 'right', 'left'])
    assert.deepEqual(parseKeys('\u001bOA\u001bOB'), ['up', 'down'])
  })

  it('names page, home and end keys', () => {
    assert.deepEqual(parseKeys('\u001b[5~\u001b[6~\u001b[H\u001b[F\u001b[1~\u001b[4~'), [
      'pageup',
      'pagedown',
      'home',
      'end',
      'home',
      'end',
    ])
  })

  it('names enter, backspace, escape and Ctrl-C', () => {
    assert.deepEqual(parseKeys('\r'), ['enter'])
    assert.deepEqual(parseKeys('\n'), ['enter'])
    assert.deepEqual(parseKeys('\u007f'), ['backspace'])
    assert.deepEqual(parseKeys('\b'), ['backspace'])
    assert.deepEqual(parseKeys('\u001b'), ['escape'])
    assert.deepEqual(parseKeys('\u0003'), ['ctrl-c'])
  })

  it('passes printable characters through, case kept', () => {
    assert.deepEqual(parseKeys('jkRd?'), ['j', 'k', 'R', 'd', '?'])
  })

  it('drops sequences and control characters it does not use', () => {
    assert.deepEqual(parseKeys('\u001b[3~'), [])
    assert.deepEqual(parseKeys('\u001b[15~x'), ['x'])
    assert.deepEqual(parseKeys('\u0001\u0007\u009b'), [])
  })

  it('reads an escape followed by a letter as Escape then the letter', () => {
    assert.deepEqual(parseKeys('\u001bq'), ['escape', 'q'])
  })
})
