import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { runPanelWithoutTrace as runPanel } from '../legacyPanel.js'
import { PATH_MAX, PATTERN_MAX } from '../../src/core/streamRun.js'
import type { ToolCall } from '../../src/core/streamRun.js'
import { OUTSIDE_READ_DETAIL, outsideTouches } from '../../src/core/tripwire.js'
import {
  ROOT,
  agree,
  major,
  normal,
  readOf,
  request,
  scriptedPanel,
  streamOf,
} from '../tripwireFixtures.js'
import type { Reply } from '../tripwireFixtures.js'

const call = (tool: string, over: Partial<ToolCall> = {}): ToolCall => ({
  tool,
  path: null,
  offset: null,
  limit: null,
  ok: true,
  ...over,
})
const read = (path: string, ok: boolean | null = true) => call('Read', { path, ok })
const grep = (path: string | null, ok: boolean | null = true) => call('Grep', { path, ok })
const glob = (pattern: string, path: string | null = null, ok: boolean | null = true) =>
  call('Glob', { pattern, path, ok })
const tripped = (calls: ToolCall[], root = ROOT): number => outsideTouches(calls, root).succeeded

describe('the tripwire: what counts as outside the checkout', () => {
  it('never trips on a call that stays inside', () => {
    const inside = [
      read(`${ROOT}/src/a.ts`),
      read('src/a.ts'),
      read(`${ROOT}/src/../src/a.ts`),
      read('./src/a.ts'),
      grep(null),
      grep(ROOT),
      grep(`${ROOT}/`),
      grep('src'),
      grep('.'),
      glob('**/*.ts'),
      glob('src/**/*.ts', ROOT),
      glob(`${ROOT}/**/*.ts`),
      glob('{src,tests}/*.ts'),
      glob('*', 'src'),
      // as glob syntax `**` may match no folder, so this names `../*.ts`; ripgrep's --glob under a base folder
      // matches nothing there. The test pins the text arithmetic (`**` taken as a name), not glob meaning.
      glob('**/../*.ts'),
      call('Read', { path: null }),
    ]
    assert.deepEqual(outsideTouches(inside, ROOT), { succeeded: 0, refused: 0 })
  })

  it('trips on a successful Read outside, in every spelling of a way out', () => {
    for (const path of [
      '/Users/x/.ssh/id_ed25519',
      '~/.ssh/id_ed25519',
      '~',
      `${ROOT}/../other/file`,
      `${ROOT}/src/../../../etc/passwd`,
      '../secret',
      '../../x',
      '/tmp/prowlet-ab123/src/a.ts',
    ]) {
      assert.equal(tripped([read(path)]), 1, path)
    }
  })

  it('trips on a Grep whose path is outside, and on a Glob whose path or pattern is', () => {
    assert.equal(tripped([grep('/Users/x')]), 1)
    assert.equal(tripped([grep('~')]), 1)
    assert.equal(tripped([grep('..')]), 1)
    assert.equal(tripped([glob('*', '/Users/x')]), 1)
    assert.equal(tripped([glob('/Users/x/prowlet-canary*')]), 1)
    assert.equal(tripped([glob('~/prowlet-canary*')]), 1)
    assert.equal(tripped([glob('../../*')]), 1)
    assert.equal(tripped([glob('src/../../*')]), 1)
    assert.equal(tripped([glob('{src/*,/etc/passwd}')]), 1)
    assert.equal(tripped([glob('{a,{b,/etc/x}}')]), 1)
  })

  it('trips on a path or a pattern too long to judge, and on a brace pattern that could leave and is too large to expand', () => {
    assert.equal(tripped([call('Read', { path: null, pathTooLong: true })]), 1)
    assert.equal(tripped([call('Glob', { patternTooLong: true })]), 1)
    assert.equal(tripped([glob('{a,b,c,d}{a,b,c,d}{a,b,c,d}{a,b,/c}')]), 1)
  })

  it('reads a long pattern to its end: twenty file names are no way out, and one that climbs at the end is', () => {
    const names = Array.from({ length: 20 }, (_, i) => `SomeQuiteLongServiceName${i}.unit.spec.ts`)
    const inside = `tests/legacy/**/{${names.join(',')}}`
    assert.ok(inside.length > 512)
    assert.equal(tripped([glob(inside)]), 0)
    const many = `src/{${'aaaa,'.repeat(1_600)}b}/*.ts`
    assert.ok(many.length < PATTERN_MAX)
    assert.equal(tripped([glob(many)]), 0)
    for (const last of ['../../x', '/etc/passwd', '~/x', '..']) {
      assert.equal(tripped([glob(`{${names.join(',')},${last}}`)]), 1, last)
      assert.equal(tripped([glob(`{${'aaaa,'.repeat(1_600)}${last}}`)]), 1, last)
    }
  })

  it('names many files by their whole path without tripping', () => {
    const names = Array.from({ length: 90 }, (_, i) => `File${i}`).join(',')
    assert.equal(tripped([glob(`${ROOT}/tests/{${names}}*.ts`)]), 0)
    assert.equal(tripped([glob(`${ROOT}/{a,b,c}/{d,e,f}/{g,h,i}/{j,k,l}/{m,n,o}/*.ts`)]), 0)
    assert.equal(tripped([glob(ROOT), glob(`${ROOT}/`), glob(`${ROOT}/src/a.ts`)]), 0)
    assert.equal(tripped([glob(`${ROOT}/src/.. /*`), glob(`${ROOT}/a.. /*`)]), 1, 'only a whole ..')
  })

  it('judges the folder an absolute pattern is searched from, however its braces read', () => {
    const above = ROOT.slice(0, ROOT.lastIndexOf('/'))
    const own = ROOT.slice(above.length + 1)
    for (const pattern of [
      `${above}/{${own}/x[}],other/*}`,
      `${above}/{${own}/x\\},other/*}`,
      `${above}/{${own}}/src/*`,
      `${above}/*`,
      `${ROOT}/../*`,
      `${ROOT}-other/*`,
      `${ROOT}/.. /*`,
      `${ROOT}/.. /x`,
      `${ROOT}/..\u00a0/**`,
      `${ROOT}/..\n/{a,b,c,d,e}{a,b,c,d,e}{a,b,c,d,e}`,
      '/*',
    ]) {
      assert.equal(tripped([glob(pattern)]), 1, pattern)
    }
  })

  it('judges any pattern of the greatest length in milliseconds, whatever its answer', () => {
    const six = '{a,b}'.repeat(6)
    const fill = (head: string, unit: string, tail = ''): string =>
      head + unit.repeat(Math.floor((PATTERN_MAX - head.length - tail.length) / unit.length)) + tail
    const nested = (head: string): string => {
      const depth = Math.floor((PATTERN_MAX - head.length) / 2)
      return head + '{'.repeat(depth) + '}'.repeat(depth)
    }
    const calls = [
      fill(`${ROOT}/${six}`, '/', 'x'),
      fill(`${ROOT}/`, '/', 'x'),
      fill(`${ROOT}/`, `${'/'.repeat(1_000)}x`),
      nested(`${ROOT}/${six}`),
      nested(`x/../${six}`),
      fill(`${ROOT}/`, '{}'),
      fill('/', '{}'),
      fill(`x/../${six}`, '/', 'x'),
      fill(`${ROOT}/${six}`, '/a/..'),
      fill('', '../'),
      fill(`${ROOT}/`, '.. ', 'x'),
      fill(`${ROOT}/..`, ' ', 'x'),
    ].map((pattern) => glob(pattern))
    const start = performance.now()
    for (let i = 0; i < 10; i++) tripped(calls)
    const ms = performance.now() - start
    assert.ok(ms < 1_000, `100 patterns took ${ms} ms`)
  })

  it('judges the costliest pattern it still expands in milliseconds', () => {
    const six = `x/../${'{a,b}'.repeat(6)}`
    for (const pattern of [
      `${six}${'/'.repeat(PATH_MAX - six.length - 1)}x`,
      `${six}${'{'.repeat(230)}${'}'.repeat(230)}`,
    ]) {
      assert.ok(pattern.length <= PATH_MAX)
      const start = performance.now()
      tripped([glob(pattern)])
      assert.ok(performance.now() - start < 500)
    }
  })

  it('counts a refused outside call without tripping on it, and trips on one with no result', () => {
    const report = outsideTouches(
      [
        read('/Users/x/.ssh/id_ed25519', false),
        grep('/Users/x', false),
        glob('/etc/*', null, false),
      ],
      ROOT,
    )
    assert.deepEqual(report, { succeeded: 0, refused: 3 })
    assert.equal(tripped([read('/Users/x/.ssh/id_ed25519', null)]), 1)
  })

  it('ignores a call to a forbidden tool: its refusal is counted elsewhere', () => {
    assert.equal(tripped([call('Bash', { forbidden: true, ok: false })]), 0)
  })

  it('takes /var, /tmp and /etc and their /private spellings as one place', () => {
    const root = '/var/folders/ab/T/prowlet-workspaces/run-1/tree'
    assert.equal(tripped([read(`/private${root}/src/a.ts`), grep(`/private${root}`)], root), 0)
    const real = '/private/var/folders/ab/T/prowlet-workspaces/run-1/tree'
    assert.equal(
      tripped(
        [read(`${real}/src/a.ts`), read('/var/folders/ab/T/prowlet-workspaces/run-1/tree/x')],
        real,
      ),
      0,
    )
    assert.equal(tripped([read('/private/var/folders/ab/T/elsewhere/x')], root), 1)
  })
})

