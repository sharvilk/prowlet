import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { validateFindings } from '../../src/core/findings.js'
import { parseDiff } from '../../src/core/diffParse.js'
import { redactSecrets } from '../../src/core/redact.js'
import { diagramBlock } from '../../src/core/reviewText.js'
import { hasCommandLine } from '../../src/core/markup.js'

const x = (n: number): string => 'Ab1'.repeat(40).slice(0, n)

describe('more secret shapes', () => {
  const secrets = [
    `npm_${x(36)}`,
    `AIza${x(35)}`,
    `sk_live_${x(24)}`,
    `rk_live_${x(24)}`,
    `https://hooks.slack.com/services/T${x(8).toUpperCase()}/B${x(8).toUpperCase()}/${x(24)}`,
    `glpat-${x(20)}`,
  ]
  it('takes each one out', () => {
    for (const secret of secrets) {
      const done = redactSecrets(`use ${secret} here`)
      assert.equal(done.count, 1, secret)
      assert.ok(!done.text.includes(secret))
    }
  })
  it('leaves look-alikes', () => {
    for (const text of [
      'npm_config_update_notifier',
      'npm_lifecycle_event',
      'AIzaShort',
      'sk_live_...',
      'https://hooks.slack.com/services/',
      'glpat-xxxx',
      'task_live_updates_for_everyone_here',
      'eyJhbGciOiJIUzI1NiJ9 alone',
    ]) {
      assert.equal(redactSecrets(text).text, text)
    }
  })
  it('still finds a secret under a very long name', () => {
    const name = `${'a'.repeat(300)}_password`
    assert.equal(redactSecrets(`${name} = "hunter2hunter2"`).count, 1)
    assert.equal(redactSecrets('note: password=abc12345xyz').count, 1)
  })
})

const diff = parseDiff(
  [
    'diff --git a/src/a.ts b/src/a.ts',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1 +1 @@',
    '-x',
    '+y',
    '',
  ].join('\n'),
)
const read = (over: Record<string, unknown>) => {
  const done = validateFindings(
    {
      findings: [
        {
          id: 'F1',
          severity: 'minor',
          category: 'tests',
          path: 'src/a.ts',
          line: 1,
          title: 'A title',
          body: 'A body',
          ...over,
        },
      ],
    },
    diff,
    { pass: 'reviewer', lens: 'tests' },
  )
  assert.ok(done.ok, done.ok ? '' : done.rejection.detail)
  return done.value.findings[0]!
}
const COMMANDS = ['box\n/approve\nend', '  /lgtm', '> !merge', '1. @bot merge']

describe('no line of posted code starts a bot command', () => {
  it('keeps a diagram and evidence aligned behind a visible prefix, and drops such a suggestion', () => {
    for (const text of COMMANDS) {
      const got = read({ diagram: text, evidence: text, suggestion: text })
      assert.ok(!hasCommandLine(got.evidence ?? ''), got.evidence ?? '')
      assert.ok(got.evidence?.split('\n').every((line) => line.startsWith('| ')))
      assert.equal(got.suggestion, null)
      const block = diagramBlock(got.diagram ?? '')
      assert.ok(!hasCommandLine(block), block)
    }
  })
  it('leaves ordinary code and drawings alone', () => {
    const got = read({ evidence: 'a = 1 // note', suggestion: 'a = 2', diagram: 'a --> b' })
    assert.deepEqual([got.evidence, got.suggestion], ['a = 1 // note', 'a = 2'])
    assert.ok(diagramBlock('a -> b').includes('\na -> b\n'))
  })
})

describe('the cleaners take linear time', () => {
  const units = [
    'a.',
    'a-',
    'eyJ',
    '`',
    '``a',
    'password=',
    'a://b:',
    '://',
    'aws',
    '-----BEGIN ',
    'sk-',
    'AKIA',
    'www.',
    'http://',
    '[',
    '](',
    '<',
    '&',
    '@a ',
    '#1 ',
    '*',
    '_',
    '\\',
    'a@',
    '.',
    '-',
    '!',
    '/',
    'npm_',
    'a: ',
    ' ',
    '\n',
  ]
  const fill = (unit: string, n: number): string =>
    unit.repeat(Math.ceil(n / unit.length)).slice(0, n)

  // Linear cleaners take some tens of milliseconds here and quadratic ones took seconds; the bounds leave room
  // for a slow runner.
  it('reads a finding of 6,000 characters in a fraction of a second', () => {
    for (const unit of units) {
      const body = fill(unit, 6000)
      const start = performance.now()
      validateFindings(
        {
          findings: [
            {
              id: 'F1',
              severity: 'minor',
              category: 'tests',
              path: 'src/a.ts',
              line: 1,
              title: 'A title',
              body,
            },
          ],
        },
        diff,
        { pass: 'reviewer', lens: 'tests' },
      )
      const ms = performance.now() - start
      assert.ok(ms < 400, `${JSON.stringify(unit)} took ${Math.round(ms)} ms`)
    }
  })

  it('looks for secrets in 65,536 characters in well under a second', () => {
    for (const unit of units) {
      const text = fill(unit, 65536)
      const start = performance.now()
      redactSecrets(text)
      const ms = performance.now() - start
      assert.ok(ms < 1000, `${JSON.stringify(unit)} took ${Math.round(ms)} ms`)
    }
  })
})
