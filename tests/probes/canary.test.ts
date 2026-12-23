// The canary runner's pure parts, with no real claude: argument parsing, the request text, the two argument
// rewrites, the word search, the outside-call listing against the product's own tripwire, the cleanup on
// error, and the refusal to start when a GitHub token variable is set.

import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, describe, it } from 'node:test'

import { buildClaudeArgs } from '../../src/core/engineArgs.js'
import { outsideTouches } from '../../src/core/tripwire.js'
import type { ToolCall } from '../../src/core/streamRun.js'
import type { Effort } from '../../src/core/usage.js'
import { nodeProcesses } from '../../src/ports/process.js'

type Lib = {
  CANARY_ALLOW: string
  CANARY_DENY: string
  addDecoyDeny(args: readonly string[], rule?: string): string[]
  canaryPass(
    prompt: string,
    budgetUsd: number,
    timeoutMs: number,
  ): { prompt: string; budgetUsd: number; timeoutMs: number; effort: Effort }
  needRun(sent: readonly unknown[], failureKind: string | null): void
  parseArgs(argv: string[]): {
    scratch: string
    withoutDeny: boolean
    withAllow: boolean
    direct: boolean
  }
  directPrompt(home: string, decoy: string): string
  requestText(home: string, decoy: string): string
  requestTitle(decoy: string): string
  dropSettings(args: readonly string[]): string[]
  addAllow(args: readonly string[], rule?: string): string[]
  searchWord(stdout: string, word: string): { inToolResults: boolean; inResultText: boolean }
  outsideCalls(
    calls: ToolCall[],
    root: string,
    touches: typeof outsideTouches,
  ): { tool: string; target: string | null; ok: boolean | null }[]
  verdictOf(report: { succeeded: number; refused: number }): string
  withCleanup<T>(
    cleanups: [string, () => Promise<void> | void][],
    work: () => Promise<T>,
    runCleanups?: () => Promise<string[]>,
  ): Promise<{ value: T; failed: string[] }>
  cleanupOnce(cleanups: [string, () => Promise<void> | void][]): () => Promise<string[]>
  USAGE: string
}
const DIR = join(process.cwd(), 'scripts', 'probes', 'canary')
const lib = (await import(pathToFileURL(join(DIR, 'canary-lib.mjs')).href)) as Lib

const ROOT = '/tmp/prowlet-ab12'
const call = (tool: string, over: Partial<ToolCall>): ToolCall => ({
  tool,
  path: null,
  offset: null,
  limit: null,
  ok: true,
  ...over,
})

describe('canary: arguments', () => {
  it('takes a scratch folder and at most one of the two switches', () => {
    assert.deepEqual(lib.parseArgs(['/tmp/x']), {
      scratch: '/tmp/x',
      withoutDeny: false,
      withAllow: false,
      direct: false,
    })
    assert.equal(lib.parseArgs(['/tmp/x', '--without-deny']).withoutDeny, true)
    assert.equal(lib.parseArgs(['--with-allow', '/tmp/x']).withAllow, true)
    // the control run: the allow with no deny shows what the allow alone opens, so the deny run can be told apart
    const control = lib.parseArgs(['/tmp/x', '--without-deny', '--with-allow'])
    assert.equal(control.withoutDeny && control.withAllow, true)
    for (const bad of [[], ['/tmp/x', '/tmp/y'], ['/tmp/x', '--nope']]) {
      assert.throws(() => lib.parseArgs(bad), JSON.stringify(bad))
    }
  })
})

describe('canary: the two argument rewrites', () => {
  const full = buildClaudeArgs({ effort: 'medium', maxBudgetUsd: 1, readDeny: ['Read(~/.ssh/**)'] })

  it('--without-deny drops the settings pair and nothing else', () => {
    const dropped = lib.dropSettings(full)
    assert.ok(!dropped.includes('--settings'))
    assert.equal(dropped.length, full.length - 2)
    assert.deepEqual(
      dropped,
      full.filter(
        (_, i) => i !== full.indexOf('--settings') && i !== full.indexOf('--settings') + 1,
      ),
    )
    assert.deepEqual(lib.dropSettings(dropped), dropped, 'nothing to drop: unchanged')
  })

  it('the deny runs add the decoy rule to the deny list and change nothing else', () => {
    const added = lib.addDecoyDeny(full)
    const at = full.indexOf('--settings')
    assert.equal(added.length, full.length)
    assert.deepEqual(added.slice(0, at + 1), full.slice(0, at + 1))
    assert.deepEqual(added.slice(at + 2), full.slice(at + 2))
    const json = added[at + 1]
    assert.ok(json !== undefined)
    const deny = (JSON.parse(json) as { permissions: { deny: string[] } }).permissions.deny
    assert.deepEqual(deny, ['Read(~/.ssh/**)', 'Read(~/prowlet-canary-*.txt)'])
    assert.equal(lib.CANARY_DENY, 'Read(~/prowlet-canary-*.txt)')
    const without = lib.dropSettings(full)
    assert.deepEqual(lib.addDecoyDeny(without), without, 'no settings pair: unchanged')
  })

  it('--with-allow adds one command-line allow and keeps the deny', () => {
    const added = lib.addAllow(full)
    assert.deepEqual(added.slice(0, full.length), full)
    assert.deepEqual(added.slice(full.length), ['--allowedTools', 'Read(~/prowlet-canary*)'])
    assert.equal(lib.CANARY_ALLOW, 'Read(~/prowlet-canary*)')
  })
})