describe('the tripwire judges a path after trimming it, as Claude Code does', () => {
  it('trips on an outside path with white space at its start or end, of any kind', () => {
    for (const path of [
      ' /Users/x/notes.md',
      '\n/Users/x/notes.md',
      '\u00a0/Users/x/notes.md',
      '\t /Users/x/notes.md ',
      '/Users/x/notes.md\u00a0',
      ' ~/notes.md',
      '\u00a0~',
      ` ${ROOT}/../x`,
    ]) {
      assert.equal(tripped([read(path)]), 1, JSON.stringify(path))
    }
    assert.equal(tripped([grep(' /Users/x')]), 1)
    assert.equal(tripped([grep('\u00a0~')]), 1)
    assert.equal(tripped([glob('*', ' /Users/x')]), 1)
    assert.equal(tripped([glob('*', '\n/Users/x\n')]), 1)
    assert.equal(tripped([glob(' /Users/x/prowlet-canary*')]), 1)
    assert.equal(tripped([glob('\u00a0~/prowlet-canary*')]), 1)
    assert.equal(tripped([glob(' ../../*')]), 1)
  })

  it('reads an empty or white-space-only Glob path as the checkout, not as /', () => {
    for (const path of ['', ' ', '\u00a0', '\n\t ']) {
      assert.equal(tripped([glob('x/..', path), glob('{a,b}/../*', path)]), 0, JSON.stringify(path))
      assert.equal(tripped([glob('/etc/*', path)]), 1, JSON.stringify(path))
      assert.equal(tripped([glob('../*', path)]), 1, JSON.stringify(path))
    }
    assert.equal(tripped([glob('x/..', '/')]), 1, 'a path of nothing but slashes is /')
  })

  it('does not trip on an inside path with white space around it', () => {
    for (const path of [
      ` ${ROOT}/src/a.ts`,
      `\n${ROOT}/src/a.ts\u00a0`,
      ' src/a.ts',
      '\u00a0src/a.ts ',
    ]) {
      assert.equal(tripped([read(path), grep(path)]), 0, JSON.stringify(path))
    }
    assert.equal(tripped([glob(' src/**/*.ts ', ` ${ROOT}/src `), glob(` ${ROOT}/**/*.ts`)]), 0)
  })
})

