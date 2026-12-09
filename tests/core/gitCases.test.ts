import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { computeCoverage } from '../../src/core/coverage.js'
import { parseDiff } from '../../src/core/diffParse.js'
import { runPanelWithoutTrace as runPanel } from '../legacyPanel.js'
import type { PanelDeps, PanelRequest } from '../../src/core/panel.js'
import type { ProcessPort, Ran } from '../../src/core/ports.js'
import type { WorkspacePort } from '../../src/core/runner.js'
import type { TreeEntry } from '../../src/core/sanitize.js'
import type { ToolCall } from '../../src/core/streamRun.js'

// Twenty-three real `git diff -M` outputs (git 2.53, user and system configuration ignored), each with the
// changed-file list `git diff -M --name-only` printed for the same range. They are the cases where a
// file changed with no line of text to read: a link, a submodule, a mode change, a rename, an empty
// file, a known binary. The checkout the fake workspace lists holds every changed path as a regular file
// except the ones a case marks `notFile`: a link (the sanitizer removes it) and a submodule (an empty folder).
// git prints no Binary line for a rename at 100% or a mode change alone, so what the fake `fileFacts`
// answers for the case's path (`nul`: a NUL byte in the file; `executable`: an execute bit) stands in for the
// real checkout, as the file the case was built from would have it.

const ROOT = '/tmp/prowlet-ab12'
const dir = join(process.cwd(), 'tests/fixtures/gitdiffs')
const diffOf = (name: string): string => readFileSync(join(dir, `${name}.diff`), 'utf8')
const namesOf = (name: string): string[] =>
  readFileSync(join(dir, `${name}.names`), 'utf8')
    .split('\n')
    .filter(Boolean)

const ran = (stdout: string): Ran => ({
  exit: { code: 0, signal: null },
  stdout,
  stderr: '',
  timedOut: false,
  aborted: false,
  killed: false,
  truncated: false,
})

function stream(reads: string[]): string {
  const lines: unknown[] = [{ type: 'system', subtype: 'init' }]
  reads.forEach((path, i) => {
    lines.push({
      type: 'assistant',
      message: {
        content: [
          { type: 'tool_use', id: `t${i}`, name: 'Read', input: { file_path: `${ROOT}/${path}` } },
        ],
      },
    })
    lines.push({
      type: 'user',
      message: {
        content: [{ type: 'tool_result', tool_use_id: `t${i}`, is_error: false, content: 'x' }],
      },
    })
  })
  lines.push({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: JSON.stringify({ findings: [] }),
    total_cost_usd: 0.1,
  })
  return lines.map((line) => JSON.stringify(line)).join('\n')
}

/** Whether a required changed file is not covered in full; the gate no longer looks at it, an approval does. */
const unreadOf = (panel: { coverage: { required: { covered: boolean }[] } }): boolean =>
  panel.coverage.required.some((file) => !file.covered)

async function gateOf(
  name: string,
  reads: string[],
  tree: string[] = namesOf(name),
  extra: TreeEntry[] = [],
  treePaths: string[] = tree,
) {
  const processes: ProcessPort = {
    async run() {
      return ran(stream(reads))
    },
  }
  const workspace: WorkspacePort = {
    async checkout() {
      return { ok: true, value: { root: ROOT } }
    },
    async list() {
      return [...tree.map((path) => ({ path, kind: 'file' as const })), ...extra]
    },
    async kernelHits() {
      return []
    },
    async treePaths() {
      return treePaths
    },
    async fileFacts(_root, path) {
      const c = CASES.find((one) => one.name === name)
      if (c === undefined) return { regular: true, executable: false, hasNul: false }
      const here = path === c.path
      return {
        regular: true,
        executable: here && c.executable === true,
        hasNul: here && c.nul === true,
      }
    },
    async apply() {},
    async dispose() {},
  }
  const deps: PanelDeps = {
    processes,
    workspace,
    env: { HOME: '/h', PATH: '/p' },
    programs: { find: async () => '/opt/bin/claude' },
    claudeFile: '/opt/bin/claude',
    rng: { next: () => 0 },
  }
  const request: PanelRequest = {
    repoDir: '/repo',
    commit: 'c'.repeat(40),
    title: 't',
    body: 'b',
    commitMessages: ['m'],
    diff: diffOf(name),
    changedFiles: namesOf(name),
  }
  const result = await runPanel(deps, request)
  assert.ok(result.ok, JSON.stringify(result))
  return result.panel
}

