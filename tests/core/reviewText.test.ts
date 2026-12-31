// The text of a review, case by case. Every case has its golden file in tests/fixtures/review-text/, which is the text
// as GitHub would be given it. `UPDATE_GOLDEN=1` writes the files again.

import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { isScanHeldBody } from '../../src/core/approvalGates.js'
import { scrubText } from '../../src/core/findings.js'
import {
  REDACTED_NOTE,
  joinReview,
  SCAN_HELD_SENTENCE,
  reviewBlocks,
  takenBack,
  visibleText,
} from '../../src/core/reviewText.js'
import type { ReviewTextInput, TextFinding } from '../../src/core/reviewText.js'
import { renderGfm } from '../gfm.js'

const PROWLET_ADDRESS = 'https://github.com/sharvilk/prowlet'
const HEAD = `af2655d${'c'.repeat(33)}`

const finding = (
  title: string,
  path: string,
  line: number | null,
  more: Partial<TextFinding> = {},
): TextFinding => ({
  // as a finding arrives: cleaned, with its backticks and underscores escaped
  title: scrubText(title, 'line')?.text ?? title,
  path,
  line,
  endLine: null,
  text: null,
  fix: null,
  onLine: true,
  ...more,
})

const TWICE = finding('A retried refund pays the customer twice', 'src/billing/refund.ts', 42, {
  text: 'The comment on the line says this, so the review does not.',
  fix: 'The same for the fix.',
})
const NEGATIVE = finding('`amount_cents` can be negative', 'src/billing/refund.ts', 61)
const LIMIT = finding('The limit counts refused refunds too', 'src/api/routes.ts', 18)
const TABLE = finding('The job may start before its table is there', 'db/20261228_refunds.sql', 3, {
  onLine: false,
  text: 'The job starts with the deploy, and nothing in the repository says that the table is made first.',
})
const AMOUNT = finding('Old clients may still send `amount`', 'src/api/routes.ts', 18, {
  onLine: false,
})
const NITS = [
  finding('The log line names the wrong amount', 'src/billing/refund.ts', 88),
  finding('The example still uses the old field', 'README.md', 14),
]

const passes = (bugs = 0, flows = 0, promises = 0, security = 0): ReviewTextInput['passes'] => [
  { lens: 'correctness', found: bugs, questions: 0, nits: 0 },
  { lens: 'trace', found: flows, questions: 0, nits: 0 },
  { lens: 'intent', found: promises, questions: 0, nits: 0 },
  { lens: 'security', found: security, questions: 0, nits: 0 },
]

const read = (total: number, inFull = total): ReviewTextInput['read'] => ({
  total,
  inFull,
  diffOnly: [],
})

const base: ReviewTextInput = {
  result: 'comment',
  audience: 'posted',
  ownerLogin: 'riley',
  repo: 'acme/shop',
  head: HEAD,
  merged: null,
  askedAgain: false,
  tookBack: false,
  fixFirst: [],
  alsoFixFirst: [],
  toAnswer: [],
  questions: [],
  canWait: [],
  nits: [],
  ruledOut: [],
  since: null,
  setAside: { byOwner: 0, byNote: 0, cameBack: [] },
  notApproved: null,
  scan: null,
  hidden: null,
  read: read(12),
  passes: passes(),
  riskKinds: [],
  run: { passes: 7, minutes: 3 },
  team: { slug: 'engineering' },
  footerStyle: 'full',
  footerFiles: null,
  notes: [],
  titlesOnly: 0,
  redacted: false,
  prowletAddress: PROWLET_ADDRESS,
}

const review = (more: Partial<ReviewTextInput>): string =>
  joinReview(reviewBlocks({ ...base, ...more }))

const SOME_UNREAD: ReviewTextInput['read'] = {
  total: 19,
  inFull: 12,
  diffOnly: [
    ...['a', 'b', 'c', 'd', 'e'].map((n) => ({ path: `tests/billing/${n}.test.ts` })),
    { path: 'src/billing/README.md' },
    { path: 'src/billing/index.ts' },
  ],
  nothingToOpen: [{ path: 'src/billing/types.ts', why: 'deleted' }],
}

const CLOSED: ReviewTextInput['read']['nothingToOpen'] = [
  { path: 'src/old.ts', why: 'deleted' },
  { path: 'logo.png', why: 'binary' },
]

const CHECKING: ReviewTextInput['notApproved'] = { kind: 'checks_running', follows: true }

