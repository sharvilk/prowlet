// Every sentence a review says of itself is checked against the facts it was written from. A sentence that no row of
// the table knows fails, so a new sentence has to bring what makes it true. The expected values are worked out here
// from the facts alone, never read from what the writer computed.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { lookAt } from '../../src/core/lastLook.js'
import type { CleanedFinding } from '../../src/core/publisher.js'
import { reviewTextInput } from '../../src/core/reviewTextInput.js'
import type { TextSource } from '../../src/core/reviewTextInput.js'
import { joinReview, reviewBlocks } from '../../src/core/reviewText.js'
import type { Block } from '../../src/core/reviewText.js'
import { held, listless, posted as asPosted } from '../../src/core/shownText.js'
import { renderGfm } from '../gfm.js'

const CASES = 4000
const HEAD = 'a'.repeat(40)
const OWNER = 'riley-owner'
const THREAD = 'https://github.com/octo/hello-world/pull/1#discussion_r'

let seed = 7
const random = (): number => (seed = (seed * 48271) % 2147483647) / 2147483647
const int = (n: number): number => Math.floor(random() * n)
const pick = <T>(list: readonly T[]): T => list[int(list.length)] as T
const chance = (p: number): boolean => random() < p

const CHECKS: Readonly<Record<string, string>> = {
  correctness: 'bugs',
  trace: 'broken flows',
  intent: 'what the description promises',
  security: 'security',
  scrutiny: 'risky files',
}
const LENSES = [...Object.keys(CHECKS), 'top-up', 'deep-trace']
const PATHS = [
  'src/a.ts',
  'src/b/a.ts',
  'docs/x.md',
  'db/1.sql',
  'README.md',
  'src/c_d.ts',
  'src/auth.ts',
  'src/token.ts',
]
// titles end in words the rules for `name: value` know
const ENDINGS = ['', ' auth', ' token', ' password', ' secret', ' credentials', ' author']

type Facts = { source: TextSource; posted: boolean }