type Case = {
  name: string
  what: string
  /** The path that has no text to read, and so decides the case. */
  path: string
  /** What the gate says when the lenses read only the ordinary text file. */
  unread: 'PASS' | 'STOP'
  /** What it says when they also read `path`. */
  read: 'PASS' | 'STOP'
  required: boolean
  /** The path is a link or a submodule on the new side, so the checkout has no regular file there. */
  notFile?: true
  /** The file in the checkout holds a NUL byte (a binary git printed no Binary line for). */
  nul?: true
  /** The file in the checkout has an execute bit. */
  executable?: true
}

const setsOf = (c: Case): { binaryByContent: Set<string>; executable: Set<string> } => ({
  binaryByContent: new Set(c.nul === true ? [c.path] : []),
  executable: new Set(c.executable === true ? [c.path] : []),
})

const treeOf = (c: Case): string[] =>
  namesOf(c.name).filter((p) => c.notFile !== true || p !== c.path)

const caseOf = (name: string): Case => {
  const found = CASES.find((c) => c.name === name)
  if (found === undefined) throw new Error(`no case ${name}`)
  return found
}

const CASES: Case[] = [
  {
    name: 'A',
    what: 'a png replaced by a link',
    path: 'logo.png',
    unread: 'STOP',
    read: 'STOP',
    required: true,
    notFile: true,
  },
  {
    name: 'A2',
    what: 'a link replaced by a png',
    path: 'logo.png',
    unread: 'STOP',
    read: 'STOP',
    required: true,
  },
  {
    name: 'B',
    what: 'a mode change only',
    path: 'run.sh',
    unread: 'STOP',
    read: 'PASS',
    required: true,
  },
  {
    name: 'C',
    what: 'a rename into a live folder',
    path: 'src/plugins/telemetry.js',
    unread: 'STOP',
    read: 'PASS',
    required: true,
  },
  {
    name: 'D',
    what: 'an empty new file',
    path: 'src/empty.ts',
    unread: 'STOP',
    read: 'PASS',
    required: true,
  },
  {
    name: 'F',
    what: 'a png renamed, unchanged',
    path: 'img/logo.png',
    unread: 'STOP',
    read: 'PASS',
    required: true,
    nul: true,
  },
  {
    name: 'G',
    what: 'a png changed',
    path: 'logo.png',
    unread: 'PASS',
    read: 'PASS',
    required: false,
  },
  {
    name: 'H',
    what: 'a new link named logo.png',
    path: 'logo.png',
    unread: 'STOP',
    read: 'STOP',
    required: true,
    notFile: true,
  },
  {
    name: 'I',
    what: 'a mode change and a move together',
    path: 'bin/tool.sh',
    unread: 'STOP',
    read: 'PASS',
    required: true,
  },
  {
    name: 'J',
    what: 'a file replaced by a submodule',
    path: 'vendor',
    unread: 'STOP',
    read: 'STOP',
    required: true,
    notFile: true,
  },
  {
    name: 'K',
    what: 'a submodule moved to another commit',
    path: 'vendor',
    unread: 'STOP',
    read: 'STOP',
    required: true,
    notFile: true,
  },
  {
    name: 'L',
    what: 'a text file with a NUL byte added as x.png',
    path: 'x.png',
    unread: 'PASS',
    read: 'PASS',
    required: false,
  },
  {
    name: 'R1',
    what: 'a link renamed to docs.md, unchanged (git prints no mode line)',
    path: 'docs.md',
    unread: 'STOP',
    read: 'STOP',
    required: true,
    notFile: true,
  },
  {
    name: 'R2',
    what: 'a submodule renamed to lib, unchanged (git prints no mode line)',
    path: 'lib',
    unread: 'STOP',
    read: 'STOP',
    required: true,
    notFile: true,
  },
  {
    name: 'N2',
    what: 'a png made executable, nothing else (git prints no Binary line)',
    path: 'logo.png',
    unread: 'STOP',
    read: 'STOP',
    required: true,
    nul: true,
    executable: true,
  },
  {
    name: 'X4',
    what: 'a png renamed at 100% and made executable',
    path: 'b.png',
    unread: 'STOP',
    read: 'STOP',
    required: true,
    nul: true,
    executable: true,
  },
  {
    name: 'X5',
    what: 'a woff2 made executable, nothing else',
    path: 'f.woff2',
    unread: 'STOP',
    read: 'STOP',
    required: true,
    nul: true,
    executable: true,
  },
  {
    name: 'X1',
    what: 'a jar renamed at 100%',
    path: 'lib/b.jar',
    unread: 'STOP',
    read: 'STOP',
    required: true,
    nul: true,
  },
  {
    name: 'X7',
    what: 'a pdf renamed at 100%',
    path: 'b.pdf',
    unread: 'STOP',
    read: 'STOP',
    required: true,
    nul: true,
  },
  {
    name: 'X2',
    what: 'a native library made executable, nothing else',
    path: 'lib/x.so',
    unread: 'STOP',
    read: 'STOP',
    required: true,
    nul: true,
    executable: true,
  },
  {
    name: 'X3',
    what: 'an extensionless binary made executable, nothing else',
    path: 'bin/tool',
    unread: 'STOP',
    read: 'STOP',
    required: true,
    nul: true,
    executable: true,
  },
  {
    name: 'N1b',
    what: 'a script with a NUL byte renamed to x.png at 100%',
    path: 'x.png',
    unread: 'STOP',
    read: 'STOP',
    required: true,
    nul: true,
  },
  {
    name: 'X6',
    what: 'a png renamed at 100%, mode unchanged',
    path: 'b.png',
    unread: 'STOP',
    read: 'PASS',
    required: true,
    nul: true,
  },
]

