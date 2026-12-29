// Every nit of a posted review in one closed section: the layout of the section, where it sits against the footer and
// the marker, the setting that turns it off, the draft that never folds, hostile titles, the size limit, and the
// refusal of an inline line.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { Finding } from '../../src/core/findings.js'
import { readMarker, markerFor } from '../../src/core/marker.js'
import { asCleanedFinding, publish } from '../../src/core/publisher.js'
import type {
  ApproveInput,
  CommentInput,
  DraftInput,
  LivePull,
  PublishFindings,
} from '../../src/core/publisher.js'
import type { StateNote } from '../../src/core/prState.js'
import type { WriteFailure } from '../../src/core/review-writer-types.js'
import { finding, scrubbed } from '../findingFixtures.js'
import { fakeWriter } from '../fakeWriter.js'
import { renderGfm, renderingProblems } from '../gfm.js'
import { fileLink, withoutOwnMarkup } from '../helpers/reviewBody.js'

const HEAD = '0123456789abcdef0123456789abcdef01234567'
const MARKER = markerFor(HEAD) ?? ''
const OWNER = 'octocat'
const REPO = 'octo/hello-world'

const OPEN: LivePull = {
  repo: REPO,
  number: 12,
  state: 'open',
  merged: false,
  draft: false,
  headSha: HEAD,
  labels: [],
  author: { login: 'riley', isBot: false },
  requestedUsers: [OWNER],
  requestedTeamIds: [],
  repositoryId: '5001',
}

const clean = (f: Finding) => {
  const made = asCleanedFinding(f)
  assert.ok(made !== null, `finding ${f.id} should be accepted`)
  return made
}

const nit = (id: string, over: Partial<Finding> = {}) =>
  clean(
    finding(id, { severity: 'nit', line: 4, title: `title ${id}`, body: `body ${id}.`, ...over }),
  )
const major = (id: string, over: Partial<Finding> = {}) =>
  clean(finding(id, { severity: 'major', line: 11, ...over }))

const findings = (over: Partial<PublishFindings> = {}): PublishFindings => ({
  blocking: [],
  questions: [],
  dropped: [],
  nits: [],
  ...over,
})

type Settings = { foldNits?: boolean; nitDetail?: 'short' | 'title' | 'full' }

const shared = (w: ReturnType<typeof fakeWriter>) => ({
  reviewedHead: HEAD,
  job: { repo: REPO, number: 12, head: HEAD },
  lensesRan: ['correctness'],
  footerStyle: 'names' as const,
  changedFiles: 3,
  notOpened: [],
  deleted: [],
  binary: [],
  stateNotes: [] as StateNote[],
  ownerLogin: OWNER,
  viewerLogin: OWNER,
  readPull: () => Promise.resolve(OPEN),
  writer: w.writer,
})

async function comment(
  list: PublishFindings,
  settings: Settings = {},
  decision: CommentInput['decision'] = { kind: 'comment', reason: 'findings' },
  w = fakeWriter(),
) {
  const input: CommentInput = {
    ...shared(w),
    ...settings,
    findings: list,
    decision,
    beforeSubmit: () => Promise.resolve(null),
    lookUpPosted: () => Promise.resolve(null),
  }
  const result = await publish(input)
  assert.equal(result.kind, 'posted')
  const call = w.commented()[0]
  assert.ok(call)
  return { call, result, w }
}

async function approval(list: PublishFindings, settings: Settings = {}) {
  const w = fakeWriter()
  const input: ApproveInput = {
    ...shared(w),
    ...settings,
    findings: list,
    decision: {
      kind: 'approve',
      reason: list.blocking.length > 0 ? 'approved_with_comments' : 'clean_pass_opted_in',
    },
    beforeApprove: () => Promise.resolve(null),
    logApproval: () => Promise.resolve('logged'),
    beforeSubmit: () => Promise.resolve(null),
    lookUpPosted: () => Promise.resolve(null),
  }
  const result = await publish(input)
  assert.equal(result.kind, 'approved')
  const call = w.approved()[0]
  assert.ok(call)
  return { call, result, w }
}

const footer = (checked: string): string[] => [
  `Posted by PRowlet for @${OWNER} · ${HEAD}`,
  `**Checked for** bugs (${checked})`,
  '',
  MARKER,
]

const at = (path: string, line?: number): string => fileLink(REPO, HEAD, path, line)

