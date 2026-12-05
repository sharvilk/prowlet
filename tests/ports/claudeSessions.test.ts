import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { ProcessPort, Ran } from '../../src/core/ports.js'
import { parseProcessTable } from '../../src/core/interactive.js'
import { psSessionDetector } from '../../src/ports/claudeSessions.js'
import { nodeProcesses } from '../../src/ports/process.js'
import { ranWith } from '../fixtures/usageLimit.js'

const table = (rows: string[]): Ran => ranWith({ code: 0, stdout: `${rows.join('\n')}\n` })

function fake(replies: (Ran | Error)[]): { processes: ProcessPort; calls: string[][] } {
  const calls: string[][] = []
  return {
    calls,
    processes: {
      async run(file, args) {
        calls.push([file, ...args])
        const next = replies.shift()
        if (next === undefined) throw new Error('unexpected run')
        if (next instanceof Error) throw next
        return next
      },
    },
  }
}

describe('the process-table session detector', () => {
  it('asks ps for numbers and program names only', async () => {
    const { processes, calls } = fake([table(['1 0 1 /sbin/launchd'])])
    await psSessionDetector({ processes, selfPid: 100 }).detect()
    assert.deepEqual(calls, [['/bin/ps', 'ax', '-o', 'pid=,ppid=,pgid=,comm=']])
    for (const word of calls.flat()) assert.doesNotMatch(word, /args|command|env|\be\b/)
  })

  it('is open for a claude that is not PRowlet’s, closed otherwise', async () => {
    const open = fake([table(['100 1 100 node', '300 1 300 /opt/bin/claude'])])
    assert.equal(
      await psSessionDetector({ processes: open.processes, selfPid: 100 }).detect(),
      'open',
    )
    const closed = fake([table(['100 1 100 node', '200 100 200 claude'])])
    assert.equal(
      await psSessionDetector({ processes: closed.processes, selfPid: 100 }).detect(),
      'closed',
    )
  })

  it('leaves out the processes and groups PRowlet recorded', async () => {
    const { processes } = fake([table(['300 1 300 claude'])])
    const detector = psSessionDetector({
      processes,
      selfPid: 100,
      own: () => ({ groups: new Set([300]) }),
    })
    assert.equal(await detector.detect(), 'closed')
  })

  it('tries the next path when ps is not at the first', async () => {
    const { processes, calls } = fake([
      Object.assign(new Error('spawn /bin/ps ENOENT'), { code: 'ENOENT' }),
      table(['300 1 300 claude']),
    ])
    assert.equal(await psSessionDetector({ processes, selfPid: 100 }).detect(), 'open')
    assert.deepEqual(
      calls.map((c) => c[0]),
      ['/bin/ps', '/usr/bin/ps'],
    )
  })

  it('says unknown when ps is missing, fails, times out, is cut off or prints something else', async () => {
    const enoent = new Error('ENOENT')
    const cases: [string, (Ran | Error)[]][] = [
      ['missing', [enoent, enoent]],
      ['exit 1', [ranWith({ code: 1, stderr: 'ps: illegal option' })]],
      ['timed out', [ranWith({ code: 0, timedOut: true })]],
      ['truncated', [ranWith({ code: 0, truncated: true, stdout: '1 0 1 init\n' })]],
      ['not a table', [ranWith({ code: 0, stdout: 'usage: ps [options]\n' })]],
    ]
    for (const [name, replies] of cases) {
      const { processes } = fake(replies)
      assert.equal(await psSessionDetector({ processes, selfPid: 100 }).detect(), 'unknown', name)
    }
  })

  it('works against this machine’s real ps, and the table lists this very process', async () => {
    const detector = psSessionDetector({ processes: nodeProcesses, selfPid: process.pid })
    const state = await detector.detect()
    assert.ok(['open', 'closed'].includes(state), `the real ps gave ${state}`)
    const ran = await nodeProcesses.run('/bin/ps', ['ax', '-o', 'pid=,ppid=,pgid=,comm='], {
      cwd: '/',
      env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
      timeoutMs: 5000,
    })
    const rows = parseProcessTable(ran.stdout)
    assert.ok(rows)
    assert.ok(rows.some((r) => r.pid === process.pid))
  })
})