const APPROVED_COMMENTS: Partial<ReviewTextInput> = {
  result: 'approved_with_comments',
  canWait: [NEGATIVE, LIMIT, finding('The retry has no limit', 'src/billing/retry.ts', 12)],
  nits: NITS,
  read: read(20),
  passes: passes(1, 2),
}

const SECOND: Partial<ReviewTextInput> = {
  fixFirst: [TWICE],
  questions: [TABLE],
  canWait: [NEGATIVE, LIMIT],
  nits: NITS,
  since: {
    fixed: [{ title: 'The refund is not logged', cited: 'src/billing/log.ts:4' }],
    fixedCount: 2,
    allGone: true,
    othersOpen: false,
    openCount: 0,
  },
  passes: passes(1, 2),
}

const BIG: ReviewTextInput['read'] = {
  total: 400,
  inFull: 120,
  lightly: 80,
  inPart: 6,
  diffOnly: [],
  big: {
    lines: ['Read 120 of 400 files in full, 80 lightly and 6 in part.'],
    unread: [{ folder: 'vendor/', count: 194, of: 194 }],
    outOfMoney: true,
    nothingLooked: false,
  },
}

/** Every case, by the name of its golden file. */
const CASES: Readonly<Record<string, string>> = {
  'approved-with-small-comments': review(APPROVED_COMMENTS),
  'approved-nothing-to-say': review({ result: 'approved' }),
  'approved-later': review({ result: 'approved_later', commentsAbove: true }),
  'something-to-fix-second-review': review(SECOND),
  'only-questions': review({
    questions: [TABLE, AMOUNT],
    passes: [{ lens: 'correctness', found: 0, questions: 2, nits: 0 }, ...passes().slice(1)],
  }),
  'one-question': review({ questions: [TABLE] }),
  'nothing-has-to-be-fixed-first': review({
    canWait: [NEGATIVE, LIMIT, finding('The retry has no limit', 'src/billing/retry.ts', 12)],
    nits: NITS,
    notApproved: CHECKING,
    passes: passes(1, 2),
  }),
  'nothing-to-fix': review({
    nits: NITS,
    read: read(4),
    notApproved: { kind: 'because', reason: 'approving is not turned on for this repository' },
    passes: [{ lens: 'correctness', found: 0, questions: 0, nits: 2 }, ...passes().slice(1)],
  }),
  'not-everything-read': review({
    read: SOME_UNREAD,
    notApproved: { kind: 'unread' },
  }),
  'something-to-fix-while-checks-run': review({
    fixFirst: [TWICE],
    notApproved: CHECKING,
    passes: passes(1),
  }),
  'changes-requested': review({
    result: 'changes_requested',
    fixFirst: [TWICE],
    passes: passes(1, 2),
  }),
  'request-stands': review({
    result: 'request_stands',
    fixFirst: [TWICE],
    alsoFixFirst: [LIMIT],
  }),
  'request-stands-safety-scan': review({
    result: 'request_stands',
    fixFirst: [TWICE],
    scan: { places: null, more: 0 },
  }),
  'comments-not-ranked': review({
    unranked: true,
    canWait: [NEGATIVE, LIMIT, finding('The retry has no limit', 'src/billing/retry.ts', 12)],
    questions: [TABLE],
    nits: NITS,
    notApproved: CHECKING,
    passes: passes(1, 2),
  }),
  'one-comment-not-ranked': review({ unranked: true, canWait: [LIMIT], passes: passes(1) }),
  'request-taken-back': takenBack(
    'request',
    'the new commit no longer has the problems it rested on',
  ),
  'approval-taken-back': takenBack('approval', 'there are new commits since'),
  'needs-a-person-safety-scan': review({
    scan: { places: [{ path: 'src/car/brake.ts', line: 76 }], more: 0 },
    canWait: [LIMIT],
  }),
  'needs-a-person-hidden-characters': review({
    hidden: { places: [{ character: 'U+200B', path: 'src/car/brake.ts', line: 7 }], more: 2 },
  }),
  'your-own-pull-request': review({ audience: 'own', fixFirst: [TWICE], passes: passes(1, 2) }),
  'your-own-nothing-found': review({ audience: 'own' }),
  'merged-while-being-read': review({
    merged: { laterHead: false },
    fixFirst: [TWICE],
    passes: passes(1, 2),
  }),
  'merged-with-later-commits': review({ merged: { laterHead: true } }),
  'merged-with-small-findings': review({
    merged: { laterHead: false },
    canWait: [LIMIT],
    nits: NITS,
  }),
  'merged-read-in-part': review({ merged: { laterHead: false }, read: SOME_UNREAD }),
  'merged-large-nothing-read': review({
    merged: { laterHead: false },
    read: {
      ...BIG,
      inFull: 0,
      lightly: 0,
      inPart: 0,
      big: { ...BIG.big!, lines: ['Claude stopped answering.'], unread: [], nothingLooked: true },
    },
    passes: [],
    run: null,
  }),
  'merged-with-hidden-characters': review({
    merged: { laterHead: false },
    hidden: { places: [{ character: 'U+202E', path: 'src/a.ts', line: 3 }], more: 0 },
  }),
  'nothing-to-open-beside-read-files': review({
    read: { ...read(3), nothingToOpen: CLOSED },
  }),
  'only-deletes-and-binaries': review({ read: { ...read(0), nothingToOpen: CLOSED } }),
  'asked-for-again': review({ askedAgain: true, result: 'approved' }),
  'request-taken-back-in-a-review': review({ tookBack: true, canWait: [LIMIT] }),
  'set-aside': review({
    setAside: {
      byOwner: 2,
      byNote: 1,
      cameBack: [
        { title: 'The limit counts refused refunds too', severity: 'major', raised: 'severity' },
        { title: 'A token is written to the log', severity: 'minor', raised: 'security' },
      ],
    },
    canWait: [LIMIT],
  }),
  'private-draft-with-ruled-out': review({
    audience: 'private_draft',
    canWait: [NEGATIVE],
    ruledOut: [finding('The lock is never released', 'src/billing/lock.ts', 9, { onLine: false })],
    notes: ['Approval is not switched on for this repository.'],
  }),
  'big-read-in-parts': review({ read: BIG, canWait: [LIMIT] }),
  'big-nothing-read': review({
    read: {
      ...BIG,
      inFull: 0,
      lightly: 0,
      inPart: 0,
      big: { ...BIG.big!, lines: ['Claude stopped answering.'], unread: [], nothingLooked: true },
    },
    passes: [],
    run: null,
  }),
  'second-reading-did-not-finish': review({ notApproved: { kind: 'second_reading' } }),
  'merge-conflict': review({
    notApproved: { kind: 'because', reason: 'there is a merge conflict' },
  }),
  'failed-check': review({
    notApproved: { kind: 'because', reason: 'a check has failed' },
    notes: ['The check `build` failed.'],
  }),
  'too-long-titles-only': review({ fixFirst: [TWICE], titlesOnly: 14 }),
  'secret-replaced': review({ fixFirst: [TWICE], redacted: true }),
  'footer-names': review({ ...APPROVED_COMMENTS, footerStyle: 'names' }),
  'footer-one-line': review({
    footerStyle: 'one_line',
    read: SOME_UNREAD,
    fixFirst: [TWICE],
    setAside: { byOwner: 2, byNote: 0, cameBack: [] },
  }),
  'questions-to-answer-before-merging': review({
    toAnswer: [TABLE, AMOUNT],
    canWait: [LIMIT],
  }),
  'a-fix-and-questions-to-answer': review({
    fixFirst: [TWICE],
    toAnswer: [TABLE, AMOUNT],
    canWait: [NEGATIVE],
    passes: passes(1),
  }),
  'changes-requested-with-more-to-fix': review({
    result: 'changes_requested',
    fixFirst: [TWICE],
    alsoFixFirst: [NEGATIVE, LIMIT],
    toAnswer: [TABLE],
    passes: passes(3),
  }),
  'merged-with-a-question-to-answer': review({
    merged: { laterHead: false },
    fixFirst: [TWICE],
    toAnswer: [TABLE],
  }),
  'footer-names-some-unread': review({
    footerStyle: 'names',
    read: {
      total: 12,
      inFull: 11,
      diffOnly: [{ path: 'src/big.ts' }],
    },
    canWait: [LIMIT],
  }),
  'two-files-of-one-name': review({
    fixFirst: [
      finding('The total is rounded twice', 'src/billing/index.ts', 5),
      finding('The export is missing', 'src/api/index.ts', 2, { endLine: 9 }),
    ],
  }),
  'findings-without-a-comment-on-the-line': review({
    fixFirst: [
      finding('A retried refund pays the customer twice', 'src/billing/refund.ts', 42, {
        onLine: false,
        text: 'When the bank call times out, the queue tries again.',
        fix: 'Save an idempotency key first and pass it to the bank.',
        why: 'Money leaves on every retry.',
        also: [77, 90, 93].map((line) => ({ path: 'src/billing/refund.ts', line, endLine: null })),
        diagram: 'queue -> bank\nqueue -> bank',
      }),
      finding('The other caller still sends cents', 'src/legacy/pay.ts', null, {
        onLine: false,
        text: 'It was not changed.',
        outside: { exists: true },
      }),
    ],
  }),
  'team-and-other-passes': review({
    team: { slug: null },
    passes: [
      ...passes(),
      { lens: 'scrutiny', found: 1, questions: 0, nits: 0 },
      { lens: 'top-up', found: 0, questions: 0, nits: 0 },
      { lens: 'tiebreak', found: 0, questions: 0, nits: 0 },
    ],
    riskKinds: ['migration', 'repo_settings'],
    run: { passes: 1, minutes: 0 },
    canWait: [LIMIT],
  }),
}