/** The list of one comment that is not ranked: a finding whose comment on its line says the rest. */
const COMMENTS_A = ['**💬 Comments**', '', `- title a: ${at('src/a.ts', 11)}`, '']

const lines = (...text: string[]): string => text.join('\n')

describe('nits in one closed section', () => {
  it('golden: no nit, no section', async () => {
    const { call } = await comment(findings({ blocking: [major('a')] }))
    assert.equal(call.body, lines('### 💬 One comment', '', ...COMMENTS_A, ...footer('1 found')))
    assert.ok(!call.body.includes('<details>'))
  })

  it('golden: one nit says "1 nit", is one line and is not an inline comment', async () => {
    const { call } = await comment(findings({ blocking: [major('a')], nits: [nit('n')] }))
    assert.equal(
      call.body,
      lines(
        '### 💬 One comment',
        '',
        ...COMMENTS_A,
        '<details>',
        '<summary>1 nit</summary>',
        '',
        `- ${at('src/a.ts', 4)} title n`,
        '',
        '</details>',
        '',
        ...footer('1 found, 1 nit'),
      ),
    )
    assert.deepEqual(
      call.comments.map((c) => c.body.split('\n')[0]),
      ['**major: title a**'],
    )
  })

  it('golden: eleven nits, anchored and not, one line each in the order given', async () => {
    const nits = Array.from({ length: 11 }, (_, i) =>
      i % 4 === 3
        ? nit(`n${i}`, { line: null, anchor: 'general', path: 'src/b.ts' })
        : nit(`n${i}`, { line: i + 1 }),
    )
    const { call } = await comment(findings({ blocking: [major('a')], nits }))
    const start = call.body.indexOf('<details>')
    const fold = call.body.slice(start, call.body.indexOf('</details>') + '</details>'.length)
    assert.equal(
      fold,
      lines(
        '<details>',
        '<summary>11 nits</summary>',
        '',
        `- ${at('src/a.ts', 1)} title n0`,
        `- ${at('src/a.ts', 2)} title n1`,
        `- ${at('src/a.ts', 3)} title n2`,
        `- ${at('src/b.ts')} title n3`,
        `- ${at('src/a.ts', 5)} title n4`,
        `- ${at('src/a.ts', 6)} title n5`,
        `- ${at('src/a.ts', 7)} title n6`,
        `- ${at('src/b.ts')} title n7`,
        `- ${at('src/a.ts', 9)} title n8`,
        `- ${at('src/a.ts', 10)} title n9`,
        `- ${at('src/a.ts', 11)} title n10`,
        '',
        '</details>',
      ),
    )
    assert.equal(call.comments.length, 1, 'only the major is inline')
    assert.match(call.body, /^\*\*Checked for\*\* bugs \(1 found, 11 nits\)$/m)
  })

  it('golden: a "No blocking findings" Comment with nits only', async () => {
    const { call } = await comment(
      findings({ nits: [nit('n'), nit('m', { line: null, anchor: 'general' })] }),
      {},
      { kind: 'comment', reason: 'no_blocking', notApproved: 'switch_off' },
    )
    assert.equal(
      call.body,
      lines(
        '### ✅ Nothing to fix',
        '',
        "All 3 files read, and nothing in them has to change. Not approved: approval is held by the reviewer's settings.",
        '',
        '<details>',
        '<summary>2 nits</summary>',
        '',
        `- ${at('src/a.ts', 4)} title n`,
        `- ${at('src/a.ts')} title m`,
        '',
        '</details>',
        '',
        ...footer('2 nits'),
      ),
    )
    assert.deepEqual(call.comments, [])
  })

  it('a Comment with only nits says nothing has to change and has them in the closed section', async () => {
    const { call } = await comment(findings({ nits: [nit('n'), nit('m')] }))
    assert.ok(
      call.body.startsWith(
        '### ✅ Nothing to fix\n\nAll 3 files read, and nothing in them has to change.\n\n<details>\n<summary>2 nits</summary>\n',
      ),
      call.body,
    )
    assert.deepEqual(call.comments, [])
  })

  it('golden: a clean approval with a nit', async () => {
    const { call } = await approval(findings({ nits: [nit('n')] }))
    assert.equal(
      call.body,
      lines(
        '### ✅ Approved',
        '',
        'Looks good. All 3 files read, and nothing in them has to change.',
        '',
        '<details>',
        '<summary>1 nit</summary>',
        '',
        `- ${at('src/a.ts', 4)} title n`,
        '',
        '</details>',
        '',
        ...footer('1 nit'),
      ),
    )
    assert.deepEqual(call.comments, [])
  })

  it('golden: an approval with comments keeps its minors inline and its nits folded', async () => {
    const minor = clean(finding('m', { severity: 'minor', line: 12 }))
    const { call } = await approval(findings({ blocking: [minor], nits: [nit('n'), nit('o')] }))
    assert.equal(
      call.body,
      lines(
        '### ✅ Approved',
        '',
        'Looks good. There is one small comment on the code, and it does not have to hold this up.',
        '',
        '<details>',
        '<summary>2 nits</summary>',
        '',
        `- ${at('src/a.ts', 4)} title n`,
        `- ${at('src/a.ts', 4)} title o`,
        '',
        '</details>',
        '',
        ...footer('1 found, 2 nits'),
      ),
    )
    assert.deepEqual(
      call.comments.map((c) => c.body.split('\n')[0]),
      ['**minor: title m**'],
    )
  })

  it('golden: nits beside a blocker, a question and an unanchored finding: the section is last of all of them', async () => {
    const general = major('g', { line: null, anchor: 'general', path: 'src/c.ts' })
    const { call } = await comment(
      findings({
        blocking: [major('a'), general],
        questions: [major('q', { line: 14 })],
        nits: [nit('n')],
      }),
    )
    const body = call.body
    for (const heading of ['**❓ A question**', '**💬 Comments**']) {
      const found = body.indexOf(heading)
      assert.ok(found >= 0 && found < body.indexOf('<details>'), `${heading}\n${body}`)
    }
    assert.ok(body.indexOf('</details>') < body.indexOf('Posted by PRowlet'))
    assert.ok(body.trimEnd().endsWith(MARKER))
  })

  it('a finding above a nit never goes in the section, a minor included', async () => {
    const minor = clean(finding('m', { severity: 'minor', line: null, anchor: 'general' }))
    const { call } = await comment(findings({ blocking: [minor], nits: [nit('n')] }))
    const fold = call.body.slice(call.body.indexOf('<details>'))
    assert.ok(!fold.includes('title m'), fold)
    assert.ok(
      call.body.includes(`**🟡 Can wait**\n\n- title m: ${at('src/a.ts')}\n  body m`),
      call.body,
    )
  })

  it('the marker stays the last line, after the section, and every reader still finds it', async () => {
    for (const settings of [{}, { nitDetail: 'short' as const }, { nitDetail: 'full' as const }]) {
      const { call } = await comment(
        findings({ blocking: [major('a')], nits: [nit('n')] }),
        settings,
      )
      assert.ok(call.body.lastIndexOf(MARKER) > call.body.lastIndexOf('</details>'))
      assert.equal(
        call.body
          .split('\n')
          .filter((l) => l.trim() !== '')
          .at(-1),
        MARKER,
      )
      assert.equal(readMarker(call.body, OWNER, OWNER), HEAD)
    }
  })

  it('the section is made the same way whatever the review is: its count is the one the footer gives', async () => {
    for (const n of [1, 2, 5]) {
      const nits = Array.from({ length: n }, (_, i) => nit(`n${i}`))
      const { call, result } = await comment(findings({ blocking: [major('a')], nits }))
      const word = n === 1 ? 'nit' : 'nits'
      assert.ok(call.body.includes(`<summary>${n} ${word}</summary>`))
      assert.ok(call.body.includes(`bugs (1 found, ${n} ${word})`), call.body)
      if (result.kind === 'posted') assert.deepEqual([result.inline, result.inBody], [1, n])
    }
  })
})