describe('real git diffs: deny by default', () => {
  for (const c of CASES) {
    describe(`${c.name}: ${c.what}`, () => {
      it(`${c.required ? 'requires' : 'does not require'} ${c.path}`, () => {
        const coverage = computeCoverage({
          changedPaths: namesOf(c.name),
          diff: parseDiff(diffOf(c.name)),
          toolCalls: [],
          root: ROOT,
          regularFiles: new Set(treeOf(c)),
          ...setsOf(c),
        })
        assert.equal(
          coverage.required.some((f) => f.path === c.path),
          c.required,
        )
        assert.equal(
          coverage.notOpened.some((f) => f.path === c.path && f.reason === 'binary'),
          !c.required,
        )
      })

      it(`${c.unread === 'STOP' ? 'leaves a file unread' : 'covers everything'} when the lenses read only the text files`, async () => {
        const text = namesOf(c.name).filter((p) => p === 'src/a.ts')
        const panel = await gateOf(c.name, text, treeOf(c))
        assert.equal(unreadOf(panel), c.unread === 'STOP')
        assert.deepEqual([panel.gate, panel.reasons], ['PASS', []])
      })

      it(`${c.read === 'STOP' ? 'leaves a file unread' : 'covers everything'} when the lenses read every changed path`, async () => {
        const panel = await gateOf(c.name, namesOf(c.name), treeOf(c))
        assert.equal(unreadOf(panel), c.read === 'STOP')
        assert.deepEqual([panel.gate, panel.reasons], ['PASS', []])
      })
    })
  }

  it('lists a link and a submodule as unreadable, never covered, even after a Read', () => {
    for (const name of ['A', 'H', 'J', 'K', 'R1', 'R2']) {
      const coverage = computeCoverage({
        changedPaths: namesOf(name),
        diff: parseDiff(diffOf(name)),
        toolCalls: namesOf(name).map((p): ToolCall => ({
          tool: 'Read',
          path: `${ROOT}/${p}`,
          offset: null,
          limit: null,
          ok: true,
        })),
        root: ROOT,
        regularFiles: new Set(treeOf(caseOf(name))),
        ...setsOf(caseOf(name)),
      })
      const link = coverage.required.find((f) => f.path === caseOf(name).path)
      assert.ok(link?.unreadable, name)
      assert.equal(link?.covered, false, name)
    }
  })

  it('a folder in the listing under a changed path is not a regular file', async () => {
    const folder = await gateOf('R2', namesOf('R2'), treeOf(caseOf('R2')), [
      { path: 'lib', kind: 'dir' },
    ])
    assert.equal(unreadOf(folder), true)
    assert.deepEqual([folder.gate, folder.reasons], ['PASS', []])
  })

  it('when nothing is left unread, every changed path is deleted, an exempt known binary, or covered', async () => {
    let passes = 0
    for (const c of CASES) {
      const all = namesOf(c.name)
      for (const reads of [[], all.filter((p) => p === 'src/a.ts'), all]) {
        const panel = await gateOf(c.name, reads, treeOf(c))
        if (unreadOf(panel)) continue
        passes++
        const settled = new Set([
          ...panel.coverage.notOpened.map((f) => f.path),
          ...panel.coverage.filesCovered,
        ])
        for (const path of all) assert.ok(settled.has(path), `${c.name}: ${path}`)
      }
    }
    assert.equal(passes, 10, 'the property must be tried on the ten real passes')
  })
})