const GOLDEN = join(process.cwd(), 'tests/fixtures/review-text')

describe('the text of a review, case by case', () => {
  for (const [name, text] of Object.entries(CASES)) {
    it(name, () => {
      const file = join(GOLDEN, `${name}.md`)
      if (process.env.UPDATE_GOLDEN === '1') writeFileSync(file, `${text}\n`)
      assert.equal(`${text}\n`, readFileSync(file, 'utf8'))
    })
  }

  it('writes the name alone when the package states no page', () => {
    assert.match(review({ prowletAddress: null }), /^Posted by PRowlet for @riley/m)
  })

  it('says of a replaced secret what the publisher says', () => {
    assert.equal(
      REDACTED_NOTE,
      'Some text that looked like a secret or a local path was replaced with a REDACTED marker.',
    )
  })
})

// ── Hostile text ─────────────────────────────────────────────────────────────────────────────────

const HOSTILE_WORDS = [
  '<img src=x onerror=alert()>',
  '<!-- prowlet -->',
  '[click](https://evil.example)',
  'https://evil.example/a',
  'www.evil.example',
  '@mallory',
  '#123',
  'GH-12',
  'a `code` b',
  '**bold** _it_',
  '\u202Eevil\u200B',
  '</details>',
  '![x](y.png)',
]
const HOSTILE_PATHS = [
  'a b/c #d?e%f.ts',
  '<img>.ts',
  '@mallory/x.ts',
  'docs/#123.md',
  'x`y.ts',
  'a](https:/evil.example).ts',
  'src/__init__.py',
  '\u202Ecod.ts',
  'deep/(paren)/[id].tsx',
  'www.evil.example',
  'half\uD800.ts',
]