describe('nit_detail inside the section', () => {
  const folded = (): PublishFindings => {
    const kept = nit('n', { body: 'Rename it to match the file. The old name still works.' })
    const other = nit('o', { line: 40 })
    return findings({ blocking: [major('a')], nits: [kept], folded: { n: [other] } })
  }
  const ALSO = `The same goes for ${at('src/a.ts', 40)}.`

  it('"title" (the default) is the title, with the folded places under it', async () => {
    const { call } = await comment(folded())
    assert.ok(call.body.includes(`\n- ${at('src/a.ts', 4)} title n\n  ${ALSO}\n`), call.body)
    assert.ok(!call.body.includes('Rename it'))
  })

  it('"short" adds the first sentence beneath the line', async () => {
    const { call } = await comment(folded(), { nitDetail: 'short' })
    assert.ok(
      call.body.includes(
        `- ${at('src/a.ts', 4)} title n\n  Rename it to match the file.\n\n  ${ALSO}\n\n</details>`,
      ),
      call.body,
    )
    assert.ok(!call.body.includes('The old name'))
  })

  it('"full" adds the whole body beneath the line', async () => {
    const { call } = await comment(folded(), { nitDetail: 'full' })
    assert.ok(
      call.body.includes(
        `- ${at('src/a.ts', 4)} title n\n  Rename it to match the file. The old name still works.\n\n  ${ALSO}\n\n</details>`,
      ),
      call.body,
    )
  })

  it('a title that ends a sentence takes no extra full stop before the folded places', async () => {
    const f = findings({
      nits: [nit('n', { title: 'Is this used?' })],
      folded: { n: [nit('o', { line: 40 })] },
    })
    const { call } = await comment(f, {}, { kind: 'comment', reason: 'no_blocking' })
    assert.ok(call.body.includes(`- ${at('src/a.ts', 4)} Is this used?\n  ${ALSO}`), call.body)
  })
})