function facts(): Facts {
  let n = 0
  const finding = (severities: readonly CleanedFinding['severity'][]): CleanedFinding => {
    const id = `f${++n}`
    const line = chance(0.85) ? 1 + int(200) : null
    const made = {
      id,
      source: { pass: 'reviewer', lens: pick(LENSES) },
      signals: {} as CleanedFinding['signals'],
      title: `Title ${id}q${ENDINGS[n % ENDINGS.length]}`,
      body: `Body of ${id}.`,
      path: chance(0.05) ? 'gone/old.ts' : pick(PATHS),
      line,
      endLine: null,
      severity: pick(severities),
      category: chance(0.2) ? 'security' : 'correctness',
      anchor: line !== null && chance(0.5) ? 'inline' : 'general',
      evidence: null,
      suggestion: null,
    } as unknown as CleanedFinding
    if (chance(0.3)) made.mustFix = { must: chance(0.6), why: chance(0.7) ? `Harm ${id}.` : '' }
    return made
  }
  const many = (
    count: number,
    severities: readonly CleanedFinding['severity'][],
  ): CleanedFinding[] => Array.from({ length: count }, () => finding(severities))
  const headline = pick([
    'approved',
    'approved_with_comments',
    'short',
    'findings',
    'findings',
    'requested',
    'request_stands',
  ] as const)
  const above = ['minor', 'minor', 'major', 'blocker'] as const
  const empty = headline === 'short' || headline === 'approved'
  const blocking = empty ? [] : many(pick([0, 0, 1, 2, 3, 6]), above)
  const questions = empty ? [] : many(pick([0, 0, 0, 1, 2]), above)
  const asks = headline === 'requested' || headline === 'request_stands'
  if (asks && blocking.length === 0) blocking.push(finding(['blocker']))
  const nits = many(pick([0, 0, 1, 3]), ['nit'])
  const folded =
    blocking.length > 0 && chance(0.25)
      ? { [(blocking[0] as CleanedFinding).id]: many(1 + int(2), ['minor']) }
      : undefined
  const fixFirst = [...blocking, ...questions].filter(() => chance(0.4)).map((f) => f.id)
  const some = <T>(list: readonly T[], p: number): T[] =>
    chance(p) ? list.filter(() => chance(0.5)) : []
  const since = chance(0.4)
    ? {
        fixed: Array.from({ length: pick([0, 1, 2, 3]) }, (_, i) => ({
          title: `Old ${i}`,
          cited: 'src/a.ts:1',
        })),
        open: Array.from({ length: pick([0, 0, 1, 2]) }, (_, i) => ({
          title: `Open ${i}`,
          status: pick(['still', 'unsure'] as const),
        })),
        moreFixed: 0,
        moreOpen: chance(0.1) ? 2 : 0,
        ...(chance(0.1) ? { noteAside: 1 + int(2) } : {}),
        ...(chance(0.2)
          ? {
              dismissed: Array.from({ length: 1 + int(2) }, (_, i) => ({
                severity: 'major' as const,
                path: 'src/a.ts',
                title: `Aside ${i}`,
                date: '2026-01-02',
                security: false,
                ...(chance(0.3) ? { raised: 'severity' as const, was: 'minor' as const } : {}),
              })),
              moreDismissed: chance(0.1) ? 3 : 0,
            }
          : {}),
      }
    : undefined
  const changedFiles = pick([1, 2, 5, 9, 900])
  const skipped = some(PATHS, 0.3).slice(0, changedFiles)
  const big = chance(0.1)
  const read = changedFiles === 900 ? 300 : int(Math.max(0, changedFiles - skipped.length - 3) + 1)
  const running = {
    text: 'Checks are still running; approval waits for them.',
    because: 'the checks are still running',
    blocks: true,
    ownerSide: false,
    ownLimit: false,
  }
  const conflict = {
    text: 'Not approvable until the merge conflict is fixed.',
    because: 'the pull request has a merge conflict',
    blocks: true,
    ownerSide: false,
    ownLimit: false,
  }
  const source: TextSource = {
    job: { repo: 'octo/hello-world' },
    reviewedHead: HEAD,
    ...(chance(0.15) ? { again: 1 } : {}),
    ...(chance(0.05) ? { tookBack: true as const } : {}),
    own: chance(0.1),
    ownerLogin: OWNER,
    merged: chance(0.2) ? { laterHead: chance(0.5) } : null,
    headline,
    notApproved: chance(0.7)
      ? pick([
          'state',
          'state',
          'state',
          'unread',
          'lens',
          'light_read',
          'not_reread',
          'own_review',
          'label',
        ] as const)
      : 'unspecified',
    ...(chance(0.5) ? { approvalFollows: true as const } : {}),
    // the gate holds on unread files only where some were left unread
    ...(chance(0.4)
      ? {
          heldBy: pick([
            skipped.length > 0 ? 'unread' : 'lens',
            'label',
            'state',
            'not_opted_in',
          ] as const),
        }
      : {}),
    findings: {
      blocking,
      questions,
      dropped: many(pick([0, 0, 1]), above),
      nits,
      ...(folded === undefined ? {} : { folded }),
      ...(asks ? { requesting: blocking.slice(0, 1 + int(blocking.length)).map((f) => f.id) } : {}),
      fixFirst,
    },
    fixFirst: chance(0.85),
    foldNits: chance(0.8),
    nitDetail: 'title',
    diagrams: true,
    lensesRan: [...new Set(Array.from({ length: int(7) }, () => pick(LENSES)))],
    changedFiles,
    notOpened: skipped,
    deleted: some(['gone/old.ts', 'gone/older.md'], 0.2),
    binary: some(['img/logo.png'], 0.1),
    ...(big
      ? {
          howRead: {
            lines: ['Large pull request.'],
            notReached: [],
            outOfMoney: chance(0.5),
            partial: null,
            nothingLooked: chance(0.3),
            unread: [],
            read: { full: read, lightly: 0, inPart: 0 },
          },
        }
      : {}),
    footerStyle:
      pick(['full', 'full', 'full', 'brief', 'one_line'] as TextSource['footerStyle'][]) ?? 'full',
    stateNotes: pick([[], [], [running], [running], [conflict], [running, conflict]]),
    ...(since === undefined ? {} : { since }),
    scanHold: chance(0.15) ? { places: null } : null,
    hidden: chance(0.1) ? { places: [{ path: 'src/a.ts', line: 3, cp: 0x202e }], more: 0 } : null,
    run: chance(0.5) ? { passes: 4, minutes: 3 } : null,
    ...(chance(0.3)
      ? {
          unreadAnswers: [
            {
              reading: pick(['first', 'second', 'extra'] as const),
              ...(chance(0.75) ? { count: 1 + int(3) } : {}),
              ...(chance(0.2) ? { readAgain: true as const } : {}),
            },
          ],
        }
      : {}),
    prowletAddress: null,
  }
  // the publisher's own rule: only a finding that would have a comment and holds nothing loses it to an answer
  const holds = new Set([...fixFirst, ...(source.findings.requesting ?? [])])
  const answered = [...blocking, ...nits].filter(
    (f) =>
      f.anchor === 'inline' &&
      f.severity !== 'blocker' &&
      f.mustFix?.must !== true &&
      !holds.has(f.id) &&
      chance(0.3),
  )
  if (answered.length > 0) {
    source.answeredAt = new Map(answered.map((f) => [f, `${THREAD}${f.id.slice(1)}`]))
  }
  // a review is held back for unread files only where there are some
  if (source.notApproved === 'unread' && skipped.length === 0) source.notApproved = 'label'
  return { source, posted: chance(0.85) }
}

