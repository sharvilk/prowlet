// Every `claude` run is written down when it starts and struck out when it ends, whatever way it ends.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { ProcessPort, Ran, StartOptions } from '../../src/core/ports.js'
import { runClearCheck, runPass } from '../../src/core/runner.js'
import type { PassTracker, ReviewDeps } from '../../src/core/runner.js'

const ok: Ran = {
  exit: { code: 0, signal: null },
  stdout: JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok' }),
  stderr: '',
  timedOut: false,
  aborted: false,
  killed: false,
  truncated: false,
}

function rig(run: (options: StartOptions) => Promise<Ran>) {
  const events: string[] = []
  const passes: PassTracker = {
    begin: (pgid, folder) => {
      events.push(`begin ${pgid} ${folder}`)
      return () => events.push(`end ${pgid}`)
    },
  }
  const processes: ProcessPort = {
    run: (_file, _args, options) => {
      options.onStart?.({ pid: 4242 })
      events.push('running')
      return run(options)
    },
  }
  const deps = {
    processes,
    env: { HOME: '/home/someone' },
    programs: { find: () => Promise.resolve(undefined) },
    passes,
  } as unknown as ReviewDeps
  return { deps, events }
}

const pass = { prompt: 'p', budgetUsd: null, timeoutMs: 1000, effort: 'medium' as const }

describe('a pass is on the list while it runs', () => {
  it('writes the run down at its start and strikes it out when it ends', async () => {
    const { deps, events } = rig(() => Promise.resolve(ok))
    await runPass(deps, '/bin/claude', '/tmp/w/run-a/tree', pass, {})
    assert.deepEqual(events, ['begin 4242 /tmp/w/run-a/tree', 'running', 'end 4242'])
  })

  it('strikes it out when the process port rejects', async () => {
    const { deps, events } = rig(() => Promise.reject(new Error('boom')))
    const result = await runPass(deps, '/bin/claude', '/tmp/w/run-a/tree', pass, {})
    assert.equal(result.ok, false)
    assert.deepEqual(events.at(-1), 'end 4242')
  })

  it('strikes it out when the run was aborted or timed out', async () => {
    for (const ended of [{ aborted: true }, { timedOut: true }]) {
      const { deps, events } = rig(() => Promise.resolve({ ...ok, ...ended }))
      await runPass(deps, '/bin/claude', '/tmp/w/run-a/tree', pass, {})
      assert.deepEqual(events.at(-1), 'end 4242')
    }
  })

  it('lists nothing when the program could not be started', async () => {
    const events: string[] = []
    const deps = {
      processes: { run: () => Promise.reject(new Error('ENOENT')) },
      env: {},
      programs: { find: () => Promise.resolve(undefined) },
      passes: {
        begin: () => {
          events.push('begin')
          return () => events.push('end')
        },
      },
    } as unknown as ReviewDeps
    await runPass(deps, '/bin/claude', '/tmp/w/check-a', pass, {})
    assert.deepEqual(events, [])
  })

  it('lists the limit check as well, in its own folder', async () => {
    const { deps, events } = rig(() => Promise.resolve(ok))
    const result = await runClearCheck({ ...deps, claudeFile: '/bin/claude' }, '/tmp/w/check-b')
    assert.deepEqual(result, { kind: 'answered' })
    assert.deepEqual(events, ['begin 4242 /tmp/w/check-b', 'running', 'end 4242'])
  })

  it('does nothing extra when no list is kept', async () => {
    const { deps } = rig(() => Promise.resolve(ok))
    const bare = { ...deps, passes: undefined } as unknown as ReviewDeps
    const result = await runPass(bare, '/bin/claude', '/tmp/w/run-a/tree', pass, {})
    assert.equal(result.ok, true)
  })
})
