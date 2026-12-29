// The doctor's one line about `reviews_at_once` above 1: what it costs, never a warning.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { OWNER } from '../fixtures/github.js'
import { CONFIG, rig } from '../setup-rig.js'

type Check = { id: string; status: string; message: string; fix: string | null }

async function lines(schedule: string): Promise<Check[]> {
  const text = `[github]\naccount = "${OWNER}"\n[watch]\nallow = "all"\n[schedule]\n${schedule}\n`
  const r = await rig({ files: { [CONFIG]: text } })
  const { out } = await r.prowlet('doctor', '--json')
  const { checks } = JSON.parse(out) as { checks: Check[] }
  return checks.filter((c) => c.id === 'schedule.reviews_at_once')
}

describe('doctor: reviews at once', () => {
  it('says nothing with the setting absent or 1', async () => {
    assert.deepEqual(await lines(''), [])
    assert.deepEqual(await lines('reviews_at_once = 1'), [])
  })

  it('says what it costs above 1, as information', async () => {
    const [line, ...more] = await lines('reviews_at_once = 3')
    assert.deepEqual(more, [])
    assert.equal(line?.status, 'ok')
    assert.equal(line?.fix, null)
    assert.equal(
      line?.message,
      'Up to 3 reviews run at once (`reviews_at_once`): your Claude limit is reached sooner, and each review beyond the first is estimated to take about 0.3 to 0.5 GB more memory (from single reviews; several at once were not measured).',
    )
  })
})
