// `[schedule] reviews_at_once`: how many reviews may be under way at once.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { resolveUnpinnedConfig } from '../../src/core/config.js'
import { reviewPlaces } from '../../src/core/scheduler.js'
import { settingsDocument } from '../../src/core/views.js'

function read(text: string) {
  const result = resolveUnpinnedConfig(text, 'UTC')
  assert.ok(result.ok, JSON.stringify(result))
  return result.config
}

describe('the reviews_at_once setting', () => {
  it('is 1 when it is not set, and takes a whole number from 1 to 4', () => {
    assert.equal(reviewPlaces(read('').schedule), 1)
    for (const n of [1, 2, 3, 4]) {
      assert.equal(read(`[schedule]\nreviews_at_once = ${n}\n`).schedule.reviewsAtOnce, n)
    }
  })

  it('refuses anything else, in the words of its neighbours', () => {
    for (const value of ['0', '5', '-1', '1.5', '"2"', 'true', '["2"]']) {
      const result = resolveUnpinnedConfig(`[schedule]\nreviews_at_once = ${value}\n`, 'UTC')
      assert.ok(!result.ok, value)
      assert.deepEqual(
        result.issues.map((i) => [i.key, i.line, i.message]),
        [['schedule.reviews_at_once', 2, 'must be a whole number from 1 to 4']],
        value,
      )
    }
  })

  it('is in the settings view, and listed as changed only when it is not 1', () => {
    const view = (text: string) =>
      settingsDocument(read(`[github]\naccount = "octo-owner"\n${text}`) as never)
    assert.equal(view('').schedule.reviewsAtOnce, 1)
    assert.ok(!view('').changed.includes('schedule.reviews_at_once'))
    const three = view('[schedule]\nreviews_at_once = 3\n')
    assert.equal(three.schedule.reviewsAtOnce, 3)
    assert.ok(three.changed.includes('schedule.reviews_at_once'))
  })
})
