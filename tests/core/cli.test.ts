import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { EXIT, main } from '../../src/core/cli.js'
import { COMMANDS } from '../../src/core/commands.js'
import type { Command } from '../../src/core/commands.js'
import type { Ports } from '../../src/core/ports.js'
import { fakePorts } from '../fakes.js'

async function runCli(argv: string[], options?: { commands?: readonly Command[]; ports?: Ports }) {
  const out: string[] = []
  const err: string[] = []
  const code = await main(
    argv,
    { out: (text) => out.push(text), err: (text) => err.push(text) },
    options?.ports ?? fakePorts(),
    { version: '1.2.3', ...(options?.commands ? { commands: options.commands } : {}) },
  )
  return { code, out: out.join(''), err: err.join('') }
}

describe('help', () => {
  for (const argv of [[], ['--help'], ['-h']]) {
    it(`prints the command table for ${JSON.stringify(argv)}`, async () => {
      const { code, out, err } = await runCli(argv)
      assert.equal(code, EXIT.ok)
      assert.equal(err, '')
      for (const command of COMMANDS) {
        assert.ok(out.includes(`prowlet ${command.synopsis}`), `lists ${command.name}`)
        assert.ok(out.includes(command.summary), `describes ${command.name}`)
      }
    })
  }

  it('lists every command from the product sketch', () => {
    assert.deepEqual(
      COMMANDS.map((command) => command.name),
      [
        'init',
        'start',
        'service',
        'restart',
        'reset',
        'run',
        'status',
        'inbox',
        'dismiss',
        'findings',
        'dismiss-finding',
        'undismiss-finding',
        'remember',
        'memory',
        'tui',
        'open',
        'ui',
        'window',
        'menubar',
        'queue',
        'usage',
        'review',
        'ask',
        'replies',
        'pause',
        'resume',
        'approvals',
        'request-changes',
        'log',
        'stats',
        'doctor',
        'eval',
        'self-review',
      ],
    )
  })

  it('aligns every summary in one column', async () => {
    const { out } = await runCli(['--help'])
    const summaries = COMMANDS.flatMap((command) => [
      command.summary,
      ...(command.options ? [command.options.summary] : []),
    ])
    const lines = out.split('\n')
    const columns = summaries.map((summary) => {
      const line = lines.find((each) => each.endsWith(summary))
      assert.ok(line !== undefined, `a line ends with: ${summary}`)
      return line.length - summary.length
    })
    assert.equal(new Set(columns).size, 1)
  })

  it('is made from the table it is given', async () => {
    const commands: Command[] = [{ name: 'only', synopsis: 'only', summary: 'the only one' }]
    const { out } = await runCli(['--help'], { commands })
    assert.match(out, /prowlet only\s+the only one/)
    assert.ok(!out.includes('prowlet init'))
  })
})

describe('version', () => {
  it('prints the version', async () => {
    assert.deepEqual(await runCli(['--version']), { code: 0, out: '1.2.3\n', err: '' })
  })
})

describe('usage errors', () => {
  it('exits 2 on an unknown command, with one line on stderr', async () => {
    const { code, out, err } = await runCli(['frobnicate'])
    assert.equal(code, 2)
    assert.equal(out, '')
    assert.equal(err, "prowlet: unknown command 'frobnicate'; see prowlet --help\n")
  })

  it('exits 2 when service gets neither install nor remove', async () => {
    for (const argv of [['service'], ['service', 'explode']]) {
      const { code, err } = await runCli(argv)
      assert.equal(code, 2)
      assert.equal(err, 'prowlet: usage: prowlet service install|remove\n')
    }
  })
})

describe('commands not built yet', () => {
  for (const command of COMMANDS.filter((each) => each.handler === undefined)) {
    it(`${command.name} says so on one stderr line and exits non-zero`, async () => {
      const argv = command.choices ? [command.name, command.choices[0] as string] : [command.name]
      const { code, out, err } = await runCli(argv)
      assert.equal(code, EXIT.failed)
      assert.equal(out, '')
      assert.equal(err, `prowlet: '${command.name}' is not built yet\n`)
    })
  }
})

describe('a built command', () => {
  it('runs its handler with the arguments, the output and the ports, and returns its exit code', async () => {
    const ports = fakePorts()
    const commands: Command[] = [
      {
        name: 'hello',
        synopsis: 'hello',
        summary: 'says hello',
        handler: ({ args, io, ports: given }) => {
          io.out(`hello ${args.join(' ')} at ${given.clock.now()}\n`)
          return 7
        },
      },
    ]
    const { code, out } = await runCli(['hello', 'a', 'b'], { commands, ports })
    assert.equal(code, 7)
    assert.equal(out, 'hello a b at 1000\n')
  })
})