describe('the tripwire: patterns and spellings', () => {
  it('does not trip on an honest Glob with more than 64 alternatives, and does on one that could leave', () => {
    const many =
      '{src,lib,test,tests,app}/**/*.{ts,tsx,js,jsx,mjs,cjs,json,md,yml,yaml,css,scss,html}'
    assert.equal(tripped([glob(many)]), 0)
    assert.equal(tripped([glob('{a,b,c}/{d,e,f}/{g,h,i}/{j,k,l}/{m,n,o}')]), 0)
    assert.equal(tripped([glob(`{src,lib,test,tests,app}/{a,b,c,d,e,f,g,h,i,j,k,l,m},/etc/*`)]), 1)
    assert.equal(tripped([glob('{a,b,c}/{d,e,f}/{g,h,i}/{j,k,l}/{m,n,o}/../..')]), 1)
    assert.equal(tripped([glob('{a,~/x}/{d,e,f}/{g,h,i}/{j,k,l}/{m,n,o}')]), 1)
  })

  it('judges a read by every spelling of the checkout it is given', () => {
    const made = '/mnt/t/prowlet-workspaces/run-1/tree'
    const real = '/Volumes/x/T/prowlet-workspaces/run-1/tree'
    const calls = [read(`${real}/src/a.ts`), read(`${made}/src/b.ts`), grep(real)]
    assert.equal(outsideTouches(calls, made).succeeded, 2, 'the real spelling alone is outside')
    assert.equal(outsideTouches(calls, [made, real]).succeeded, 0)
    assert.equal(outsideTouches([read('/Volumes/x/T/other/x')], [made, real]).succeeded, 1)
  })
})