describe('a title that ends in an ellipsis or a closing bracket', () => {
  const ALSO = `The same goes for ${at('src/a.ts', 40)}.`
  for (const title of ['Rename it\u2026', 'Rename it (the old one)']) {
    it(`takes no extra full stop before the folded places: ${title}`, async () => {
      const f = findings({
        nits: [nit('n', { title })],
        folded: { n: [nit('o', { line: 40 })] },
      })
      const { call } = await comment(f, {}, { kind: 'comment', reason: 'no_blocking' })
      assert.ok(call.body.includes(`- ${at('src/a.ts', 4)} ${title}\n  ${ALSO}`), call.body)
    })
  }
})

describe('fold_nits = false', () => {
  it('golden: a nit with a line is a comment on it, and one without keeps its text in the closed section', async () => {
    const f = findings({
      blocking: [major('a')],
      nits: [nit('n', { line: 20 }), nit('m', { line: null, anchor: 'general' })],
    })
    const { call } = await comment(f, { foldNits: false, nitDetail: 'short' })
    assert.equal(
      call.body,
      lines(
        '### 💬 One comment',
        '',
        ...COMMENTS_A,
        '<details>',
        '<summary>1 nit</summary>',
        '',
        `- ${at('src/a.ts')} title m`,
        '  body m.',
        '',
        '</details>',
        '',
        ...footer('1 found, 2 nits'),
      ),
    )
    assert.deepEqual(
      call.comments.map((c) => c.body.split('\n')[0]),
      ['**major: title a**', '**nit: title n**'],
    )
  })

  it('golden: nits only, all of them comments on their lines: nothing is listed again', async () => {
    const { call } = await comment(
      findings({ nits: [nit('n', { line: 20 })] }),
      { foldNits: false },
      { kind: 'comment', reason: 'no_blocking', notApproved: 'switch_off' },
    )
    assert.ok(
      call.body.startsWith(
        "### ✅ Nothing to fix\n\nAll 3 files read, and nothing in them has to change. Not approved: approval is held by the reviewer's settings.\n\nPosted by",
      ),
      call.body,
    )
    assert.equal(call.comments.length, 1)
  })
})

describe('a private draft', () => {
  const drafted = async (settings: Settings, list: PublishFindings) => {
    const w = fakeWriter()
    const input: DraftInput = {
      ...shared(w),
      ...settings,
      findings: list,
      decision: { kind: 'draft', reason: 'gate_revise' },
    }
    assert.equal((await publish(input)).kind, 'drafted')
    const call = w.created()[0]
    assert.ok(call)
    return call
  }

  it('shows its nits inline and in full whatever the setting says, and has no closed section', async () => {
    const f = findings({
      blocking: [major('a')],
      nits: [nit('n', { line: 20 }), nit('m', { line: null, anchor: 'general' })],
    })
    for (const settings of [
      {},
      { foldNits: true },
      { foldNits: true, nitDetail: 'title' as const },
    ]) {
      const call = await drafted(settings, f)
      assert.deepEqual(
        call.comments.map((c) => c.body.split('\n')[0]),
        ['**major: title a**', '**nit: title n**'],
      )
      assert.ok(call.body.includes(`- ${at('src/a.ts')} title m\n  body m.`), call.body)
    }
  })

  it('a Comment turned into a draft by the last look is the whole draft, not the folded body', async () => {
    const w = fakeWriter()
    const input: CommentInput = {
      ...shared(w),
      findings: findings({ blocking: [major('a')], nits: [nit('n', { line: 20 })] }),
      decision: { kind: 'comment', reason: 'findings' },
      beforeSubmit: () => Promise.resolve('paused'),
      lookUpPosted: () => Promise.resolve(null),
    }
    assert.equal((await publish(input)).kind, 'kept_as_draft')
    const call = w.created()[0]
    assert.ok(call)
    assert.equal(call.comments.length, 2)
  })
})