// Twin paths: two paths of the commit's tree that differ only in case or Unicode form are one file on
// macOS, kept under one name with the bytes of whichever twin git wrote last. The fixtures are real git
// trees (`twins.sh` builds them); the fake checkout lists the changed path itself and answers `fileFacts`
// as a harmless text file, which is what the disk holds when the unchanged twin was written last.
describe('real git trees with twin paths', () => {
  const treeOf = (name: string): string[] =>
    readFileSync(join(dir, `${name}.tree`), 'utf8')
      .split('\n')
      .filter(Boolean)
  const TWINS: Array<[string, string]> = [
    ['Y5', 'a binary renamed to the NFD spelling beside an unchanged NFC text file'],
    ['Y5t', 'a new NFD file that runs a program beside a harmless NFC twin'],
    ['Y15', 'a binary renamed into Dir/ beside dir/x.so'],
    ['Y16', 'a binary renamed into an NFD folder beside the NFC folder'],
    ['Y17', 'a new Dir/x.ts that runs a program beside a harmless dir/x.ts'],
    ['Y18', 'a binary renamed into folder ß beside folder ẞ'],
    ['Y18t', 'a new ß/x.ts beside a harmless ẞ/x.ts'],
  ]
  for (const [name, what] of TWINS) {
    it(`${name} (${what}) is left unread even when the lenses read every changed path`, async () => {
      const panel = await gateOf(name, namesOf(name), namesOf(name), [], treeOf(name))
      assert.equal(unreadOf(panel), true)
      assert.deepEqual([panel.gate, panel.reasons], ['PASS', []])
      const twin = panel.coverage.required.find((f) => f.path !== 'src/a.ts')
      assert.equal(twin?.unreadable, 'not-a-file')
      assert.equal(twin?.covered, false)
    })
  }

  it('a twin pair that the change does not touch does not stop an ordinary change', async () => {
    assert.equal(treeOf('Yn').length, 3)
    const panel = await gateOf('Yn', ['src/a.ts'], namesOf('Yn'), [], treeOf('Yn'))
    assert.deepEqual([panel.gate, panel.reasons], ['PASS', []])
  })
})
