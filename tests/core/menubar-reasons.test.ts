// Every sentence PRowlet can put on a waiting item has a menu phrase that is shown whole. The sentences are read from
// the source, so a new one fails here until it has a phrase or is listed as never shown on a waiting item.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import ts from 'typescript'

import { accountMismatchSentence } from '../../src/core/account.js'
import { unrecordedSummary } from '../../src/core/command-turn.js'
import { engineReason, failureSentence } from '../../src/core/history.js'
import {
  REASON_MAX,
  ROW_HARD_MAX,
  SHORT_REASONS,
  buildMenuModel,
  knownReason,
} from '../../src/core/menubar-model.js'
import {
  NEEDS_YOU_SUMMARIES,
  unlistedExtensionSentence,
} from '../../src/core/publication-policy.js'
import { keptTextSummary } from '../../src/core/publishStep.js'
import { inbox, item } from '../menubarFixtures.js'

const ROOT = join(import.meta.dirname, '..', '..', '..')

/** The files that hold sentences for the owner about a pull request or about PRowlet. */
const FILES = [
  'approvalHolds',
  'changeRequests',
  'command-turn',
  'headMovePass',
  'notifications',
  'ownWords',
  'publication-policy',
  'publisher',
  'publishStep',
  'requestPass',
]

const NAMED = /(SUMMARY|SUMMARIES|SENTENCE|SENTENCES|NOTICE|NOTICES|_TEXT)$/

/** Constants whose sentences are never why an item waits: history lines, and what a posted Comment or an approval says. */
const NOT_A_REASON = new Set([
  'SENTENCES',
  'NOT_APPROVED_SENTENCES',
  'NOT_REQUESTED_SUMMARIES',
  'REQUEST_DISMISSED_SENTENCE',
  'REQUEST_NOT_SENT_SENTENCE',
  'REQUEST_REFUSED_SENTENCE',
  'REQUEST_TOO_MANY_REVIEWS_SENTENCE',
  'HIDDEN_IN_CODE_NOTICE',
  // said only after `MERGED_SUMMARY`, which is the reason a row shows
  'MERGED_NOTICES',
])

/** The text a constant holds: a literal, a template (its values as `x`), a sum of those, or an object of them. */
function textsOf(node: ts.Node): string[] {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return [node.text]
  if (ts.isTemplateExpression(node)) {
    return [node.head.text + node.templateSpans.map((s) => `x${s.literal.text}`).join('')]
  }
  if (ts.isBinaryExpression(node)) {
    return [textsOf(node.left).join('') + textsOf(node.right).join('')]
  }
  if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) return textsOf(node.expression)
  if (ts.isObjectLiteralExpression(node)) {
    // a notice's title is its name, not its sentence
    return node.properties.flatMap((p) =>
      ts.isPropertyAssignment(p) && p.name.getText() !== 'title' ? textsOf(p.initializer) : [],
    )
  }
  return []
}