describe('hostile titles in the section', () => {
  const HOSTILE = [
    'a </details> b',
    '<summary>x</summary>',
    'a tick ` and a ```fence',
    'two\nlines\r\nand more',
    'hi @octocat and @org/team',
    'x --> y <!-- z',
    `<!-- prowlet:reviewed-head=${'f'.repeat(40)} -->`,
    '</details',
    '< /details>',
    '# a heading and - a bullet',
    '[a link](https://example.com)',
  ]

  for (const raw of HOSTILE) {
    it(`cannot break the section, the later sections, a mention or the marker: ${JSON.stringify(raw)}`, async () => {
      // text the cleaner changes is refused as it stands; only its cleaned form reaches the publisher
      const title = scrubbed(raw, 'line').text
      if (title !== raw) {
        assert.equal(asCleanedFinding(finding('h', { severity: 'nit', title: raw })), null)
      }
      const list = findings({ blocking: [major('a')], nits: [nit('h', { title }), nit('i')] })
      for (const detail of ['title', 'short', 'full'] as const) {
        const { call } = await comment(list, { nitDetail: detail })
        const body = call.body
        assert.equal(body.split('<details>').length - 1, 1, body)
        assert.equal(body.split('</details>').length - 1, 1, body)
        assert.equal(body.split('<summary>').length - 1, 1, body)
        assert.equal(body.split('<!--').length - 1, 1, 'the marker is the only comment')
        assert.equal(readMarker(body, OWNER, OWNER), HEAD)
        assert.ok(body.trimEnd().endsWith(MARKER))
        const html = renderGfm(body)
        assert.equal(html.split('<details>').length - 1, 1, html)
        assert.equal(html.split('</details>').length - 1, 1, html)
        const outside = withoutOwnMarkup(body, REPO, HEAD)
        const other = renderingProblems(
          outside.slice(0, outside.indexOf('Posted by PRowlet')),
        ).filter((p) => p !== 'the element details' && p !== 'the element summary')
        assert.deepEqual(other, [], `${other.join('; ')}\n${html}`)
        // everything after the closing tag is the footer and the marker
        const after = body.slice(body.indexOf('</details>') + '</details>'.length)
        assert.equal(after.trim(), lines(...footer('1 found, 2 nits')).trim())
      }
    })
  }

  it('a one-line title stays one line even when a stray break reaches it', async () => {
    const f = findings({ nits: [{ ...nit('n'), title: 'broken\ntitle\u2028here' }] })
    // not a cleaned text: the publisher refuses it before it writes anything
    const w = fakeWriter()
    const input: CommentInput = {
      ...shared(w),
      findings: f,
      decision: { kind: 'comment', reason: 'no_blocking' },
      beforeSubmit: () => Promise.resolve(null),
      lookUpPosted: () => Promise.resolve(null),
    }
    assert.equal((await publish(input)).kind, 'bad_input')
    assert.deepEqual(w.calls, [])
  })
})

