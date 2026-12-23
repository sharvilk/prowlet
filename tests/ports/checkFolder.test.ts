// The clear check runs in a fresh empty folder under the review workspaces' temporary root, removed afterwards.

import assert from 'node:assert/strict'
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'

import type { ProcessPort, Ran, StartOptions } from '../../src/core/ports.js'
import { reviewOptionsFor } from '../../src/core/scheduler.js'
import { nodeApp } from '../../src/ports/app.js'
import { WORKSPACE_FOLDER, makeCheckFolder } from '../../src/ports/workspace.js'
import { fixedClock } from '../fakes.js'

const success: Ran = {
  exit: { code: 0, signal: null },
  stdout: JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok' }),
  stderr: '',
  timedOut: false,
  aborted: false,
  killed: false,
  truncated: false,
}

describe('makeCheckFolder', () => {
  it('makes an empty folder under the workspace root and removes it', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'prowlet-test-'))
    try {
      const folder = await makeCheckFolder(parent)
      assert.ok(folder)
      assert.ok(folder.dir.startsWith(join(parent, WORKSPACE_FOLDER)))
      assert.deepEqual(await readdir(folder.dir), [])
      await folder.remove()
      await assert.rejects(stat(folder.dir))
    } finally {
      await rm(parent, { recursive: true, force: true })
    }
  })
  it('refuses a root that is open to other users', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'prowlet-test-'))
    try {
      assert.ok(await makeCheckFolder(parent))
      await chmod(join(parent, WORKSPACE_FOLDER), 0o777)
      assert.equal(await makeCheckFolder(parent), null)
    } finally {
      await rm(parent, { recursive: true, force: true })
    }
  })
})

