// The `[limits]` defaults: every limit is off until set (`NO_LIMITS`), except the size of the repository's
// instruction files in a prompt, which has a default (`LIMITS_UNTIL_SET`); `describeLimits` shows only what differs
// from that.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  DEFAULT_ASKS_PER_DAY,
  DEFAULT_HISTORY_ROWS_KEPT,
  DEFAULT_NOTIFICATIONS_KEPT,
  DEFAULT_PROMPT_REPO_MEMORY_CHARS,
  LIMITS_UNTIL_SET,
  NO_LIMITS,
  describeLimits,
  resolveLimits,
} from '../../src/core/limits.js'
import { parseToml } from '../../src/core/toml.js'
import type { TomlTable } from '../../src/core/toml.js'

const resolved = (text: string) => {
  const issues: string[] = []
  const parsed = parseToml(text)
  assert.ok(parsed.ok)
  const limits = resolveLimits(parsed.parsed.value['limits'] as TomlTable, (where, why) =>
    issues.push(`${where} ${why}`),
  )
  return { limits, issues }
}

describe('the defaults of [limits]', () => {
  it('has NO_LIMITS all null, and four defaults beside it', () => {
    assert.ok(
      Object.entries(NO_LIMITS).every(([key, value]) => key === 'askScope' || value === null),
    )
    assert.equal(LIMITS_UNTIL_SET.promptRepoMemoryChars, DEFAULT_PROMPT_REPO_MEMORY_CHARS)
    assert.equal(DEFAULT_PROMPT_REPO_MEMORY_CHARS, 24_000)
    assert.equal(LIMITS_UNTIL_SET.historyRowsKept, DEFAULT_HISTORY_ROWS_KEPT)
    assert.equal(LIMITS_UNTIL_SET.notificationsKept, DEFAULT_NOTIFICATIONS_KEPT)
    assert.equal(LIMITS_UNTIL_SET.asksPerDay, DEFAULT_ASKS_PER_DAY)
    assert.equal(DEFAULT_ASKS_PER_DAY, 50)
    assert.deepEqual(
      {
        ...LIMITS_UNTIL_SET,
        promptRepoMemoryChars: null,
        historyRowsKept: null,
        notificationsKept: null,
        asksPerDay: null,
      },
      NO_LIMITS,
    )
  })

  it('keeps the history and the handled notifications to a finite number until set, and 0 turns that off', () => {
    assert.equal(resolveLimits(undefined, () => {}).historyRowsKept, 20_000)
    assert.equal(resolveLimits(undefined, () => {}).notificationsKept, 5_000)
    const off = resolved('[limits]\nhistory_rows_kept = 0\nnotifications_kept = 0\n').limits
    assert.deepEqual([off.historyRowsKept, off.notificationsKept], [null, null])
    assert.deepEqual(describeLimits(off), ['history_rows_kept = 0', 'notifications_kept = 0'])
  })

  it('starts from the defaults: no table, and a table without the key, give 24,000', () => {
    assert.equal(resolveLimits(undefined, () => {}).promptRepoMemoryChars, 24_000)
    assert.equal(resolved('[limits]\nmax_commits = 5\n').limits.promptRepoMemoryChars, 24_000)
  })
})

describe('describeLimits for prompt_repo_memory_chars', () => {
  it('says nothing at the default', () => {
    assert.deepEqual(describeLimits(resolved('[limits]\nmax_commits = 0\n').limits), [])
    assert.deepEqual(describeLimits(LIMITS_UNTIL_SET), [])
  })

  it('shows 0 when the owner turned the limit off', () => {
    const { limits } = resolved('[limits]\nprompt_repo_memory_chars = 0\n')
    assert.equal(limits.promptRepoMemoryChars, null)
    assert.deepEqual(describeLimits(limits), ['prompt_repo_memory_chars = 0'])
  })

  it('shows a custom size, and shows the default when written out as a custom value', () => {
    assert.deepEqual(
      describeLimits(resolved('[limits]\nprompt_repo_memory_chars = 5000\n').limits),
      ['prompt_repo_memory_chars = 5000'],
    )
    assert.deepEqual(
      describeLimits(resolved('[limits]\nprompt_repo_memory_chars = 24000\n').limits),
      [],
    )
  })

  it('shows every other limit as before: nothing when off, the value when set', () => {
    assert.deepEqual(describeLimits(NO_LIMITS), [
      'prompt_repo_memory_chars = 0',
      'history_rows_kept = 0',
      'notifications_kept = 0',
      'asks_per_day = 0',
    ])
    assert.deepEqual(describeLimits({ ...LIMITS_UNTIL_SET, maxCommits: 7 }), ['max_commits = 7'])
  })
})
