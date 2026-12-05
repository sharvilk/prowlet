import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  findViolations,
  foldName,
  isInstructionName,
  planSanitize,
} from '../../src/core/sanitize.js'
import type { SanitizeAction, TreeEntry } from '../../src/core/sanitize.js'

const file = (path: string): TreeEntry => ({ path, kind: 'file' })
const dir = (path: string): TreeEntry => ({ path, kind: 'dir' })
const link = (path: string, target: string): TreeEntry => ({ path, kind: 'symlink', target })

const renames = (actions: SanitizeAction[]) =>
  actions.flatMap((a) => (a.type === 'rename' ? [`${a.from} -> ${a.to}`] : []))
const removed = (actions: SanitizeAction[]) =>
  actions.flatMap((a) => (a.type === 'remove' ? [a.path] : []))

describe('planSanitize', () => {
  it('renames instruction files at every depth and in any letter case', () => {
    const actions = planSanitize([
      file('CLAUDE.md'),
      file('agents.MD'),
      file('Claude.Local.md'),
      dir('src'),
      dir('src/deep'),
      file('src/deep/AGENTS.md'),
      file('.mcp.json'),
      file('src/app.js'),
    ])
    assert.deepEqual(renames(actions).sort(), [
      '.mcp.json -> prowlet-inert-mcp.json',
      'CLAUDE.md -> prowlet-inert-CLAUDE.md',
      'Claude.Local.md -> prowlet-inert-Claude.Local.md',
      'agents.MD -> prowlet-inert-agents.MD',
      'src/deep/AGENTS.md -> src/deep/prowlet-inert-AGENTS.md',
    ])
  })

  it('renames .claude folders, and what is inside them first', () => {
    const actions = planSanitize([
      dir('.claude'),
      dir('.claude/rules'),
      file('.claude/rules/CLAUDE.md'),
      file('.claude/settings.json'),
      dir('pkg'),
      dir('pkg/.CLAUDE'),
      file('pkg/.CLAUDE/x'),
    ])
    assert.deepEqual(renames(actions), [
      '.claude/rules/CLAUDE.md -> .claude/rules/prowlet-inert-CLAUDE.md',
      'pkg/.CLAUDE -> pkg/prowlet-inert-CLAUDE',
      '.claude -> prowlet-inert-claude',
    ])
  })

  it('never renames onto a name that exists, letter case aside', () => {
    const actions = planSanitize([
      file('CLAUDE.md'),
      file('PROWLET-INERT-claude.md'),
      file('agents.md'),
    ])
    assert.deepEqual(renames(actions), [
      'CLAUDE.md -> prowlet-inert-CLAUDE.md-2',
      'agents.md -> prowlet-inert-agents.md',
    ])
  })

  it('leaves ordinary files and look-alike names alone', () => {
    assert.deepEqual(
      planSanitize([
        file('README.md'),
        file('CLAUDE.md.bak'),
        file('docs/claude.md.txt'),
        file('.claudeignore'),
      ]),
      [],
    )
  })

  it('removes every link, whatever it points at, and keeps the files', () => {
    const actions = planSanitize([
      file('real.txt'),
      dir('d'),
      file('d/f'),
      link('abs', '/etc/passwd'),
      link('a', '../x'),
      link('inside', 'real.txt'),
      link('d/dir', '..'),
      link('two', 'inside'),
      link('CLAUDE.md', 'real.txt'),
    ])
    assert.deepEqual(removed(actions).sort(), ['CLAUDE.md', 'a', 'abs', 'd/dir', 'inside', 'two'])
    assert.deepEqual(renames(actions), [])
  })

  it('renames a name the file system folds onto an instruction name (long s, full-width letters, any case)', () => {
    const names = [
      'AGENT\u017f.md',
      '.mcp.j\u017fon',
      '\uff23LAUDE.md',
      'CLAUDE.LOCAL.md',
      '.CL\u0041UDE',
    ]
    const actions = planSanitize(names.map((n, i) => file(`d${i}/${n}`)))
    assert.equal(renames(actions).length, names.length)
    for (const name of names) assert.ok(isInstructionName(name), name)
    assert.deepEqual(findViolations(names.map((n) => file(n))).length, names.length)
    assert.equal(foldName('\u212a'), 'k')
    assert.equal(foldName('\u1e9e'), foldName('\u00df'))
    assert.equal(foldName('\u00df'), foldName('ss'))
    assert.equal(foldName('\u1e9e'), 'ss')
    assert.ok(!isInstructionName('AGENT.md'))
    assert.ok(!isInstructionName('CLAUDE.md.bak'))
  })

  it('does not rename onto a folded twin of the new name', () => {
    const actions = planSanitize([file('CLAUDE.md'), file('PROWLET-INERT-CLAUDE.MD')])
    assert.deepEqual(renames(actions), ['CLAUDE.md -> prowlet-inert-CLAUDE.md-2'])
  })
})