/** What is true of one case, worked out from its facts. */
function truth({ source, posted }: Facts) {
  const { findings, headline } = source
  const asks = headline === 'requested' || headline === 'request_stands'
  const first = new Set(
    source.fixFirst && headline !== 'approved_with_comments' ? findings.fixFirst : [],
  )
  const requesting = new Set(asks ? findings.requesting : [])
  const fixes = findings.blocking.filter((f) =>
    requesting.size > 0 ? requesting.has(f.id) : first.has(f.id),
  )
  const also =
    requesting.size > 0
      ? findings.blocking.filter((f) => first.has(f.id) && !requesting.has(f.id))
      : []
  const toAnswer = findings.questions.filter((f) => first.has(f.id))
  const questions = findings.questions.filter((f) => !first.has(f.id))
  const rest = findings.blocking.filter((f) => !first.has(f.id) && !requesting.has(f.id))
  const closed = new Set([...source.deleted, ...source.binary])
  const unopened = new Set(source.notOpened.filter((path) => !closed.has(path)))
  const total = Math.max(source.changedFiles - closed.size, unopened.size)
  const inFull = source.howRead?.read?.full ?? Math.max(0, total - unopened.size)
  const nothingLooked = source.howRead?.nothingLooked === true
  const since = source.since
  const gone = since ? since.fixed.length + since.moreFixed : 0
  const open = since ? since.open.length + since.moreOpen : 0
  const still =
    since && since.moreOpen === 0 ? since.open.filter((o) => o.status === 'still').length : 0
  // a dismissed finding that came back is listed; the others were found and are not
  const dismissed = since?.dismissed ?? []
  const byOwner =
    dismissed.filter((d) => d.raised === undefined).length + (since?.moreDismissed ?? 0)
  const byNote = since?.noteAside ?? 0
  const allGone = gone > 0 && open === 0 && !since?.noteAside && !since?.dismissed
  return {
    source,
    posted,
    fixes: fixes.length,
    also: also.length,
    toAnswer: toAnswer.length,
    questions: questions.length,
    rest: rest.length,
    onlyRunning:
      source.stateNotes.length > 0 &&
      source.stateNotes.every((n) => n.because === 'the checks are still running'),
    total,
    inFull,
    nothingLooked,
    readAll: inFull >= total && !nothingLooked,
    gone,
    still,
    allGone,
    othersOpen: open > 0,
    byOwner,
    byNote,
    unranked: !source.fixFirst,
    lost: (source.unreadAnswers ?? []).some((a) => a.count !== undefined && !a.readAgain),
    nits: findings.nits.length,
    merged: source.merged !== null,
  }
}
type Truth = ReturnType<typeof truth>