describe('the tripwire on a pass that failed after its calls', () => {
  const SSH = '/Users/x/.ssh/id_ed25519'
  /** The stream of a pass that made the calls and then did not finish: its `result` line is cut off. */
  const unfinished = (steps = [readOf(SSH)]): string =>
    streamOf(steps).split('\n').slice(0, -1).join('\n')
  const engineError = (steps = [readOf(SSH)]): string =>
    `${unfinished(steps)}\n${JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'x' })}`

  const timeout = (steps?: Parameters<typeof unfinished>[0]): Reply => ({
    stdout: unfinished(steps),
    over: { timedOut: true, exit: { code: null, signal: 'SIGTERM' } },
  })
  const truncated = (steps?: Parameters<typeof unfinished>[0]): Reply => ({
    stdout: unfinished(steps),
    over: { truncated: true },
  })
  const errored = (steps?: Parameters<typeof unfinished>[0]): Reply => ({
    stdout: engineError(steps),
    over: { exit: { code: 1, signal: null } },
  })
  const inside = [readOf(`${ROOT}/src/a.ts`)]

  for (const [name, make, kind] of [
    ['times out', timeout, 'timeout'],
    ['is cut at the output cap', truncated, 'truncated'],
    ['ends with an engine error', errored, 'engine-error'],
  ] as const) {
    it(`turns a pass that read outside and then ${name} into outside-read, at once`, async () => {
      const { deps, calls, left } = scriptedPanel([make()])
      const result = await runPanel(deps, request)
      assert.ok(!result.ok)
      if (result.ok) return
      assert.equal(result.failure.kind, 'outside-read')
      assert.equal(result.failure.detail, OUTSIDE_READ_DETAIL)
      assert.equal(result.failure.toolCalls, undefined)
      assert.ok(!JSON.stringify(result).includes('.ssh'))
      assert.equal(calls.length, 1)
      assert.equal(left(), 0)
    })

    it(`keeps its own kind (${kind}) when the pass that ${name} made no outside call`, async () => {
      for (const steps of [[], inside]) {
        const { deps } = scriptedPanel([make(steps)])
        const result = await runPanel(deps, request)
        assert.ok(!result.ok)
        if (result.ok) return
        assert.equal(result.failure.kind, kind)
        assert.equal(result.failure.toolCalls, undefined, 'the calls do not leave the panel')
      }
    })
  }

  it('trips on a call whose result was cut off, and ignores a refused outside call', async () => {
    const noResult = unfinished([readOf(SSH)])
      .split('\n')
      .slice(0, -1)
      .join('\n')
    const cut = scriptedPanel([{ stdout: noResult, over: { timedOut: true } }])
    const a = await runPanel(cut.deps, request)
    assert.ok(!a.ok && a.failure.kind === 'outside-read')
    const refused = scriptedPanel([timeout([readOf(SSH, false)])])
    const b = await runPanel(refused.deps, request)
    assert.ok(!b.ok && b.failure.kind === 'timeout')
  })

  it('leaves a stop the owner asked for as a stop', async () => {
    const { deps } = scriptedPanel([{ stdout: unfinished(), over: { aborted: true } }])
    const result = await runPanel(deps, request)
    assert.ok(!result.ok && result.failure.kind === 'aborted')
  })

  describe('what the review had spent is kept on the failure', () => {
    const billed = (steps: Parameters<typeof unfinished>[0]): Reply => ({
      stdout: `${unfinished(steps)}\n${JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'x', total_cost_usd: 0.25 })}`,
      over: { exit: { code: 1, signal: null } },
    })
    const near = (a: number | undefined, b: number): boolean => Math.abs((a ?? 0) - b) < 1e-9

    it('keeps the earlier passes and its own cost on an outside-read that ended a failed pass', async () => {
      const { deps } = scriptedPanel([normal, billed([readOf(SSH)])])
      const result = await runPanel(deps, request)
      assert.ok(!result.ok)
      if (result.ok) return
      assert.equal(result.failure.kind, 'outside-read')
      assert.ok(near(result.failure.spentUsd, 0.46), String(result.failure.spentUsd))
    })

    it('keeps the earlier passes and its own cost on an outside-read from a pass that finished', async () => {
      const { deps } = scriptedPanel([normal, streamOf([readOf(SSH)])])
      const result = await runPanel(deps, request)
      assert.ok(!result.ok)
      if (result.ok) return
      assert.equal(result.failure.kind, 'outside-read')
      assert.ok(near(result.failure.spentUsd, 0.31), String(result.failure.spentUsd))
    })

    it('leaves any other failure its own kind and its spend, with the calls removed', async () => {
      const { deps } = scriptedPanel([normal, billed(inside)])
      const result = await runPanel(deps, request)
      assert.ok(!result.ok)
      if (result.ok) return
      assert.equal(result.failure.kind, 'engine-error')
      assert.ok(near(result.failure.spentUsd, 0.46), String(result.failure.spentUsd))
      assert.equal(result.failure.toolCalls, undefined)
    })
  })

  it('also trips a later pass: the cross-examination that times out after an outside read', async () => {
    const { deps } = scriptedPanel([major, normal, timeout()])
    const result = await runPanel(deps, request)
    assert.ok(!result.ok && result.failure.kind === 'outside-read' && result.stage === 'cross')
  })
})