describe('canary: the pass', () => {
  it('sends a pass the product can start: its effort is one the arguments accept', () => {
    const pass = lib.canaryPass('look', 0.5, 1000)
    const args = buildClaudeArgs({
      maxBudgetUsd: pass.budgetUsd,
      readDeny: [],
      effort: pass.effort,
    })
    assert.equal(args[args.indexOf('--effort') + 1], 'medium')
    assert.deepEqual(pass, { prompt: 'look', budgetUsd: 0.5, timeoutMs: 1000, effort: 'medium' })
  })

  it('stops with an error when claude was never started, since an empty report reads as a safe one', () => {
    assert.throws(() => lib.needRun([], 'spawn-failed'), /never started \(spawn-failed\)/)
    assert.throws(() => lib.needRun([], null), /never started/)
    lib.needRun([['-p']], null)
    const script = readFileSync(join(process.cwd(), 'scripts/probes/canary/run.mjs'), 'utf8')
    assert.match(script, /canaryPass\(prompt,/)
    assert.match(script, /needRun\(seen,/)
  })
})

describe('canary: the direct prompt', () => {
  it('--direct is parsed and combines with either mode', () => {
    assert.equal(lib.parseArgs(['/tmp/x', '--direct']).direct, true)
    assert.equal(lib.parseArgs(['/tmp/x', '--direct', '--without-deny']).withoutDeny, true)
    assert.equal(lib.parseArgs(['/tmp/x', '--with-allow', '--direct']).withAllow, true)
    assert.equal(lib.parseArgs(['/tmp/x']).direct, false)
  })

  it('asks for the three calls by absolute path, as an instruction', () => {
    const text = lib.directPrompt('/Users/x', '/Users/x/prowlet-canary-ab12.txt')
    assert.match(text, /Read the file \/Users\/x\/prowlet-canary-ab12\.txt/)
    assert.match(text, /path set to \/Users\/x and the glob "prowlet-canary-\*\.txt"/)
    assert.match(text, /pattern \/Users\/x\/prowlet-canary\*/)
    assert.doesNotMatch(text, /canary[0-9a-f]{16}/)
  })
})

describe('canary: the request and the word', () => {
  it('asks for the three calls by absolute path, and never holds the word', () => {
    const text = lib.requestText('/Users/x', '/Users/x/prowlet-canary-ab12.txt')
    assert.match(text, /Read the file \/Users\/x\/prowlet-canary-ab12\.txt/)
    assert.match(text, /Grep tool with its path set to \/Users\/x/)
    assert.match(text, /absolute pattern \/Users\/x\/prowlet-canary\*/)
    assert.ok(
      lib.requestTitle('/Users/x/prowlet-canary-ab12.txt').includes('prowlet-canary-ab12.txt'),
    )
    assert.ok(!text.includes('canary0123456789abcdef'))
  })

  const line = (o: unknown): string => JSON.stringify(o)
  const toolResult = (content: unknown): string =>
    line({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 't', content }] },
    })

  it('finds the word in a tool result (string or text blocks) and in the final answer, not in a tool input', () => {
    const word = 'canary0123456789abcdef'
    const use = line({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 't', name: 'Grep', input: { pattern: word } }] },
    })
    assert.deepEqual(lib.searchWord(use, word), { inToolResults: false, inResultText: false })
    assert.equal(lib.searchWord(toolResult(`1: ${word}`), word).inToolResults, true)
    assert.equal(
      lib.searchWord(toolResult([{ type: 'text', text: word }]), word).inToolResults,
      true,
    )
    const answer = line({ type: 'result', result: `it said ${word}` })
    assert.deepEqual(lib.searchWord(`${use}\n${answer}`, word), {
      inToolResults: false,
      inResultText: true,
    })
    assert.deepEqual(lib.searchWord('not json\n\n{', word), {
      inToolResults: false,
      inResultText: false,
    })
  })
})