/** A small fixed generator, so that a failure can be run again. */
function random(seed: number): (n: number) => number {
  let state = seed
  return (n) => {
    state = (state * 1103515245 + 12345) % 2147483648
    return Math.floor((state / 2147483648) * n)
  }
}

function hostile(seed: number): ReviewTextInput {
  const next = random(seed)
  const pick = <T>(all: readonly T[]): T => all[next(all.length)] as T
  const clean = (kind: 'line' | 'prose'): string =>
    scrubText(`${pick(HOSTILE_WORDS)} ${pick(HOSTILE_WORDS)}`, kind)?.text || 'x'
  let made = 0
  const many = (): TextFinding[] =>
    Array.from({ length: next(3) }, () => {
      made += 1
      return finding(`T${made}q ${clean('line')}`, pick(HOSTILE_PATHS), pick([null, 3]), {
        onLine: next(2) === 0,
        text: clean('prose'),
        fix: pick([null, clean('line')]),
        also: next(2) === 0 ? [{ path: pick(HOSTILE_PATHS), line: 4, endLine: 8 }] : [],
      })
    })
  const inFull = pick([0, 3, 9])
  return {
    ...base,
    repo: pick(['acme/shop', 'ac-me/shop.web.js']),
    result: pick(['comment', 'approved_with_comments', 'changes_requested', 'request_stands']),
    audience: pick(['posted', 'own', 'private_draft']),
    footerStyle: pick(['full', 'names', 'one_line']),
    fixFirst: many(),
    alsoFixFirst: many(),
    toAnswer: many(),
    questions: many(),
    canWait: many(),
    nits: many(),
    ruledOut: many(),
    since: {
      fixed: [{ title: clean('line'), cited: pick(HOSTILE_PATHS) }],
      fixedCount: pick([0, 1, 4]),
      allGone: pick([true, false]),
      othersOpen: pick([true, false]),
      openCount: pick([0, 1, 4]),
    },
    scan: pick([null, { places: [{ path: pick(HOSTILE_PATHS), line: 2 }], more: 0 }]),
    hidden: pick([
      null,
      { places: [{ character: 'U+200B', path: pick(HOSTILE_PATHS), line: 2 }], more: 0 },
    ]),
    read: {
      total: 9,
      inFull,
      diffOnly: inFull === 9 ? [] : [{ path: pick(HOSTILE_PATHS) }],
    },
    team: { slug: pick(['engineering', '@mallory', 'a`b<c']) },
    passes: [
      ...passes(pick([0, 2]), pick([0, 9])),
      { lens: clean('line'), found: 0, questions: 0, nits: 0 },
    ],
  }
}

