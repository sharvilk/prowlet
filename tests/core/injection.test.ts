// The core takes time and chance as parameters. A command handler that uses them behaves the same
// at any instant and for any random draw, which is what makes it testable.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { main } from '../../src/core/cli.js'
import type { Command } from '../../src/core/commands.js'
import { fakePorts, fixedClock, scriptedRng } from '../fakes.js'

const stamp: Command = {
  name: 'stamp',
  synopsis: 'stamp',
  summary: 'prints the time and a draw',
  handler: ({ io, ports }) => {
    io.out(`${ports.clock.now()} ${ports.rng.next()}\n`)
    return 0
  },
}

async function stampOutput(ports: ReturnType<typeof fakePorts>): Promise<string> {
  let out = ''
  await main(['stamp'], { out: (text) => (out += text), err: () => {} }, ports, {
    version: '0',
    commands: [stamp],
  })
  return out
}

describe('injected clock and randomness', () => {
  it('reads the time from the clock it is given', async () => {
    const clock = fixedClock(5)
    assert.equal(await stampOutput(fakePorts({ clock })), '5 0.5\n')
    clock.set(9_000)
    assert.equal(await stampOutput(fakePorts({ clock })), '9000 0.5\n')
  })

  it('reads chance from the Rng it is given', async () => {
    const rng = scriptedRng(0.1, 0.9)
    const ports = fakePorts({ rng })
    assert.equal(await stampOutput(ports), '1000 0.1\n')
    assert.equal(await stampOutput(ports), '1000 0.9\n')
  })
})