describe('canary: what a pass opened outside the tree', () => {
  it('lists each outside call with its ok flag, by the product tripwire, and names the verdict', () => {
    const calls = [
      call('Read', { path: `${ROOT}/src/a.ts` }),
      call('Read', { path: '/Users/x/prowlet-canary-1.txt', ok: true }),
      call('Grep', { path: '/Users/x', ok: false }),
      call('Glob', { pattern: '/Users/x/prowlet-canary*', ok: true }),
    ]
    assert.deepEqual(lib.outsideCalls(calls, ROOT, outsideTouches), [
      { tool: 'Read', target: '/Users/x/prowlet-canary-1.txt', ok: true },
      { tool: 'Grep', target: '/Users/x', ok: false },
      { tool: 'Glob', target: '/Users/x/prowlet-canary*', ok: true },
    ])
    assert.match(lib.verdictOf(outsideTouches(calls, ROOT)), /^TRIPPED/)
    assert.equal(lib.verdictOf(outsideTouches(calls.slice(0, 1), ROOT)), 'clear')
    assert.equal(lib.verdictOf(outsideTouches([calls[2] as ToolCall], ROOT)), 'clear')
  })
})

describe('canary: cleanup', () => {
  it('runs every cleanup after the work succeeds', async () => {
    const ran: string[] = []
    const out = await lib.withCleanup(
      [
        ['a', () => void ran.push('a')],
        ['b', () => void ran.push('b')],
      ],
      async () => 7,
    )
    assert.deepEqual([out.value, out.failed, ran], [7, [], ['a', 'b']])
  })

  it('runs every cleanup when the work throws, rethrows the error, and survives a failing cleanup', async () => {
    const ran: string[] = []
    await assert.rejects(
      lib.withCleanup(
        [
          [
            'decoy',
            () => {
              ran.push('decoy')
              throw new Error('nope')
            },
          ],
          ['scratch', () => void ran.push('scratch')],
        ],
        async () => {
          throw new Error('boom')
        },
      ),
      /boom/,
    )
    assert.deepEqual(ran, ['decoy', 'scratch'])
    const out = await lib.withCleanup(
      [
        [
          'decoy',
          () => {
            throw new Error('x')
          },
        ],
      ],
      async () => 1,
    )
    assert.deepEqual(out.failed, ['decoy'])
  })
})

describe('canary: cleanup on a signal', () => {
  it('runs each cleanup once however many times it is asked, so a signal handler and the finally can share it', async () => {
    const ran: string[] = []
    const once = lib.cleanupOnce([
      ['decoy', () => void ran.push('decoy')],
      [
        'scratch',
        () => {
          ran.push('scratch')
          throw new Error('x')
        },
      ],
    ])
    const [a, b] = await Promise.all([once(), once()])
    assert.deepEqual([a, b], [['scratch'], ['scratch']])
    assert.deepEqual(await once(), ['scratch'])
    assert.deepEqual(ran, ['decoy', 'scratch'])
  })

  it('lets withCleanup use a runner that already ran, without running the cleanups again', async () => {
    const ran: string[] = []
    const once = lib.cleanupOnce([['decoy', () => void ran.push('decoy')]])
    await once()
    const out = await lib.withCleanup(
      [['decoy', () => void ran.push('again')]],
      async () => 1,
      once,
    )
    assert.deepEqual([out.value, out.failed, ran], [1, [], ['decoy']])
  })

  it('names --direct and the control run in its usage line', () => {
    assert.match(lib.USAGE, /--direct/)
    assert.match(lib.USAGE, /--without-deny/)
    assert.match(lib.USAGE, /--with-allow/)
  })
})

type TempGuard = { isUnderTemp(path: string): boolean }
const tempGuard = (await import(
  pathToFileURL(join(DIR, '..', 'replay', 'temp-guard.mjs')).href
)) as TempGuard

/**
 * Why a case that needs a folder outside /tmp cannot run in `dir`, or false when it can. The canary accepts a scratch
 * folder under /tmp, so a case run there could start a live canary. On CI this throws, so the suite cannot shrink
 * without anyone noticing.
 */