describe('the size limit', () => {
  const LONG = `${'word '.repeat(400)}ends here.`
  const many = (n: number) => Array.from({ length: n }, (_, i) => nit(`n${i}`, { body: LONG }))

  it('shortens nits first, inside the section, and says how many findings were cut to a title', async () => {
    const blocking = Array.from({ length: 20 }, (_, i) =>
      clean(finding(`b${i}`, { severity: 'major', line: null, anchor: 'general', body: LONG })),
    )
    const { call } = await comment(findings({ blocking, nits: many(40) }), { nitDetail: 'full' })
    assert.ok(call.body.length <= 60_000, String(call.body.length))
    // every blocker keeps its text; the nits are what was cut
    assert.equal(call.body.split(LONG).length - 1 >= 20, true)
    const notice = /This review is long, so (\d+) findings are shown by title only\./.exec(
      call.body,
    )
    assert.ok(notice, call.body.slice(0, 400))
    const cut = Number(notice[1])
    assert.ok(cut > 0 && cut <= 40)
    const fold = call.body.slice(call.body.indexOf('<details>'), call.body.indexOf('</details>'))
    assert.ok(fold.includes('<summary>40 nits</summary>'), 'the count of nits stays true')
    assert.equal(fold.split('\n').filter((l) => l.startsWith('- [')).length, 40)
    assert.ok(call.body.includes('bugs (20 found, 40 nits)'), call.body.slice(-600))
    assert.equal(
      call.body
        .split('\n')
        .filter((l) => l.trim() !== '')
        .at(-1),
      MARKER,
    )
    assert.ok(call.body.indexOf('</details>') < call.body.indexOf('Posted by PRowlet'))
  })

  it('very many nits with long paths and titles still post: the fold lists as many as fit and counts the rest', async () => {
    const longNit = (i: number) =>
      nit(`v${i}`, {
        path: `src/n${i}x/${'d'.repeat(280)}.ts`,
        title: `${'title '.repeat(60)}${i}`,
      })
    const blocking = Array.from({ length: 5 }, (_, i) =>
      clean(finding(`b${i}`, { severity: 'major', line: null, anchor: 'general' })),
    )
    const { call } = await comment(
      findings({ blocking, nits: Array.from({ length: 150 }, (_, i) => longNit(i)) }),
    )
    assert.ok(call.body.length <= 60_000, String(call.body.length))
    assert.ok(call.body.includes('bugs (5 found, 150 nits)'), call.body.slice(-600))
    const fold = call.body.slice(call.body.indexOf('<details>'), call.body.indexOf('</details>'))
    assert.ok(fold.includes('<summary>150 nits</summary>'), 'the count of nits stays true')
    const listed = fold.split('\n').filter((l) => l.startsWith('- [')).length
    assert.ok(listed > 0 && listed < 150, String(listed))
    assert.ok(fold.includes(`and ${150 - listed} more nits`), fold.slice(-200))
    // the first nits, in the order given, are the ones listed
    assert.ok(fold.includes('src/n0x/') && !fold.includes('src/n149x/'))
    // the blockers are not cut to make room for nits
    assert.ok(!call.body.includes('shown by title only'))
    assert.equal(
      call.body
        .split('\n')
        .filter((l) => l.trim() !== '')
        .at(-1),
      MARKER,
    )
  })

  it('a review that fits in full keeps every nit body and no notice', async () => {
    const { call } = await comment(
      findings({ nits: many(2) }),
      { nitDetail: 'full' },
      {
        kind: 'comment',
        reason: 'no_blocking',
      },
    )
    assert.ok(!call.body.includes('shown by title only'))
    assert.equal(call.body.split(LONG).length - 1, 2)
  })
})

describe('a refused inline line', () => {
  it('moves the inline comments into the body; the nits are already there and still in the section', async () => {
    const w = fakeWriter()
    let tries = 0
    w.commentWith(() => {
      tries += 1
      if (tries === 1) {
        const refusal: WriteFailure = { ok: false, kind: 'line_not_in_diff', message: 'fixed' }
        return refusal
      }
      return { ok: true, reviewId: 77 }
    })
    const { result } = await comment(
      findings({ blocking: [major('a')], nits: [nit('n')] }),
      {},
      { kind: 'comment', reason: 'findings' },
      w,
    )
    const [first, second] = w.commented()
    assert.equal(first?.comments.length, 1)
    assert.equal(second?.comments.length, 0)
    assert.ok(second?.body.includes(`- title a: ${at('src/a.ts', 11)}\n  body a`), second?.body)
    assert.equal(second?.body.split('<details>').length, 2)
    assert.equal(result.kind === 'posted' ? result.inline : -1, 0)
    assert.doesNotMatch(second?.body ?? '', /comments on the code/)
  })

  it('counts the inline comments of blockers only, and stops at the cap with no nit among them', async () => {
    const blocking = Array.from({ length: 70 }, (_, i) => major(`b${i}`, { line: 11 }))
    const { call, result } = await comment(findings({ blocking, nits: [nit('n')] }))
    assert.ok(call.comments.every((c) => c.body.startsWith('**major')))
    assert.equal(result.kind === 'posted' ? result.inline : -1, call.comments.length)
  })
})
