import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  interactiveState,
  isClaudeProgram,
  parseProcessTable,
  pruneOwn,
} from '../../src/core/interactive.js'
import type { ProcInfo } from '../../src/core/interactive.js'

const row = (pid: number, ppid: number, pgid: number, name: string): ProcInfo => ({
  pid,
  ppid,
  pgid,
  name,
})

describe('reading the process table', () => {
  it('reads numbers and the program name, however it is padded or spelled', () => {
    const text = [
      '    1     0     1 /sbin/launchd',
      '  501     1   501 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      ' 2001   501  2001 /Users/riley/.local/bin/claude',
      '',
      '9 8 7 claude',
    ].join('\n')
    assert.deepEqual(parseProcessTable(text), [
      row(1, 0, 1, '/sbin/launchd'),
      row(501, 1, 501, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
      row(2001, 501, 2001, '/Users/riley/.local/bin/claude'),
      row(9, 8, 7, 'claude'),
    ])
  })

  it('says nothing was read when no line fits (an error message, another format)', () => {
    assert.equal(parseProcessTable(''), null)
    assert.equal(
      parseProcessTable('ps: illegal option -- o\nusage: ps [-AaCcEefhjlMmrSTvwXx]'),
      null,
    )
    assert.equal(parseProcessTable('PID COMMAND\nabc def'), null)
  })

  it('skips a line that does not fit and keeps the rest', () => {
    assert.equal(parseProcessTable('garbage\n1 0 1 init')?.length, 1)
  })
})

describe('what counts as Claude Code', () => {
  it('is a program called claude, or the native installer’s versioned binary', () => {
    assert.equal(isClaudeProgram('claude'), true)
    assert.equal(isClaudeProgram('/usr/local/bin/claude'), true)
    assert.equal(isClaudeProgram('/Users/riley/.local/share/claude/versions/2.1.331'), true)
    assert.equal(isClaudeProgram('/Applications/Claude.app/Contents/MacOS/Claude'), false)
    assert.equal(isClaudeProgram('claude-helper'), false)
    assert.equal(isClaudeProgram('/bin/zsh'), false)
    assert.equal(isClaudeProgram('node'), false)
  })
})

describe('is a session of the owner’s open', () => {
  const SELF = 100
  const shell = row(10, 1, 10, '/bin/zsh')

  it('is closed with no claude at all', () => {
    assert.equal(
      interactiveState([shell, row(SELF, 10, SELF, 'node')], { selfPid: SELF }),
      'closed',
    )
  })

  it('is open for a claude PRowlet did not start', () => {
    const table = [shell, row(SELF, 10, SELF, 'node'), row(300, 10, 300, '/opt/bin/claude')]
    assert.equal(interactiveState(table, { selfPid: SELF }), 'open')
  })

  it('does not count the claude PRowlet started, nor anything that claude started', () => {
    const table = [
      shell,
      row(SELF, 10, SELF, 'node'),
      row(200, SELF, 200, 'claude'), // the review, leading its own group
      row(201, 200, 200, 'claude'), // something it started
    ]
    assert.equal(interactiveState(table, { selfPid: SELF }), 'closed')
  })

  it('does not count a recorded process id or group, even once its parent is gone', () => {
    const orphan = [shell, row(400, 1, 400, 'claude')]
    assert.equal(interactiveState(orphan, { selfPid: SELF }), 'open')
    assert.equal(interactiveState(orphan, { selfPid: SELF, pids: new Set([400]) }), 'closed')
    assert.equal(interactiveState(orphan, { selfPid: SELF, groups: new Set([400]) }), 'closed')
    assert.equal(
      interactiveState([shell, row(401, 1, 400, 'claude')], {
        selfPid: SELF,
        groups: new Set([400]),
      }),
      'closed',
    )
  })

  it('still counts the owner’s claude when PRowlet itself runs inside it', () => {
    // PRowlet started from a terminal that a claude session also opened: that claude is its
    // ancestor, not its child.
    const table = [row(50, 1, 50, 'claude'), row(60, 50, 50, '/bin/zsh'), row(SELF, 60, 50, 'node')]
    assert.equal(interactiveState(table, { selfPid: SELF }), 'open')
  })

  it('finds an editor’s claude and a native-installer binary', () => {
    assert.equal(
      interactiveState([row(7, 1, 7, '/Users/riley/.local/share/claude/versions/2.1.331')], {
        selfPid: SELF,
      }),
      'open',
    )
  })

  it('survives a loop in the table', () => {
    const table = [row(5, 6, 5, 'claude'), row(6, 5, 6, 'x')]
    assert.equal(interactiveState(table, { selfPid: SELF }), 'open')
  })
})

describe('recorded ids that may have been reused', () => {
  it('drops ids that are gone, or that now belong to something other than a claude', () => {
    const table = [
      row(200, 100, 200, 'claude'),
      row(300, 1, 300, '/usr/bin/vim'),
      row(400, 1, 400, 'claude'),
    ]
    const pruned = pruneOwn(table, {
      pids: new Set([200, 300, 999]),
      groups: new Set([200, 300, 999]),
    })
    assert.deepEqual([...pruned.pids], [200])
    assert.deepEqual([...pruned.groups], [200])
  })

  it('does not let a reused pid hide the owner’s claude', () => {
    // PRowlet recorded 400 for a review that ended; 400 is now the owner's shell, which runs a claude.
    const own = { selfPid: 100, pids: new Set([400]) }
    const table = [row(100, 1, 100, 'node'), row(400, 1, 400, '-zsh'), row(410, 400, 410, 'claude')]
    assert.equal(interactiveState(table, own), 'open')
    // While 400 is still a claude, it and its children are PRowlet's own.
    const live = [
      row(100, 1, 100, 'node'),
      row(400, 100, 400, 'claude'),
      row(410, 400, 400, 'claude'),
    ]
    assert.equal(interactiveState(live, own), 'closed')
  })

  it('does not treat a recorded group as own once its leader is gone or reused', () => {
    const own = { selfPid: 100, groups: new Set([500]) }
    assert.equal(
      interactiveState([row(500, 1, 500, '-zsh'), row(600, 500, 500, 'claude')], own),
      'open',
    )
    assert.equal(interactiveState([row(600, 1, 777, 'claude')], own), 'open')
    assert.equal(
      interactiveState([row(500, 1, 500, 'claude'), row(600, 500, 500, 'claude')], own),
      'closed',
    )
  })
})
