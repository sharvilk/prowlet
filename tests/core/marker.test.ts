import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { markerFor, readMarker, readMarkerFull } from '../../src/core/marker.js'

const HEAD = '0123456789abcdef0123456789abcdef01234567'
const OWN = markerFor(HEAD) ?? ''

describe('the hidden marker', () => {
  it('has one fixed format', () => {
    assert.equal(OWN, `<!-- prowlet:reviewed-head=${HEAD} -->`)
  })

  it('is only made for a full lower-case commit id', () => {
    assert.equal(markerFor('abc'), null)
    assert.equal(markerFor(HEAD.toUpperCase()), null)
    assert.equal(markerFor(`${HEAD} -->`), null)
    assert.equal(markerFor(''), null)
    assert.equal(markerFor('a'.repeat(64)), `<!-- prowlet:reviewed-head=${'a'.repeat(64)} -->`)
  })

  it('carries which review of the head it is, and reads an older marker as the first', () => {
    assert.equal(markerFor(HEAD, 0), OWN)
    assert.equal(markerFor(HEAD, 2), `<!-- prowlet:reviewed-head=${HEAD} again=2 -->`)
    assert.equal(markerFor(HEAD, -1), null)
    assert.equal(markerFor(HEAD, 1.5), null)
    assert.equal(markerFor(HEAD, 1_000_000), null)
    assert.deepEqual(readMarkerFull(`x\n\n${OWN}`, 'a', 'a'), { head: HEAD, again: 0 })
    assert.deepEqual(readMarkerFull(`x\n\n${markerFor(HEAD, 3)}`, 'a', 'a'), {
      head: HEAD,
      again: 3,
    })
    assert.equal(readMarker(`x\n\n${markerFor(HEAD, 3)}`, 'a', 'a'), HEAD)
  })

  it('does not read a count that is zero, signed, padded or not a number', () => {
    for (const count of ['0', '-1', '01', '1x', ' 1', '']) {
      const odd = `<!-- prowlet:reviewed-head=${HEAD} again=${count} -->`
      assert.equal(readMarkerFull(odd, 'a', 'a'), null, count)
    }
  })

  it('is read back from the viewer own body', () => {
    assert.equal(readMarker(`Findings below.\n\n${OWN}\n`, 'sharvilk', 'sharvilk'), HEAD)
  })

  it('compares logins without regard to case', () => {
    assert.equal(readMarker(OWN, 'SharvilK', 'sharvilk'), HEAD)
  })

  it('does not count a copy written by someone else', () => {
    assert.equal(readMarker(OWN, 'mallory', 'sharvilk'), null)
  })

  it('does not count when the author or the viewer is unknown or empty', () => {
    assert.equal(readMarker(OWN, null, 'sharvilk'), null)
    assert.equal(readMarker(OWN, 'sharvilk', null), null)
    assert.equal(readMarker(OWN, null, null), null)
    assert.equal(readMarker(OWN, '', ''), null)
  })

  it('does not count a second opener spelled another way', () => {
    assert.equal(readMarker(`<!--PROWLET note -->\n${OWN}`, 'sharvilk', 'sharvilk'), null)
    assert.equal(readMarker(`<!--\tprowlet note -->\n${OWN}`, 'sharvilk', 'sharvilk'), null)
  })

  it('does not count two markers, even for the same commit', () => {
    assert.equal(readMarker(`${OWN}\n${OWN}`, 'sharvilk', 'sharvilk'), null)
    const other = markerFor('f'.repeat(40)) ?? ''
    assert.equal(readMarker(`${OWN}\n${other}`, 'sharvilk', 'sharvilk'), null)
  })

  it('does not count a malformed commit id', () => {
    for (const sha of ['abc', HEAD.toUpperCase(), `${HEAD}0`, 'g'.repeat(40), HEAD.slice(1), '']) {
      const body = `<!-- prowlet:reviewed-head=${sha} -->`
      assert.equal(readMarker(body, 'sharvilk', 'sharvilk'), null, sha)
    }
  })

  it('does not count a marker with anything else inside it', () => {
    for (const body of [
      `<!-- prowlet:reviewed-head=${HEAD} extra -->`,
      `<!-- prowlet:reviewed-head=${HEAD} --> <!-- prowlet:reviewed-head`,
      `<!--  prowlet:reviewed-head=${HEAD} -->`,
      `<!-- prowlet:reviewed-head=${HEAD}-->`,
      `<!-- Prowlet:reviewed-head=${HEAD} -->`,
      `<!-- prowlet:reviewed-head=${HEAD}`,
      `<!-- prowlet:reviewed-head=${HEAD} -- >`,
    ]) {
      assert.equal(readMarker(body, 'sharvilk', 'sharvilk'), null, body)
    }
  })

  it('reads the marker with trailing spaces or a tab on its line', () => {
    assert.equal(readMarker(`Review text.\n${OWN}  \t\n`, 'sharvilk', 'sharvilk'), HEAD)
  })

  it('counts the marker only as the body last non-blank line', () => {
    assert.equal(readMarker(`Review text.\n\n${OWN}\n\n`, 'sharvilk', 'sharvilk'), HEAD)
    assert.equal(readMarker(`Review text.\r\n${OWN}\r\n`, 'sharvilk', 'sharvilk'), HEAD)
    assert.equal(readMarker(`${OWN}\nquoted text after it`, 'sharvilk', 'sharvilk'), null)
    assert.equal(readMarker(`\`${OWN}\``, 'sharvilk', 'sharvilk'), null)
    assert.equal(readMarker(`\`\`\`\n${OWN}\n\`\`\``, 'sharvilk', 'sharvilk'), null)
  })

  it('folds ASCII letters only when comparing logins', () => {
    assert.equal(readMarker(OWN, 'SharvilK', 'sharvilk'), HEAD)
    assert.equal(readMarker(OWN, '\u212Aelvin', 'kelvin'), null)
  })

  it('does not count a body without a marker', () => {
    assert.equal(readMarker('Looks fine.', 'sharvilk', 'sharvilk'), null)
    assert.equal(readMarker('', 'sharvilk', 'sharvilk'), null)
  })
})