describe('the app clear check', () => {
  // The app makes its check folder under the system temp folder, which creates the shared workspaces root there;
  // a temp folder of the describe's own keeps that root from outliving the tests.
  let ownTemp = ''
  let savedTmpdir: string | undefined
  before(async () => {
    savedTmpdir = process.env.TMPDIR
    ownTemp = await mkdtemp(join(tmpdir(), 'prowlet-test-'))
    process.env.TMPDIR = ownTemp
  })
  after(async () => {
    if (savedTmpdir === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = savedTmpdir
    await rm(ownTemp, { recursive: true, force: true })
  })

  const setup = async (answer: () => Promise<Ran>, stateHome = '/state-folder-for-test') => {
    const bin = await mkdtemp(join(tmpdir(), 'prowlet-bin-'))
    await writeFile(join(bin, 'claude'), '#!/bin/sh\n')
    await chmod(join(bin, 'claude'), 0o755)
    const calls: {
      cwd: string
      args: readonly string[]
      options: StartOptions
      existed: boolean
    }[] = []
    const processes: ProcessPort = {
      run: async (_file, args, options) => {
        const existed = await stat(options.cwd).then(
          () => true,
          () => false,
        )
        calls.push({ cwd: options.cwd, args, options, existed })
        return answer()
      },
    }
    const app = nodeApp({
      env: { PATH: bin, PROWLET_HOME: stateHome },
      home: '/home-for-test',
      processes,
      clock: fixedClock(),
      selfPid: 1,
    })
    return { app, calls, bin }
  }

  for (const [name, answer] of [
    ['answered', () => Promise.resolve(success)],
    [
      'failed',
      () => Promise.resolve({ ...success, exit: { code: 1, signal: null }, stdout: 'boom' }),
    ],
    ['timed out', () => Promise.resolve({ ...success, timedOut: true })],
    ['aborted', () => Promise.resolve({ ...success, aborted: true })],
    ['thrown', () => Promise.reject(new Error('spawn'))],
  ] as const) {
    it(`runs in a fresh empty folder that is not the state folder and is gone afterwards: ${name}`, async () => {
      const { app, calls, bin } = await setup(answer)
      try {
        const stop = new AbortController()
        await app.clearCheck(null, null, 'medium')(stop.signal)
        assert.equal(calls.length, 1)
        const call = calls[0]
        assert.ok(call)
        assert.equal(call.existed, true)
        assert.notEqual(call.cwd, app.paths.folder)
        assert.ok(call.cwd.includes(WORKSPACE_FOLDER))
        assert.equal(call.options.signal, stop.signal)
        assert.equal(call.options.endAtCap, true)
        await assert.rejects(stat(call.cwd), 'the folder is removed')
      } finally {
        await rm(bin, { recursive: true, force: true })
      }
    })
  }

  const denyOf = (args: readonly string[]): string[] =>
    (
      JSON.parse(args[args.indexOf('--settings') + 1] ?? '{}') as {
        permissions: { deny: string[] }
      }
    ).permissions.deny

  it("starts the check with a deny rule for the app's state folder", async () => {
    const { app, calls, bin } = await setup(() => Promise.resolve(success))
    try {
      await app.clearCheck(null, null, 'medium')()
      const deny = denyOf(calls[0]?.args ?? [])
      assert.ok(deny.includes('Read(//state-folder-for-test/**)'))
      assert.ok(deny.includes('Read(~/.ssh/**)'))
    } finally {
      await rm(bin, { recursive: true, force: true })
    }
  })

  it('adds a rule for the real path of a state folder that is a link', async () => {
    const parent = await realpath(await mkdtemp(join(tmpdir(), 'prowlet-link-')))
    await mkdir(join(parent, 'real'))
    await symlink(join(parent, 'real'), join(parent, 'link'))
    const { app, calls, bin } = await setup(() => Promise.resolve(success), join(parent, 'link'))
    try {
      await app.clearCheck(null, null, 'medium')()
      const deny = denyOf(calls[0]?.args ?? [])
      assert.ok(deny.includes(`Read(/${join(parent, 'link')}/**)`))
      assert.ok(deny.includes(`Read(/${join(parent, 'real')}/**)`))
    } finally {
      await rm(bin, { recursive: true, force: true })
      await rm(parent, { recursive: true, force: true })
    }
  })

  it('passes the reviewer pass share of the review budget on to the claude arguments', async () => {
    const { app, calls, bin } = await setup(() => Promise.resolve(success))
    try {
      const share = reviewOptionsFor({ reviewBudgetUsd: 3 }).reviewerBudgetUsd
      assert.equal(share, 2)
      await app.clearCheck(share, null, 'medium')()
      const args = calls[0]?.args ?? []
      assert.equal(args[args.indexOf('--max-budget-usd') + 1], '2')
    } finally {
      await rm(bin, { recursive: true, force: true })
    }
  })

  it('passes no spending cap when no review budget is set', async () => {
    const { app, calls, bin } = await setup(() => Promise.resolve(success))
    try {
      await app.clearCheck(
        reviewOptionsFor({ reviewBudgetUsd: null }).reviewerBudgetUsd,
        null,
        'medium',
      )()
      assert.equal(calls.length, 1)
      assert.ok(!(calls[0]?.args ?? []).includes('--max-budget-usd'))
    } finally {
      await rm(bin, { recursive: true, force: true })
    }
  })

  it('passes the review model on to the claude arguments, and none when unset', async () => {
    const withModel = await setup(() => Promise.resolve(success))
    const without = await setup(() => Promise.resolve(success))
    try {
      await withModel.app.clearCheck(null, 'opus', 'low')()
      const args = withModel.calls[0]?.args ?? []
      assert.equal(args[args.indexOf('--model') + 1], 'opus')
      assert.equal(args[args.indexOf('--effort') + 1], 'low', 'and the effort it was given')
      await without.app.clearCheck(null, null, 'medium')()
      assert.ok(!(without.calls[0]?.args ?? []).includes('--model'))
    } finally {
      await rm(withModel.bin, { recursive: true, force: true })
      await rm(without.bin, { recursive: true, force: true })
    }
  })
})