const num = (word: string): number => {
  const words = ['', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten']
  const at = words.indexOf(word.toLowerCase())
  return at > 0 ? at : Number(word)
}
const nothingAtAll = (t: Truth): boolean =>
  t.fixes + t.also + t.toAnswer === 0 &&
  t.source.scanHold === null &&
  t.source.hidden === null &&
  t.source.headline !== 'requested' &&
  t.source.headline !== 'request_stands'

type Row = [RegExp, (t: Truth, m: RegExpExecArray) => boolean]

/** "Answered before": the finding it names was answered, holds nothing, and so has no comment of its own. */
const ANSWERED: Row[] = [
  [
    /^Answered before in \[this thread\]\(https:\/\/github\.com\/octo\/hello-world\/pull\/1#discussion_r(\d+)\), thanks\. Still open, so it is listed here without a new comment\.$/,
    ({ source }, m) => {
      const finding = [...(source.answeredAt?.keys() ?? [])].find((f) => f.id === `f${m[1]}`)
      if (finding === undefined) return false
      const holds = [
        ...(source.fixFirst ? (source.findings.fixFirst ?? []) : []),
        ...(source.findings.requesting ?? []),
      ]
      return finding.severity !== 'blocker' && !holds.includes(finding.id)
    },
  ],
]
const comment = (t: Truth): boolean =>
  t.source.headline === 'short' || t.source.headline === 'findings'
const notApproved = (t: Truth): boolean => !t.merged && !t.source.own && comment(t)

const TITLES: Row[] = [
  [/^✅ Approved$/, (t) => t.source.headline.startsWith('approved')],
  [/^🔴 Changes requested$/, (t) => t.source.headline === 'requested'],
  [/^🔴 The request for changes stands$/, (t) => t.source.headline === 'request_stands'],
  [/^👀 Merged while it was being read$/, (t) => t.merged],
  [/^👀 This needs a person$/, (t) => t.source.scanHold !== null || t.source.hidden !== null],
  [/^👀 Not read$/, (t) => t.nothingLooked],
  [/^(🛠️|❓) .+ before this merges$/u, (t) => t.fixes + t.toAnswer > 0],
  [
    /^🟡 Nothing (else )?has to be fixed first$/,
    (t, m) =>
      (m[1] !== undefined) === t.lost && t.rest > 0 && t.fixes + t.toAnswer === 0 && t.readAll,
  ],
  [
    /^🟡 Nothing (else )?found that has to be fixed first$/,
    (t, m) =>
      (m[1] !== undefined) === t.lost && t.rest > 0 && t.fixes + t.toAnswer === 0 && !t.readAll,
  ],
  [/^💬 (\w+) comments?$/, (t, m) => num(m[1] as string) === t.rest],
  [/^❓ (\w+) questions?$/, (t, m) => num(m[1] as string) === t.questions],
  [
    /^👀 Nothing found in what was read$/,
    (t) => !t.readAll && t.byOwner + t.byNote === 0 && !t.lost,
  ],
  [
    /^👀 Nothing else found in what was read$/,
    (t) => !t.readAll && (t.byOwner + t.byNote > 0 || t.lost),
  ],
  [
    /^✅ Nothing (else )?to fix$/,
    (t, m) =>
      (m[1] !== undefined) === t.lost &&
      t.readAll &&
      t.rest + t.fixes + t.questions + t.toAnswer === 0,
  ],
]

const SENTENCES: Row[] = [
  [/^Reviewed again, as asked\.$/, (t) => (t.source.again ?? 0) > 0],
  [/^The earlier request for changes is taken back: .*$/, (t) => t.source.tookBack === true],
  [/^Some text in this pull request reads like .*$/, (t) => t.source.scanHold !== null],
  [/^Most such matches are ordinary words\.$/, (t) => t.source.scanHold !== null],
  [/^The safety scan matched text in this pull request\.$/, (t) => t.source.scanHold !== null],
  [
    /^The change adds invisible characters to code(, so it is not approved)?\.$/,
    (t) => t.source.hidden !== null,
  ],
  [/^This pull request is large, and nothing of it was read\.$/, (t) => t.nothingLooked],
  [/^The rest can wait\.$/, (t) => t.rest > 0],
  [
    /^There (?:is|are) also (\w+) questions?(, and the rest can wait)?\.$/,
    (t, m) => num(m[1] as string) === t.questions && (m[2] === undefined || t.rest > 0),
  ],
  [
    /^There (?:is|are) (\w+) small comments?(?: on the code| below)? that can wait\.$/,
    (t, m) => num(m[1] as string) === t.rest && t.fixes + t.toAnswer + t.questions === 0,
  ],
  [
    /^There (?:is|are) (\w+) small comments?(?: on the code| below)? and (\w+) questions?, and nothing (else )?has to be fixed\.$/,
    (t, m) =>
      (m[3] !== undefined) === t.lost &&
      num(m[1] as string) === t.rest &&
      num(m[2] as string) === t.questions &&
      t.readAll &&
      nothingAtAll(t),
  ],
  [
    /^There (?:is|are) (\w+) small comments?(?: on the code| below)? and (\w+) questions?, and nothing (else )?has to be fixed in what was read\.$/,
    (t, m) =>
      (m[3] !== undefined) === t.lost &&
      num(m[1] as string) === t.rest &&
      num(m[2] as string) === t.questions &&
      !t.readAll &&
      nothingAtAll(t),
  ],
  [
    /^There (?:is|are) (\w+) small comments?(?: on the code| below)?, and (?:it does not have|none of them has) to hold this up\.$/,
    (t, m) => num(m[1] as string) === t.rest,
  ],
  [
    /^Nothing (else )?has to be fixed as far as the code shows\.$/,
    (t, m) => (m[1] !== undefined) === t.lost && t.readAll && nothingAtAll(t),
  ],
  [
    /^Nothing (else )?has to be fixed as far as what was read shows\.$/,
    (t, m) => (m[1] !== undefined) === t.lost && !t.readAll && nothingAtAll(t),
  ],
  [/^Could you check (?:this one|these \w+)\?$/, (t) => t.questions > 0],
  [/^(?:It|They) could not be settled from it\.$/, (t) => t.questions > 0],
  [
    /^(\d+|One) from last time (?:is|are) still there\.$/i,
    (t, m) => num(m[1] as string) === t.still,
  ],
  [
    /^The problem from last time is gone, thanks for fixing it\.$/,
    (t) => t.gone === 1 && t.allGone,
  ],
  [
    /^The (\d+) problems from last time are gone, thanks for fixing them\.$/,
    (t, m) => num(m[1] as string) === t.gone && t.allGone,
  ],
  [
    /^One of the problems from last time is gone, thanks for fixing it\.$/,
    (t) => t.gone === 1 && t.othersOpen,
  ],
  [
    /^(\d+) of the problems from last time are gone, thanks for fixing them\.$/,
    (t, m) => num(m[1] as string) === t.gone && t.othersOpen,
  ],
  [
    /^(A|\d+) problems? from last time (?:is|are) gone, thanks for fixing (?:it|them)\.$/,
    (t, m) =>
      (m[1] === 'A' ? 1 : Number(m[1])) === t.gone && !t.othersOpen && t.byOwner + t.byNote >= 0,
  ],
  [
    /^Not approved: the checks are still running\.$/,
    (t) =>
      notApproved(t) &&
      t.source.notApproved === 'state' &&
      t.source.stateNotes.some((n) => n.because === 'the checks are still running'),
  ],
  [
    /^Not approved yet: the checks are still running\.$/,
    (t) =>
      notApproved(t) &&
      t.posted &&
      t.source.notApproved === 'state' &&
      t.onlyRunning &&
      (t.source.again ?? 0) === 0,
  ],
  [
    /^If they pass and nothing else has changed, an approval follows\.$/,
    (t) =>
      notApproved(t) &&
      t.posted &&
      t.source.notApproved === 'state' &&
      t.onlyRunning &&
      (t.source.again ?? 0) === 0 &&
      t.source.approvalFollows === true &&
      t.source.scanHold === null,
  ],
  [
    /^Not approved: the second, deeper reading did not finish\.$/,
    (t) => notApproved(t) && t.source.notApproved === 'light_read',
  ],
  [
    /^Ask for the review again to run it\.$/,
    (t) => ['light_read', 'not_reread'].includes(t.source.notApproved),
  ],
  [
    /^Not approved: some changed files were reviewed from the diff only\.$/,
    (t) => notApproved(t) && !t.readAll,
  ],
  [
    /^Not approved: (\d+) of the (\d+) (?:changed )?files (?:was|were) read only in the diff\.$/,
    (t, m) =>
      notApproved(t) &&
      num(m[1] as string) === t.total - t.inFull &&
      num(m[2] as string) === t.total,
  ],
  [/^Not approved: no changed file was read in full\.$/, (t) => notApproved(t) && t.inFull === 0],
  [/^Not approved: .+\.$/, (t) => notApproved(t)],
  [/^Looks good\.$/, (t) => t.source.headline.startsWith('approved')],
  [
    /^All (\d+) files read, and nothing in them has to change\.$/,
    (t, m) => !t.lost && t.readAll && num(m[1] as string) === t.total,
  ],
  [
    /^All (\d+) files read, and nothing else in what was read has to change\.$/,
    (t, m) => t.lost && t.readAll && num(m[1] as string) === t.total,
  ],
  [
    /^The one file was read, and nothing in it has to change\.$/,
    (t) => !t.lost && t.readAll && t.total === 1,
  ],
  [
    /^The one file was read, and nothing else in what was read has to change\.$/,
    (t) => t.lost && t.readAll && t.total === 1,
  ],
  [
    /^The change only deletes files or changes binary ones, so there was nothing to open\.$/,
    (t) => t.total === 0,
  ],
  [
    /^Nothing (else )?here has to change\.$/,
    (t, m) => (m[1] !== undefined) === t.lost && t.readAll && t.total === 0,
  ],
  [
    /^Nothing (else )?in what was read has to change\.$/,
    (t, m) => (m[1] !== undefined) === t.lost && !t.readAll,
  ],
  [/^No file was read in full(, so this is not approved)?\.$/, (t) => !t.readAll && t.inFull === 0],
  [
    /^(\d+) of (\d+) files (?:was|were) read in full(?:, the other (\d+|one) only in the diff)?(, so this is not approved)?\.$/,
    (t, m) =>
      !t.readAll &&
      num(m[1] as string) === t.inFull &&
      num(m[2] as string) === t.total &&
      (m[3] === undefined || num(m[3]) === t.total - t.inFull),
  ],
  [
    /^The (?:one )?problems? below (?:is|are) in this commit\.$/,
    (t) => t.source.headline === 'request_stands' && t.fixes + t.also === 1,
  ],
  [
    /^The (\d+) problems below are in this commit\.$/,
    (t, m) => t.source.headline === 'request_stands' && num(m[1] as string) === t.fixes + t.also,
  ],
  [
    /^(?:One problem has|(\d+) problems have|The problems have) to be fixed before this merges(; this request rests on the first(?: (\w+))?)?\.$/,
    (t, m) =>
      t.source.headline === 'requested' &&
      (m[1] === undefined ? t.fixes + t.also === 1 : num(m[1]) === t.fixes + t.also) &&
      (m[2] === undefined ? t.also === 0 : (m[3] === undefined ? 1 : num(m[3])) === t.fixes),
  ],
  [
    /^This request goes away by itself .*can also dismiss it\.$/,
    (t) => t.source.headline === 'requested',
  ],
  [
    /^(\w+) things? (?:is|are) worth fixing in a follow-up\.$/,
    (t, m) => t.merged && num(m[1] as string) === t.fixes && t.toAnswer === 0,
  ],
  [
    /^(\w+) questions? (?:is|are) worth answering in a follow-up\.$/,
    (t, m) => t.merged && num(m[1] as string) === t.toAnswer && t.fixes === 0,
  ],
  [
    /^(\w+) things? (?:is|are) worth fixing and (\w+) questions? answering in a follow-up\.$/,
    (t, m) => t.merged && num(m[1] as string) === t.fixes && num(m[2] as string) === t.toAnswer,
  ],
  [
    /^(\w+) comments? (?:is|are) worth a look in a follow-up\.$/,
    (t, m) => t.merged && num(m[1] as string) === t.rest + t.questions,
  ],
  [
    /^None of the comments needs a follow-up right away\.$/,
    (t) =>
      t.merged &&
      t.fixes + t.toAnswer === 0 &&
      t.rest + t.questions + t.nits > 0 &&
      (!t.unranked || t.rest + t.questions === 0),
  ],
  [
    /^Nothing (else )?was found in what was read\.$/,
    (t, m) =>
      t.merged &&
      !t.readAll &&
      t.fixes + t.toAnswer + t.rest + t.questions + t.nits === 0 &&
      (m[1] !== undefined) === (t.byOwner + t.byNote > 0 || t.lost),
  ],
  [
    /^Nothing (else )?needs a follow-up\.$/,
    (t, m) =>
      (m[1] !== undefined) === t.lost &&
      t.merged &&
      t.readAll &&
      t.source.scanHold === null &&
      t.source.hidden === null &&
      t.fixes + t.toAnswer + t.rest + t.questions + t.nits === 0,
  ],
  [
    /^The review read [0-9a-f]{7}; later commits were not read\.$/,
    (t) => t.source.merged?.laterHead === true,
  ],
]

/** Findings the footer counts for a check: listed ones, and those folded into another listed one. */
function found(t: Truth, lens: string): { own: number; folded: number } {
  const { findings } = t.source
  const check = (f: CleanedFinding): string =>
    Object.hasOwn(CHECKS, f.source.lens)
      ? f.source.lens
      : f.category === 'security'
        ? 'security'
        : 'correctness'
  const listed = [...findings.blocking, ...findings.questions, ...findings.nits]
  return {
    own: listed.filter((f) => check(f) === lens).length,
    folded: listed.flatMap((f) => findings.folded?.[f.id] ?? []).filter((f) => check(f) === lens)
      .length,
  }
}

/** What the footer says of each check that ran is true of what that check found. */
function footerTrue(line: string, t: Truth): boolean {
  if (t.nothingLooked) return false
  let text = line.replace('**Checked for** ', '')
  // with findings set aside, or lost where no check names them, no check may be said to have found nothing at all
  const unread = t.source.unreadAnswers ?? []
  const named = t.source.lensesRan.includes('trace')
  const aside = t.byOwner + t.byNote > 0 || unread.some((a) => a.reading === 'extra' || !named)
  // what the readings of the change lost is said beside their check, and nowhere else in the line
  const readings = unread.filter((a) => a.reading !== 'extra')
  const lost = readings.reduce((sum, a) => sum + (a.count ?? 0), 0)
  const unusable = readings.filter((a) => a.count === undefined).length
  const losses = [
    ...(lost > 0 ? [`${lost} could not be read`] : []),
    ...(unusable > 0 ? [`${unusable} answer could not be read`] : []),
  ].join(', ')
  if (named && losses !== '') {
    const trace = new RegExp(`broken flows \\(([^)]*?)(?:, )?${losses}\\)`)
    if (!trace.test(text)) return false
    text = text.replace(trace, (_, rest: string) =>
      rest === '' ? 'broken flows (lost)' : `broken flows (${rest})`,
    )
  } else if (/could not be read/.test(text)) return false
  if (/nothing found/.test(text) && aside) return false
  if (/nothing else found/.test(text) && !aside) return false
  text = text.replaceAll('nothing else found', 'nothing found')
  // several checks with nothing are named together
  const together = /(?:^|, )((?:[a-z ]+, )*[a-z ]+ and [a-z ]+) \(nothing found\)$/.exec(text)
  const clean = together?.[1] ?? (/^([^:]+): nothing found$/.exec(text)?.[1] as string | undefined)
  if (together) text = text.slice(0, together.index)
  else if (clean !== undefined) text = ''
  const ran = Object.keys(CHECKS).filter((lens) => t.source.lensesRan.includes(lens))
  return ran.every((lens) => {
    const name = CHECKS[lens] as string
    const { own, folded } = found(t, lens)
    const at = new RegExp(`(?:^|, )${name}(?: \\(([^)]*)\\))?`).exec(text)
    if (at === null) return own + folded === 0 && (clean ?? '').includes(name)
    const inside = at[1] ?? ''
    if (own + folded === 0) {
      if (lens === 'trace' && losses !== '') return /(^|; )lost$|^[^0-9]*$/.test(inside)
      return /(^|; )nothing found$/.test(inside)
    }
    if (own === 0) return new RegExp(`the same ${folded === 1 ? 'one' : 'ones'}$`).test(inside)
    const counted = [...inside.matchAll(/(\d+) (?:found|questions?|nits?)/g)].reduce(
      (sum, m) => sum + Number(m[1]),
      0,
    )
    return counted === own
  })
}

const LINES: Row[] = [
  [
    /^(\d+) of the (first|second|extra) reading's findings could not be read\.$/,
    (t, m) =>
      (t.source.unreadAnswers ?? []).some((a) => a.reading === m[2] && a.count === Number(m[1])),
  ],
  [
    /^The (first|second|extra) reading's answer could not be used, so this review rests on the other passes\.$/,
    (t, m) =>
      (t.source.unreadAnswers ?? []).some((a) => a.reading === m[1] && a.count === undefined),
  ],
  [/^\*\*Checked for\*\* .*$/, (t, m) => footerTrue(m[0], t)],
  [
    /^(Posted by PRowlet for|Drafted with PRowlet, checked and sent by) @riley-owner · a{40}$|^Read by PRowlet for its author · a{40}$/,
    () => true,
  ],
  [/^Asked for: .*|^\d+ pass(?:es)? in .*\.$/, () => true],
  [/^Also ran: .*\.$/, () => true],
  [/^Large pull request\b.*\.$/, (t) => t.source.howRead !== undefined],
  [
    /^Set aside by (a note of this repository|@riley-owner|you): (\d+)\.?$/,
    (t, m) => Number(m[2]) === (m[1] === 'a note of this repository' ? t.byNote : t.byOwner),
  ],
  [/^Fixed since last time:$/, (t) => t.gone > 0],
  [
    /^Set aside before, and back:$/,
    (t) => t.source.since?.dismissed?.some((d) => d.raised) === true,
  ],
  [
    /^- `Aside \d+`, (?:a security finding|rated \w+) now$/,
    (t) => t.source.since?.dismissed?.some((d) => d.raised) === true,
  ],
  [/^- `Old \d+`, `src\/a\.ts:1`$/, () => true],
  [/^Read only in the diff:$/, (t) => t.source.notOpened.length > 0],
  [
    /^- (?:the top folder|`[^`]+`): (?:`[^`]+`(?: \(opened, not reviewed\))?(?:, )?)+$|^- (?:the top folder|`[^`]+`): \d+ files$/,
    () => true,
  ],
  [/^- and \d+ more files?$/, () => true],
  [/^Nothing to open: .*$/, (t) => t.source.deleted.length + t.source.binary.length > 0],
  [/^About this review$/, (t) => t.total === 0],
  [
    /^About this review · no file read in full$/,
    (t) => t.nothingLooked || (t.total > 0 && t.inFull === 0),
  ],
  [
    /^About this review · (?:the one file|all (\d+) files) read in full$/,
    (t) => t.inFull >= t.total,
  ],
  [
    /^About this review · (\d+) of (\d+) files read in full.*$/,
    (t, m) => num(m[1] as string) === t.inFull && num(m[2] as string) === t.total,
  ],
  [
    /^(\d+) nits?$/,
    (t, m) => (t.source.foldNits ? Number(m[1]) === t.nits : Number(m[1]) <= t.nits),
  ],
  [
    /^(\d+) looked at and ruled out$/,
    (t, m) => num(m[1] as string) === t.source.findings.dropped.length,
  ],
  [
    /^This one could not be settled from the code(, and it decides whether this can merge)?\.$/,
    (t) => t.toAnswer === 1,
  ],
  [
    /^These could not be settled from the code(, and they decide whether this can merge)?\.$/,
    (t) => t.toAnswer > 1,
  ],
  [
    /^Could you check (this one|these)\? (It|They) could not be settled from the code\.$/,
    (t) => t.questions > 0,
  ],
  // notes: how much was read, and the state notes, which are said as they were given
  [
    /^(?:Only in the diff: .*|\d+ of \d+ files read in full.*|No file read in full.*|The one file read in full.*)\.$/,
    (t) => !t.readAll,
  ],
  [
    /^(?:Checks are still running\.|Not approvable until the merge conflict is fixed\.)$/,
    (t) => t.source.stateNotes.length > 0,
  ],
  // that an approval waits is said only of a short Comment the state holds back and an approval follows
  [
    /^Checks are still running; approval waits for them\.$/,
    (t) =>
      t.posted &&
      t.source.headline === 'short' &&
      t.source.notApproved === 'state' &&
      t.source.approvalFollows === true &&
      (t.source.again ?? 0) === 0,
  ],
  [/^- `Old \d+`.*$/, () => true],
]

const sentencesOf = (lead: string): string[] => lead.split(/(?<=[.?])\s+(?=[A-Z0-9@`])/)

/** What is said, with the table that has to know it. */
function said(blocks: readonly Block[]): { text: string; table: Row[] }[] {
  const all: { text: string; table: Row[] }[] = []
  const add = (table: Row[], ...texts: string[]): void => {
    for (const text of texts) all.push({ text, table })
  }
  for (const block of blocks) {
    if (block.kind === 'title') add(TITLES, block.text)
    if (block.kind === 'lead') add(SENTENCES, ...sentencesOf(block.text))
    if (block.kind === 'note') add(LINES, ...block.text.split('\n'))
    if (block.kind === 'section' && block.intro !== null) add(LINES, block.intro)
    if (block.kind === 'fold')
      add(LINES, block.summary, ...block.lines.flatMap((line) => line.split('\n')))
    if (block.kind === 'footer') add(LINES, ...block.lines)
    if (block.kind === 'section' || block.kind === 'fold') {
      for (const item of block.items) {
        if (item.detail?.startsWith('Answered before') !== true) continue
        const id = /discussion_r(\d+)/.exec(item.detail)?.[1]
        // it stands under the finding it is about
        assert.ok(item.line.includes(`Title f${id}q`), `${item.line} / ${item.detail}`)
        add(ANSWERED, item.detail)
      }
    }
  }
  return all
}

function written({ source, posted }: Facts): { blocks: Block[]; body: string } {
  const all = [...source.findings.blocking, ...source.findings.nits]
  const onLine = new Set(
    all.filter((f) => f.anchor === 'inline' && source.answeredAt?.has(f) !== true),
  )
  const fit = {
    full: new Set<CleanedFinding>(),
    titlesOnly: 0,
    files: Infinity,
    nits: Infinity,
    redacted: false,
  }
  const blocks = reviewBlocks(reviewTextInput(source, onLine, posted, fit))
  return { blocks, body: joinReview(blocks) }
}

describe('every sentence of a review is true of its facts', () => {
  it(`holds over ${CASES} random reviews`, () => {
    const wrong = new Map<string, { count: number; example: string }>()
    const fail = (kind: string, example: string): void => {
      const held = wrong.get(kind)
      if (held) held.count++
      else wrong.set(kind, { count: 1, example })
    }
    let answered = 0
    for (let i = 0; i < CASES; i++) {
      const one = facts()
      const t = truth(one)
      const { blocks, body } = written(one)
      if (lookAt(body, 'octo/hello-world').text !== body) {
        fail('the last look changes the review', `case ${i}`)
      }
      for (const { text, table } of said(blocks)) {
        if (table === ANSWERED) answered++
        const row = table.find(([pattern]) => pattern.test(text))
        const shape = text.replace(/\d+/g, 'N')
        if (row === undefined) fail(`unknown: ${shape}`, text)
        else if (!row[1](t, row[0].exec(text) as RegExpExecArray))
          fail(`untrue: ${shape}`, `case ${i}: ${text}`)
      }
      // not everything read: the sentences under the title say so, whatever else they say
      const lead = blocks.find((b) => b.kind === 'lead')
      if (
        !t.readAll &&
        !/read in full|read only in the diff|nothing of it was read/.test(
          lead?.kind === 'lead' ? lead.text : '',
        )
      ) {
        fail(
          `not said that not all was read: ${one.source.headline}${t.merged ? ' merged' : ''}`,
          `case ${i}`,
        )
      }
      // a scan match is said in whatever is posted, and by the sentence that holds the approval on an open one
      if (one.source.scanHold !== null) {
        const held = /reads like an order to an AI reviewer or holds hidden characters/.test(body)
        const { headline, own } = one.source
        const asks = headline === 'requested' || headline === 'request_stands'
        // nobody can ask for changes on their own pull request, and an approval has no scan match
        const open = !t.merged && !headline.startsWith('approved') && !(own && asks)
        if (open && !held) {
          fail(`the scan match is not said: ${headline}`, `case ${i}`)
        }
      }
      // a name of a file that is no link is in a code span
      const bare = body.replace(/`[^`\n]*`/g, '').replace(/\[[^\]\n]*\]\([^)\n]*\)/g, '')
      const name = /\S*[\w-]\.(?:ts|md|sql|png)\b\S*/.exec(bare)
      if (name) fail('a file name outside a code span and a link', `case ${i}: ${name[0]}`)
      // why a question has to be answered now is said
      for (const q of one.source.findings.questions) {
        const why = q.mustFix?.must ? q.mustFix.why : ''
        const first = one.source.fixFirst && one.source.headline !== 'approved_with_comments'
        if (why && first && one.source.findings.fixFirst?.includes(q.id) && !body.includes(why)) {
          fail('a question to answer first without why now', `case ${i}: ${why}`)
        }
      }
    }
    assert.ok(answered > 100, `answered points are said (${answered})`)
    assert.deepEqual(
      [...wrong].map(([kind, { count, example }]) => `${kind} (${count}; ${example})`).sort(),
      [],
    )
  })
})

describe('a finding’s words open no heading and no list of their own', () => {
  const bodies = [
    '# one',
    'text\n---',
    '- # two',
    '1. ## three',
    '* - ### four',
    '- item\n  ---',
    '- item\n\n    # five',
    '  - a\n    - b\n      ===',
    '+ 2) # six',
    '1.\n    # seven',
    '+\n    # eight',
    '- a\nb\n    ===',
    '1. a\nb\n    # nine',
  ]
  it('makes no heading, after list markers and inside lists too', () => {
    for (const body of bodies) {
      const html = renderGfm(asPosted(body))
      assert.doesNotMatch(html, /<h[1-6]/, `${JSON.stringify(body)} -> ${html}`)
    }
  })

  it('leaves a line of indented code outside a list as it was', () => {
    assert.equal(asPosted('text\n\n    # code'), 'text\n\n    # code')
  })

  it('opens no list with a title, and the title is read back from a comment', () => {
    const titles = [
      '- a',
      '+ b',
      '1. c',
      '12) d',
      '-',
      '---',
      '===',
      '# e',
      '- # f',
      '1. - g',
      'h - i',
      '-j',
    ]
    for (const title of titles) {
      const written = listless(asPosted(title))
      assert.doesNotMatch(renderGfm(`- ${written}`), /<li>\s*<(?:ul|ol|h[1-6]|hr)/, title)
      assert.doesNotMatch(renderGfm(written), /<(?:ul|ol|h[1-6])/, title)
      assert.equal(held(written), title)
    }
  })
})