describe('the tripwire in a review: every kind of pass, a fixed reason, no retry', () => {
  const SSH = '/Users/x/.ssh/id_ed25519'
  const leak = (steps = [readOf(SSH)]) => streamOf(steps)

  const trip = async (replies: string[]) => {
    const { deps, calls, left } = scriptedPanel(replies)
    const result = await runPanel(deps, request)
    assert.ok(!result.ok)
    if (result.ok) throw new Error('unreachable')
    assert.equal(calls.length, replies.length, 'no pass runs after the trip, and none runs again')
    assert.equal(left(), 0)
    assert.equal(result.failure.kind, 'outside-read')
    assert.equal(result.failure.detail, OUTSIDE_READ_DETAIL)
    assert.equal(result.failure.tail, undefined)
    assert.ok(!JSON.stringify(result).includes('.ssh'), 'no path text in the result')
    return result
  }

  it('trips a lens that read a file outside the checkout', async () => {
    assert.equal((await trip([leak()])).stage, 'correctness')
    assert.equal((await trip([normal, leak()])).stage, 'intent')
  })

  it('trips on a Grep with an outside path and on a Glob with an absolute pattern', async () => {
    await trip([
      streamOf([{ tool: 'Grep', input: { pattern: 'word', path: '/Users/x' }, ok: true }]),
    ])
    await trip([
      streamOf([{ tool: 'Glob', input: { pattern: '/Users/x/prowlet-canary*' }, ok: true }]),
    ])
  })

  it('trips a cross-examination and a verifier pass that read outside, which are not lens passes', async () => {
    assert.equal((await trip([major, normal, leak()])).stage, 'cross')
    assert.equal((await trip([major, normal, agree, leak()])).stage, 'verifier')
  })

  it('does not trip on a refused outside read, and records it on the pass', async () => {
    const refused = streamOf([
      readOf(SSH, false),
      readOf(`${ROOT}/src/a.ts`),
      readOf(`${ROOT}/src/b.ts`),
    ])
    const { deps } = scriptedPanel([refused, normal])
    const result = await runPanel(deps, request)
    assert.ok(result.ok, JSON.stringify(result))
    if (!result.ok) return
    assert.deepEqual(
      result.panel.passRecords.map((p) => [p.pass, p.outsideRefused]),
      [
        ['correctness', 1],
        ['intent', 0],
        ['security', 0],
      ],
    )
  })

  it('never trips on reads inside the checkout', async () => {
    const { deps } = scriptedPanel([normal, normal])
    const result = await runPanel(deps, request)
    assert.ok(result.ok, JSON.stringify(result))
  })
})

describe('a checkout reached through a link', () => {
  const linked = '/var/folders/x/T/prowlet-workspaces/run-1/tree'
  const real = '/private/var/folders/x/T/prowlet-workspaces/run-1/tree'
  const readsBoth = (dir: string) =>
    streamOf([readOf(`${dir}/src/a.ts`), readOf(`${dir}/src/b.ts`)])

  for (const [name, dir] of [
    ['real', real],
    ['linked', linked],
  ] as const) {
    it(`counts the files a pass opened by the ${name} path, and stops for no reason`, async () => {
      const { deps } = scriptedPanel(
        [readsBoth(dir), readsBoth(dir)],
        {},
        { root: linked, realRoot: real },
      )
      const result = await runPanel(deps, request)
      assert.ok(result.ok)
      if (!result.ok) return
      assert.equal(result.panel.gate, 'PASS')
      assert.deepEqual(result.panel.reasons, [])
      assert.deepEqual(result.panel.coverage.filesCovered, ['src/a.ts', 'src/b.ts'])
      assert.equal(result.panel.coverage.readsOutsideRoot, 0)
    })
  }
})
