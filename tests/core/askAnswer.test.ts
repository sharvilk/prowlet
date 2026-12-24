// The shape of an answer, the checks on its sources and the links built from them, on their own.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  ANSWER_MAX_CHARS,
  SOURCES_MAX,
  checkSources,
  cleanAnswerText,
  cutAnswer,
  droppedNote,
  fileLink,
  readAnswerShape,
  redactionCount,
} from '../../src/core/askAnswer.js'
import { isPlainPath } from '../../src/core/plainPath.js'
import type { AskSource, SourceFacts } from '../../src/core/askAnswer.js'

const ZW = String.fromCharCode(0x200b)
const good = { answer: 'It retries a 4xx.', sources: [], cannot_tell: false }
const shape = (value: unknown) => readAnswerShape(JSON.stringify(value))

describe('the answer shape', () => {
  it('takes exactly answer, sources and cannot_tell, bare or in a fence', () => {
    const read = shape({ ...good, sources: [{ kind: 'finding', id: 'f1' }, { kind: 'review' }] })
    assert.ok(read.ok)
    if (read.ok) {
      assert.equal(read.value.answer, 'It retries a 4xx.')
      assert.deepEqual(read.value.sources, [{ kind: 'finding', id: 'f1' }, { kind: 'review' }])
    }
    assert.ok(readAnswerShape('```json\n' + JSON.stringify(good) + '\n```').ok)
  })

  it('rejects the whole answer for any other shape', () => {
    const bad: unknown[] = [
      { ...good, extra: 1 },
      { answer: 'x', sources: [] },
      { ...good, answer: '   ' },
      { ...good, answer: 4 },
      { ...good, cannot_tell: 'no' },
      { ...good, sources: 'none' },
      { ...good, sources: [{ kind: 'file', path: 'a.ts' }] },
      { ...good, sources: [{ kind: 'file', path: 'a.ts', line: 0 }] },
      { ...good, sources: [{ kind: 'file', path: 'a.ts', line: 1, url: 'https://x' }] },
      { ...good, sources: [{ kind: 'finding', id: 'a b' }] },
      { ...good, sources: [{ kind: 'url', href: 'https://x' }] },
      { ...good, sources: [{ kind: 'review', id: 'r-1' }] },
    ]
    for (const value of bad) assert.equal(shape(value).ok, false, JSON.stringify(value))
    assert.equal(readAnswerShape('I think it is fine.').ok, false)
    assert.equal(readAnswerShape('').ok, false)
  })

  it('accepts 20 sources and rejects 21', () => {
    const many = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ kind: 'finding', id: `f${i}` }))
    assert.ok(shape({ ...good, sources: many(SOURCES_MAX) }).ok)
    assert.equal(shape({ ...good, sources: many(SOURCES_MAX + 1) }).ok, false)
  })

  it('rejects text that holds two different answers', () => {
    const two = `${JSON.stringify(good)}\n${JSON.stringify({ ...good, answer: 'other' })}`
    assert.equal(readAnswerShape(two).ok, false)
  })
})

const facts = (over: Partial<SourceFacts> = {}): SourceFacts => ({
  repo: 'acme/api',
  number: 7,
  headSha: 'a'.repeat(40),
  changedPaths: new Set(['src/retry.ts', 'src/my file#1.ts']),
  findings: new Map([
    ['F1', { title: 'The retry loses a header', file: 'src/retry.ts', numbered: true }],
  ]),
  entries: new Map([['c-1', 'https://github.com/acme/api/pull/7#issuecomment-11']]),
  reviewUrl: null,
  hasChecks: true,
  ...over,
})
const lines = async (path: string): Promise<number | null> =>
  path === 'src/retry.ts' ? 50 : path === 'src/my file#1.ts' ? 5 : null