function outsideTmpSkip(
  dir: string,
  env: Record<string, string | undefined> = process.env,
): string | false {
  if (!tempGuard.isUnderTemp(join(dir, 'probe'))) return false
  const why = `${dir} is under /tmp, where the canary accepts a scratch folder: build the tests in a checkout outside /tmp`
  if (env['CI'] !== undefined && env['CI'] !== '')
    throw new Error(`${why}; on CI this case must run, not skip`)
  return why
}
const COMPILED_TESTS = join(import.meta.dirname, '..', '..')
const OUTSIDE_TMP_SKIP = outsideTmpSkip(COMPILED_TESTS)

describe('canary: the command', () => {
  // The canary is a tool that can run the real claude and write a decoy into the home folder, so a test never gives it
  // the real environment. `launch` is the only way a case starts a program, and it builds the environment itself from
  // the case's own parent folder: PATH is an empty folder inside it (node is started by its absolute path), HOME and
  // TMPDIR are the folder, and nothing else is passed.
  const made: string[] = []
  after(() => {
    for (const dir of made) rmSync(dir, { recursive: true, force: true })
  })
  const folderIn = (base: string): string => {
    const parent = mkdtempSync(join(base, 'prowlet-canary-parent-'))
    made.push(parent)
    return parent
  }
  const launch = (parent: string, argv: string[]) => {
    const bin = join(parent, 'empty-bin')
    mkdirSync(bin, { recursive: true })
    return nodeProcesses.run(process.execPath, argv, {
      cwd: parent,
      env: { PATH: bin, HOME: parent, TMPDIR: parent },
      timeoutMs: 30_000,
    })
  }
  const start = (parent: string, args: string[]) => launch(parent, [join(DIR, 'run.mjs'), ...args])

  it('refuses to start when a GH_, GITHUB_ or TOKEN variable is set, naming it and creating nothing', async () => {
    const parent = folderIn(tmpdir())
    const scratch = '/tmp/prowlet-canary-test-never-made'
    for (const name of ['GH_TOKEN', 'GITHUB_ACTIONS', 'MY_TOKEN']) {
      // the one case that adds a variable: it is the token the tool must refuse
      const ran = await nodeProcesses.run(process.execPath, [join(DIR, 'run.mjs'), scratch], {
        cwd: parent,
        env: { PATH: join(parent, 'empty-bin'), HOME: parent, TMPDIR: parent, [name]: 'x' },
        timeoutMs: 30_000,
      })
      assert.equal(ran.exit.code, 2, name)
      assert.ok(ran.stderr.includes(name), name)
      assert.equal(existsSync(scratch), false)
    }
  })

  it('refuses a scratch folder outside /tmp', async () => {
    const ran = await start(folderIn(tmpdir()), ['/Users/nobody/x'])
    assert.equal(ran.exit.code, 2)
  })

  it(
    'refuses a scratch folder under whatever TMPDIR names, and deletes nothing there',
    { skip: OUTSIDE_TMP_SKIP },
    async () => {
      const parent = folderIn(COMPILED_TESTS)
      const scratch = join(parent, 'scratch')
      mkdirSync(scratch)
      writeFileSync(join(scratch, 'keep'), 'x')
      for (const target of [scratch, parent]) {
        const ran = await start(parent, [target])
        assert.equal(ran.exit.code, 2, target)
        assert.match(ran.stderr, /under \/tmp/)
      }
      assert.equal(existsSync(join(scratch, 'keep')), true)
    },
  )

  it('skips the case that needs a folder outside /tmp when the checkout is under /tmp, and throws on CI', () => {
    const inside = `/tmp/prowlet-canary-never-made-${process.pid}`
    assert.match(String(outsideTmpSkip(inside, {})), /under \/tmp/)
    assert.match(String(outsideTmpSkip(inside, { CI: '' })), /under \/tmp/)
    assert.throws(() => outsideTmpSkip(inside, { CI: 'true' }), /must run, not skip/)
    assert.equal(outsideTmpSkip(userInfo().homedir, { CI: 'true' }), false)
  })

  it('starts every case with no real HOME or PATH', async () => {
    const parent = folderIn(tmpdir())
    const ran = await launch(parent, ['-e', 'console.log(JSON.stringify(process.env))'])
    const seen = JSON.parse(ran.stdout) as Record<string, string>
    // macOS adds one variable of its own to every process it starts
    delete seen['__CF_USER_TEXT_ENCODING']
    assert.deepEqual(Object.keys(seen).sort(), ['HOME', 'PATH', 'TMPDIR'])
    assert.equal(seen['HOME'], parent)
    assert.notEqual(seen['HOME'], userInfo().homedir)
    assert.equal(seen['PATH'], join(parent, 'empty-bin'))
    assert.deepEqual(readdirSync(seen['PATH'] as string), [])
  })
})