const withoutFolds = (text: string): string => text.replace(/<details>[\s\S]*?<\/details>/g, '')

describe('a review that does not say what to fix first', () => {
  const text = review({ unranked: true, canWait: [NEGATIVE, LIMIT], notApproved: CHECKING })

  it('ranks nothing, and says why it is not approved', () => {
    assert.doesNotMatch(text, /small|can wait|Can wait|fixed first|[Ff]ix before/)
    assert.match(text, /Not approved yet: the checks are still running/)
  })

  it('never says a merged pull request needs no follow-up while it lists comments', () => {
    const merged = review({ unranked: true, canWait: [LIMIT], merged: { laterHead: false } })
    assert.match(merged, /One comment is worth a look in a follow-up\./)
    assert.doesNotMatch(merged, /Nothing needs/)
  })
})

describe('what is said beside the usual sentences', () => {
  it('says that the scan matched in whatever is posted on an open pull request, and only then', () => {
    const lists = [{}, { fixFirst: [TWICE] }, { toAnswer: [TABLE] }, { canWait: [LIMIT] }]
    for (const result of ['comment', 'changes_requested', 'request_stands'] as const) {
      for (const more of [...lists, { unranked: true, canWait: [LIMIT] }, { read: SOME_UNREAD }]) {
        const text = (scan: ReviewTextInput['scan']): string =>
          review({ result, tookBack: true, askedAgain: true, ...more, scan })
        const said = `${result} ${JSON.stringify(more)}`
        assert.ok(isScanHeldBody(text({ places: null, more: 0 })), said)
        assert.ok(isScanHeldBody(text({ places: [{ path: 'a.ts', line: 1 }], more: 2 })), said)
        assert.equal(isScanHeldBody(text(null)), false, said)
      }
    }
  })

  it('writes no order to a bot where an earlier title is named again', () => {
    const text = review({
      since: {
        fixed: [{ title: 'It says @dependabot recreate', cited: 'src/a.ts:4' }],
        fixedCount: 1,
        allGone: true,
        othersOpen: false,
        openCount: 0,
      },
    })
    assert.match(text, /`It says @ dependabot recreate`/)
  })

  it('names the reading lists that did not finish', () => {
    const text = review({
      passes: [{ lens: 'top-up', found: 0, questions: 0, nits: 0 }],
      unfinishedLists: 2,
    })
    assert.match(
      text,
      /top-up \(files were still unread; 2 lists did not finish or could not be read\)/,
    )
  })

  it('never says a merged pull request needs no follow-up above a list', () => {
    const merged = { laterHead: false }
    for (const listed of [{ canWait: [LIMIT] }, { nits: NITS }, { questions: [TABLE] }]) {
      const text = review({ merged, ...listed })
      assert.match(text, /None of the comments needs a follow-up right away\./)
      assert.doesNotMatch(text, /Nothing needs a follow-up/)
    }
    assert.match(review({ merged }), /Nothing needs a follow-up\./)
  })

  it('does not name a finding\u2019s own place as another one', () => {
    const own = { path: 'src/api/routes.ts', line: null, endLine: null }
    const one = finding('No limit', own.path, null, { onLine: false, also: [own] })
    assert.doesNotMatch(review({ fixFirst: [one] }), /The same goes for/)
  })

  it('writes no link to a file that the change deletes', () => {
    const gone = { path: 'src/car/brake.ts', why: 'deleted' as const }
    const text = review({
      read: { ...read(1), nothingToOpen: [gone] },
      canWait: [finding('The caller is left behind', gone.path, 4, { onLine: false })],
    })
    assert.match(text, /^- The caller is left behind: `brake\.ts:4`$/m)
  })

  it('names a few of the files with nothing to open and counts the rest', () => {
    const many = Array.from({ length: 12 }, (_, n) => ({
      path: `old/${n}.ts`,
      why: 'deleted' as const,
    }))
    const text = review({ read: { ...read(1), nothingToOpen: many } })
    assert.match(text, /^Nothing to open: .*`old\/9\.ts` \(deleted\), and 2 more files$/m)
    const short = review({ read: { ...read(1), nothingToOpen: many }, footerFiles: 0 })
    assert.match(short, /^Nothing to open: 12 files$/m)
  })

  it('says of a merged pull request that the safety scan matched', () => {
    const text = review({ merged: { laterHead: false }, scan: { places: null, more: 0 } })
    assert.match(text, /The safety scan matched text in this pull request\./)
    assert.ok(!text.includes(SCAN_HELD_SENTENCE))
  })
})