describe('checking sources', () => {
  it('keeps a good source of each kind with a link built from its fields', async () => {
    const sources: AskSource[] = [
      { kind: 'file', path: 'src/retry.ts', line: 42 },
      { kind: 'finding', id: 'F1' },
      { kind: 'comment', id: 'c-1' },
      { kind: 'review' },
      { kind: 'check' },
    ]
    const { kept, dropped } = await checkSources(sources, facts(), lines)
    assert.equal(dropped, 0)
    assert.deepEqual(
      kept.map((s) => s.url),
      [
        `https://github.com/acme/api/blob/${'a'.repeat(40)}/src/retry.ts#L42`,
        null,
        'https://github.com/acme/api/pull/7#issuecomment-11',
        null,
        'https://github.com/acme/api/pull/7/checks',
      ],
    )
  })

  it('encodes every path segment of a file link', () => {
    assert.equal(
      fileLink('acme/api', 'b'.repeat(40), 'src/my file#1.ts', 3),
      `https://github.com/acme/api/blob/${'b'.repeat(40)}/src/my%20file%231.ts#L3`,
    )
  })

  it('drops and counts a path that escapes, an absolute path, a made-up file, a line past the end and unknown ids', async () => {
    const sources: AskSource[] = [
      { kind: 'file', path: '../x', line: 1 },
      { kind: 'file', path: '/etc/passwd', line: 1 },
      { kind: 'file', path: 'src/made-up.ts', line: 1 },
      { kind: 'file', path: 'src/retry.ts', line: 51 },
      { kind: 'file', path: 'src/retry.ts', line: 50 },
      { kind: 'finding', id: 'f9' },
      { kind: 'comment', id: 'c-9' },
    ]
    const { kept, dropped } = await checkSources(sources, facts(), lines)
    assert.deepEqual(kept, [
      {
        kind: 'file',
        path: 'src/retry.ts',
        line: 50,
        url: `https://github.com/acme/api/blob/${'a'.repeat(40)}/src/retry.ts#L50`,
      },
    ])
    assert.equal(dropped, 6)
  })

  it('compares a path as a string: a changed path that is only a prefix or a different spelling does not match', async () => {
    const sources: AskSource[] = [
      { kind: 'file', path: 'src/retry.t', line: 1 },
      { kind: 'file', path: './src/retry.ts', line: 1 },
      { kind: 'file', path: 'src//retry.ts', line: 1 },
      { kind: 'file', path: 'SRC/retry.ts', line: 1 },
      { kind: 'file', path: 'src/other.ts', line: 1 },
    ]
    // Every file reads as having 100 lines here, so only the changed-path rule can drop these.
    const everyFile = async (): Promise<number | null> => 100
    assert.equal((await checkSources(sources, facts(), everyFile)).dropped, 5)
  })

  it('holds no file source when there is no checkout, and no check source when the check runs were not read', async () => {
    const sources: AskSource[] = [
      { kind: 'file', path: 'src/retry.ts', line: 1 },
      { kind: 'check' },
      { kind: 'finding', id: 'F1' },
    ]
    const { kept, dropped } = await checkSources(
      sources,
      facts({ changedPaths: null, hasChecks: false }),
      lines,
    )
    assert.deepEqual(
      kept.map((s) => s.kind),
      ['finding'],
    )
    assert.equal(dropped, 2)
  })

  it('links the posted review, and keeps the same source named twice once', async () => {
    const url = 'https://github.com/acme/api/pull/7#pullrequestreview-9'
    const { kept, dropped } = await checkSources(
      [{ kind: 'review' }, { kind: 'review' }],
      facts({ reviewUrl: url }),
      lines,
    )
    assert.deepEqual(kept, [{ kind: 'review', url }])
    assert.equal(dropped, 0)
  })

  it('says how many were dropped', () => {
    assert.equal(droppedNote(0), null)
    assert.equal(droppedNote(1), '1 source could not be checked and is not shown.')
    assert.equal(droppedNote(3), '3 sources could not be checked and are not shown.')
  })
})