describe('dotenv and bunfig names', () => {
  it('renames .env, every .env.<suffix> and bunfig.toml at every depth, in any case', () => {
    const names = ['.env', '.env.local', '.env.production', '.env.development.local', '.ENV.Test']
    const tree = [
      ...names.map((n) => file(n)),
      file('x/y/.env'),
      file('bunfig.toml'),
      file('x/BunFig.TOML'),
      file('.bunfig.toml'),
    ]
    const plan = renames(planSanitize(tree))
    assert.equal(plan.length, tree.length)
    assert.ok(plan.includes('.env.local -> prowlet-inert-env.local'))
    assert.ok(plan.includes('x/y/.env -> x/y/prowlet-inert-env'))
    assert.ok(plan.includes('.bunfig.toml -> prowlet-inert-bunfig.toml'))
    assert.ok(plan.includes('bunfig.toml -> prowlet-inert-bunfig.toml-2'))
    assert.equal(findViolations(tree).length, tree.length)
  })

  it('leaves look-alike names alone', () => {
    for (const name of [
      '.envrc',
      'env',
      'environment.ts',
      'env.d.ts',
      'dotenv.js',
      'bunfig.toml.bak',
      'my.env',
    ]) {
      assert.ok(!isInstructionName(name), name)
    }
  })

  it('folds look-alike spellings onto the same names', () => {
    const fullWidthE = String.fromCodePoint(0xff45)
    assert.ok(isInstructionName(`.${fullWidthE}nv`))
    assert.ok(isInstructionName(`.${fullWidthE}nv.local`))
  })
})

describe('findViolations', () => {
  it('is empty for a sanitized tree and names what is left otherwise', () => {
    assert.deepEqual(findViolations([file('prowlet-inert-CLAUDE.md'), file('a.js')]), [])
    const left = findViolations([file('x/.Claude'), link('o', '../x')])
    assert.deepEqual(
      left.map((v) => v.path),
      ['x/.Claude', 'o'],
    )
  })

  it('is what planSanitize leaves behind: applying the plan clears every violation', () => {
    const tree = [
      file('CLAUDE.md'),
      dir('.claude'),
      file('.claude/a'),
      link('out', '/etc'),
      dir('s'),
      file('s/AGENTS.md'),
      link('s/l', '../CLAUDE.md'),
    ]
    assert.ok(findViolations(tree).length > 0)
    const actions = planSanitize(tree)
    const gone = new Set(removed(actions))
    const moved = new Map(
      actions.flatMap((a) => (a.type === 'rename' ? [[a.from, a.to] as const] : [])),
    )
    const after = tree
      .filter((e) => !gone.has(e.path))
      .map((e) => {
        let path = e.path
        for (const [from, to] of moved) {
          if (path === from) path = to
          else if (path.startsWith(`${from}/`)) path = to + path.slice(from.length)
        }
        return { ...e, path }
      })
    assert.deepEqual(findViolations(after), [])
  })
})