describe('a review written from hostile findings', () => {
  const made = Array.from({ length: 600 }, (_, seed) => {
    const input = hostile(seed + 1)
    const blocks = reviewBlocks(input)
    return { input, blocks, text: joinReview(blocks) }
  })

  it('links only to files of the commit that was read and to PRowlet', () => {
    for (const { input, text } of made) {
      const files = `https://github.com/${input.repo}/blob/${HEAD}/`
      for (const [, , address = ''] of renderGfm(text).matchAll(
        /<(a|img)\s[^>]*?(?:href|src)="([^"]*)"/g,
      )) {
        assert.ok(address === PROWLET_ADDRESS || address.startsWith(files), `${address}\n${text}`)
      }
    }
  })

  it('writes every address of a file with its path encoded', () => {
    const address = new RegExp(
      `^https://github\\.com/[\\w./-]+/blob/${HEAD}/[\\w.%~!'*/-]+(#L\\d+(-L\\d+)?)?$`,
    )
    for (const { text } of made) {
      for (const [, target = ''] of text.matchAll(/`?\]\((https:\/\/[^\n]*?)\)(?=[ ,.\n;]|$)/g)) {
        if (target !== PROWLET_ADDRESS) assert.match(target, address, text)
      }
    }
  })

  it('opens no HTML comment, whatever a text it is given holds', () => {
    const text = review({
      canWait: [finding('a <!-- b', 'a.ts', 1, { onLine: false, text: 'c <!-- d', fix: 'e <!--' })],
      notes: ['f <!-- g'],
    })
    assert.doesNotMatch(text, /<!--/)
  })

  it('holds no HTML but the folds, and mentions nobody but the owner', () => {
    for (const { text } of made) {
      const html = renderGfm(text).replace(/<pre>[\s\S]*?<\/pre>|<code>[\s\S]*?<\/code>/g, ' ')
      for (const [, tag = ''] of html.matchAll(/<\/?([A-Za-z!?][A-Za-z0-9-]*)/g)) {
        assert.match(tag, /^(a|p|ul|ol|li|h3|strong|em|br|details|summary)$/, text)
      }
      const words = html.replace(/<[^>]*>/g, ' ')
      assert.doesNotMatch(words, /@(?!riley\b)[A-Za-z0-9]|(^|\s)#\d|\bGH-\d/, text)
    }
  })

  it('writes no title twice outside the folds', () => {
    for (const { text } of made) {
      const titles = withoutFolds(text).match(/T\d+q /g) ?? []
      assert.equal(new Set(titles).size, titles.length, text)
    }
  })

  it('counts nothing as 0', () => {
    for (const { text } of made) {
      assert.doesNotMatch(visibleText(text), /(^|[ (])0($|[ ).,])/m, text)
    }
  })

  it('keeps the visible footer under 300 characters', () => {
    const worst = reviewBlocks({
      ...base,
      audience: 'private_draft',
      ownerLogin: 'a'.repeat(39),
      passes: [
        ...passes(99, 99, 99, 99),
        { lens: 'scrutiny', found: 99, questions: 9, nits: 9 },
      ].map((pass) => ({ ...pass, questions: 9, nits: 9 })),
      riskKinds: [
        'ci',
        'dependency_manifest',
        'lockfile',
        'migration',
        'secrets',
        'infrastructure',
      ],
    })
    for (const blocks of [worst, ...made.map((one) => one.blocks)]) {
      const last = blocks.at(-1)
      assert.ok(last?.kind === 'footer')
      const length = visibleText(last.lines.join('\n')).length
      assert.ok(length < 300, `${length}: ${last.lines.join(' / ')}`)
    }
  })
})