function constantSentences(): { name: string; text: string }[] {
  const found: { name: string; text: string }[] = []
  for (const file of FILES) {
    const path = join(ROOT, 'src', 'core', `${file}.ts`)
    const source = ts.createSourceFile(
      path,
      readFileSync(path, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    )
    const visit = (node: ts.Node): void => {
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer !== undefined &&
        NAMED.test(node.name.text) &&
        !NOT_A_REASON.has(node.name.text)
      ) {
        const name = node.name.text
        // what is under four words is a code or a label, not a sentence
        for (const text of textsOf(node.initializer)) {
          if (text.trim().split(/\s+/).length >= 4) found.push({ name, text })
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  return found
}

/** The sentences made by a function, and those of the reviews that could not run. */
const MADE = [
  unlistedExtensionSentence('a-very-long-ext'),
  accountMismatchSentence('octo-owner'),
  unrecordedSummary('a'.repeat(40)),
  ...[true, false].flatMap((a) => [true, false].map((b) => keptTextSummary(a, b))),
  ...(
    [
      'too-big',
      'prompt-too-large',
      'review-md-hit',
      'unreadable-tree',
      'sanitize-failed',
      'outside-read',
      'low-disk',
      'files-too-large',
    ] as const
  ).map((kind) => failureSentence(engineReason(kind))),
]

const every = (): string[] => [...constantSentences().map((c) => c.text), ...MADE]

const LONG_REPO = `${'o'.repeat(39)}/${'r'.repeat(100)}`

describe('every reason an item can wait', () => {
  it('is found in the source', () => {
    const names = new Set(constantSentences().map((c) => c.name))
    for (const name of [
      'NEEDS_YOU_SUMMARIES',
      'NOT_POSTED_SUMMARIES',
      'NEEDS_YOU_SENTENCES',
      'REQUEST_NOTICES',
      'PRETRUST_SENTENCE',
      'UNEXPECTED_SUMMARY',
      'MERGED_SUMMARY',
    ]) {
      assert.ok(names.has(name), name)
    }
    assert.ok(every().length > 60, String(every().length))
  })

  it('has a phrase of its own, short enough to show whole', () => {
    for (const sentence of every()) {
      const phrase = knownReason(sentence)
      assert.ok(phrase !== undefined, `no menu phrase for: ${sentence}`)
      assert.ok([...phrase].length <= REASON_MAX, `${phrase} (${[...phrase].length})`)
    }
    for (const phrase of Object.values(SHORT_REASONS)) assert.ok([...phrase].length <= REASON_MAX)
  })

  it('is whole in its row and spoken text, whatever the repository, the draft and the wait', () => {
    const sentences = [
      ...every(),
      ...Object.values(NEEDS_YOU_SUMMARIES).map((s) => `${s} 2 values were replaced with markers.`),
      'A sentence nobody has written yet, with far too many words to fit into any menu row at all.',
    ]
    const ages = [0, 59 * 60_000, 23 * 3_600_000, 25 * 3_600_000, 40 * 86_400_000]
    for (const why of sentences) {
      for (const repo of ['acme/api', 'acme/a-rather-long-repository-name', LONG_REPO]) {
        for (const kind of ['needs_you', 'draft_ready'] as const) {
          for (const ageMs of ages) {
            const counts = { minor: 120 }
            const menu = buildMenuModel({
              inbox: inbox({ needsYou: [item({ number: 20629, repo, kind, why, counts, ageMs })] }),
              windowEnabled: true,
              dailyCap: 10,
            })
            const row = menu.rows.find(
              (r) => r.kind === 'item' && r.spoken.startsWith('Needs you: '),
            )
            assert.ok(row?.kind === 'item')
            assert.ok([...row.title].length <= ROW_HARD_MAX, row.title)
            assert.ok(row.title.includes(' #20629 · '), row.title)
            assert.ok(!row.title.endsWith('\u2026') && !/\u2026 ·/.test(row.title), row.title)
            assert.ok(!row.spoken.includes('\u2026'), row.spoken)
            assert.ok(row.spoken.includes(repo), row.spoken)
            const phrase = knownReason(why)
            if (phrase !== undefined && kind === 'needs_you') {
              assert.ok(row.title.includes(` · ${phrase} · `), row.title)
              assert.ok(row.spoken.includes(`, ${phrase}, waiting `), row.spoken)
            }
          }
        }
      }
    }
  })

  it('says a notice about PRowlet itself in a phrase, with no cut title', () => {
    const cases: [string, string, string][] = [
      [
        'Reviews keep failing',
        'Reviews failed in a row across pull requests, so they are paused; `prowlet status` has the detail',
        'Reviews keep failing',
      ],
      [
        'The Claude usage limit keeps coming back',
        'The Claude usage limit keeps coming back; reviews are paused until you run prowlet resume',
        'Usage limit keeps hitting',
      ],
      [
        'Claude reviews are switched off for this account',
        'Claude reviews are switched off for this account by an administrator',
        'Claude is switched off',
      ],
      [
        'GitHub is answering as another account',
        accountMismatchSentence('octo-owner'),
        'GitHub is another account',
      ],
      ['PRowlet cannot use its GitHub account', 'anything gh said', 'GitHub account unusable'],
    ]
    for (const [title, why, phrase] of cases) {
      const menu = buildMenuModel({
        inbox: inbox({ needsYou: [item({ number: 1, repo: null, title, why })] }),
        windowEnabled: true,
        dailyCap: 10,
      })
      const row = menu.rows.find((r) => r.kind === 'item' && r.spoken.startsWith('Needs you: '))
      assert.ok(row?.kind === 'item')
      assert.equal(row.title, `${phrase} · 2 h`)
      assert.equal(row.spoken, `Needs you: ${phrase}, waiting 2 hours`)
    }
  })
})