describe('cleaning the answer text', () => {
  it('removes a link, an image, HTML, a hidden character, a secret and a home path, and counts them', () => {
    const dirty = [
      'See [the docs](https://evil.example/a) and ![x](http://evil.example/i.png).',
      '<script>alert(1)</script> <b>bold</b>',
      `zero${ZW}width`,
      'token ghp_abcdefghijklmnopqrstuvwxyz0123456789ab',
      'file /Users/someone/.ssh/id_rsa',
    ].join('\n')
    const cleaned = cleanAnswerText(dirty)
    assert.ok(cleaned !== null)
    if (cleaned === null) return
    for (const gone of [
      'https://',
      'evil.example',
      '<script',
      '<b>',
      ZW,
      'ghp_abcdefghijklmnopqrstuvwxyz0123456789ab',
      '/Users/someone',
    ]) {
      assert.ok(!cleaned.text.includes(gone), `still holds ${gone}`)
    }
    assert.ok(redactionCount(cleaned.signals) >= 4)
  })

  it('leaves no carriage return in the text, however it got there, and keeps a line break a line break', () => {
    for (const [raw, expected] of [
      ['Safe to merge.\rrm -rf /', 'Safe to merge.rm -rf /'],
      ['x&#13;y', 'xy'],
      ['x&#x0d;y', 'xy'],
      ['x&#X0D;y', 'xy'],
      ['one\r\ntwo', 'one\ntwo'],
      ['one&#13;&#10;two', 'one\ntwo'],
    ] as const) {
      const cleaned = cleanAnswerText(raw)
      assert.equal(cleaned?.text.includes('\r'), false, raw)
      assert.equal(cleaned?.text, expected, raw)
    }
  })

  it('leaves plain text alone', () => {
    const cleaned = cleanAnswerText('It loops until the request succeeds.')
    assert.equal(cleaned?.text, 'It loops until the request succeeds.')
    assert.equal(cleaned === null ? -1 : redactionCount(cleaned.signals), 0)
  })
})

describe('the length cap', () => {
  it('keeps a short answer and cuts a long one at a paragraph', () => {
    assert.deepEqual(cutAnswer('short'), { text: 'short', cut: false })
    const paragraph = 'p'.repeat(9_000)
    const long = [paragraph, paragraph, paragraph].join('\n\n')
    const cut = cutAnswer(long)
    assert.equal(cut.cut, true)
    assert.equal(cut.text, [paragraph, paragraph].join('\n\n'))
    assert.ok(cut.text.length <= ANSWER_MAX_CHARS)
  })

  it('cuts text with no paragraph break at the cap, never inside a character', () => {
    const text = `${'a'.repeat(ANSWER_MAX_CHARS - 1)}\u{1F600}tail`
    const cut = cutAnswer(text)
    assert.equal(cut.cut, true)
    assert.equal(cut.text, 'a'.repeat(ANSWER_MAX_CHARS - 1))
  })
})

describe('a file name a page may repeat', () => {
  it('is plain text: punctuation is fine, markup, hidden characters, addresses and secrets are not', () => {
    for (const ok of ['src/a_b.ts', 'src/[id]/page.tsx', 'src/@types/x.d.ts', 'src/my file#1.ts'])
      assert.equal(isPlainPath(ok), true, ok)
    for (const bad of [
      'src/[x](http://e.test).ts',
      `src/a${String.fromCharCode(0x202e)}b.ts`,
      `src/a${ZW}b.ts`,
      'src/<img src=x>.ts',
      'src/`a`.ts',
      'src/a\nb.ts',
      'src/ghp_abcdefghijklmnopqrstuvwxyz0123456789ab.ts',
      '/Users/someone/.ssh/id_rsa',
    ])
      assert.equal(isPlainPath(bad), false, bad)
  })
})

describe('the stored text and the line counts', () => {
  it('keeps code readable and removes tags, links and images', () => {
    const code = 'status >= 400 && status < 500, a_b_c, *args, Map<string, number>'
    assert.equal(cleanAnswerText(code)?.text, code)
    const hostile = cleanAnswerText(
      '<script>x</script> &lt;img src=x&gt; [a](https://evil.test/a) ![i](http://evil.test/i.png)',
    )
    assert.ok(hostile !== null)
    for (const gone of ['<script', '<img', 'https://', 'http://', 'evil.test'])
      assert.ok(!hostile.text.includes(gone), gone)
  })

  it('counts a file once however many sources name it', async () => {
    let reads = 0
    const counted = async (): Promise<number | null> => {
      reads += 1
      return 50
    }
    const sources: AskSource[] = [
      { kind: 'file', path: 'src/retry.ts', line: 1 },
      { kind: 'file', path: 'src/retry.ts', line: 2 },
      { kind: 'file', path: 'src/retry.ts', line: 3 },
    ]
    const { kept } = await checkSources(sources, facts(), counted)
    assert.equal(kept.length, 3)
    assert.equal(reads, 1)
  })
})
