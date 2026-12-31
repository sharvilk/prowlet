// The words and the shape of a review. The input is plain data about what was found and decided; the output is a list
// of blocks (title, lead, sections, folds, notes, footer) and `joinReview` writes them as Markdown. Nothing here
// decides what a review does: it only writes it down, so that a long review can be shortened block by block.
//
// A finding's title, text and fix are text already cleaned for Markdown; paths are as the diff names them; every other
// string is PRowlet's own. Only two kinds of links are written: a file at the commit that was read, and PRowlet's own
// repository.

import { NOT_APPROVED_SENTENCES } from './approvalGates.js'
import { commandSafe, withoutOrders } from './markup.js'
import type { FileKind } from './fileKinds.js'
import {
  KIND_WORDS,
  PART_LABELS,
  TRIGGERED,
  findingLost,
  listed,
  unfinishedLists,
  unreadCount,
  unreadSentences,
} from './lensLine.js'
import type { UnreadAnswer } from './lensLine.js'
import {
  OUTSIDE_CLEARS,
  OUTSIDE_PLACE_CLEARS,
  fileAddress,
  outsideLabel,
  NO_PLACE,
  placeNamed,
} from './outsideDiff.js'
import type { OutsideDiff } from './outsideDiff.js'
import { isPlainPath } from './plainPath.js'
import { fenceFor } from './prompts.js'
import type { FooterStyle } from './publishingSettings.js'
import { held, inert, listless, posted, shown, shownKept } from './shownText.js'

export type ReviewResult =
  | 'approved'
  | 'approved_with_comments'
  /** An approval given once what held it back cleared; the review of the commit holds the comments. */
  | 'approved_later'
  | 'comment'
  | 'changes_requested'
  | 'request_stands'

/** Who reads it: the pull request's people, its author who is the owner, or the owner alone as a private draft. */
export type ReviewAudience = 'posted' | 'own' | 'private_draft'

export type TextPlace = { path: string; line: number | null; endLine: number | null }

export type TextFinding = TextPlace & {
  /** Cleaned one-line title. */
  title: string
  /** Cleaned text, or null to show the title alone. Never written when the finding has a comment on its line. */
  text: string | null
  /** Cleaned one-sentence fix, or null. */
  fix: string | null
  /** A comment on the changed line says the rest. */
  onLine: boolean
  /** Why it has to be fixed now, a sentence already cleaned, or null. */
  why?: string | null
  /** Other places the same problem shows. */
  also?: readonly (TextPlace & { outside?: OutsideDiff })[]
  diagram?: string | null
  outside?: OutsideDiff
  /** The thread's address when the point was already answered there: it gets no new comment and is listed with that. */
  answered?: string
}

export type NotApproved =
  /** A clause of PRowlet's own, for example `there is a merge conflict`. */
  | { kind: 'because'; reason: string }
  /** Changed files were not opened, which is what a short count of files read is put down to. */
  | { kind: 'unread' }
  /** `follows`: an approval is held for when they pass. */
  | { kind: 'checks_running'; follows?: true }
  | { kind: 'second_reading' }

export type DiffOnlyFile = { path: string; mark?: 'opened' }

/** A changed file that nobody could have read: it is gone, or it is a picture, a font, audio or video. */
export type ClosedFile = { path: string; why: 'deleted' | 'binary' }

export type ReadAmount = {
  /** The changed files that can be opened. */
  total: number
  inFull: number
  /** Files of a large review read lightly, and only in part. */
  lightly?: number
  inPart?: number
  /** The files read only in the diff. */
  diffOnly: readonly DiffOnlyFile[]
  /** The changed files with nothing to open, which count neither as read nor as unread. */
  nothingToOpen?: readonly ClosedFile[]
  /** Set for a large pull request: its plain sentences and the folders not reached. */
  big?: {
    lines: readonly string[]
    unread: readonly { folder: string; count: number; of: number }[]
    outOfMoney: boolean
    nothingLooked: boolean
  }
}

/** `same`: findings of this pass that were folded into another pass's finding of the same problem. */
export type PassCount = {
  lens: string
  found: number
  questions: number
  nits: number
  same?: number
}

export type ScanPlaceText =
  | { words: string }
  /** `path` null: a changed file whose name is not repeated. */
  | { path: string | null; line: number | null }

export type ReviewTextInput = {
  result: ReviewResult
  audience: ReviewAudience
  ownerLogin: string
  /** `owner/name`. */
  repo: string
  /** The commit that was read: 40 hex digits. */
  head: string
  merged: { laterHead: boolean } | null
  askedAgain: boolean
  /** This review also takes back an earlier request for changes. */
  tookBack: boolean | 'can_follow'
  fixFirst: readonly TextFinding[]
  /** Questions that have to be answered before merging: they could not be settled, so none of them is a fix. */
  toAnswer: readonly TextFinding[]
  /** Under a request for changes: what else to fix, beyond what the request rests on (which is `fixFirst`). */
  alsoFixFirst: readonly TextFinding[]
  questions: readonly TextFinding[]
  canWait: readonly TextFinding[]
  /**
   * The owner does not have PRowlet say what to fix first: `canWait` then holds every finding above a nit, the most
   * serious first, and nothing says whether it can wait.
   */
  unranked?: boolean
  nits: readonly TextFinding[]
  /** Nits the size limit leaves no room to list; they are counted. */
  nitsLeftOut?: number
  /** Nits that are comments on their lines and stand nowhere in the review. */
  nitsOnLines?: number
  /** For `approved_later`: the review of this commit holds small comments. */
  commentsAbove?: boolean
  /** Findings the double check ruled out, shown in a private draft so that none is lost. */
  ruledOut: readonly TextFinding[]
  since: {
    fixed: readonly { title: string; cited: string }[]
    fixedCount: number
    /** Every earlier finding was found fixed: none is open or set aside. */
    allGone: boolean
    /** Some earlier finding is still there or not settled. */
    othersOpen: boolean
    /** Those the review found still there; one it could not settle is asked as a question and not counted here. */
    openCount: number
  } | null
  setAside: {
    byOwner: number
    byNote: number
    /** `raised`: why the finding is no longer covered; a security one may be rated as it was. */
    cameBack: readonly { title: string; severity: string; raised?: 'severity' | 'security' }[]
  }
  notApproved: NotApproved | null
  /** A request for changes of the reviewer's own stays because this review's second reading did not finish. */
  requestStill?: true
  /** A request for changes of the reviewer's own stands on the pull request. */
  requestOpen?: true
  /** The safety scan matched: where. `places` null: an earlier review of this commit says where. */
  scan: { places: readonly ScanPlaceText[] | null; more: number } | null
  /** Invisible characters in the added code. */
  hidden: {
    places: readonly { character: string; path: string; line: number }[]
    more: number
  } | null
  read: ReadAmount
  passes: readonly PassCount[]
  /** The top-up's reading lists that did not finish. */
  unfinishedLists?: number
  /** The readings whose answer was not read whole. */
  unreadAnswers?: readonly UnreadAnswer[]
  riskKinds: readonly FileKind[]
  /** How many passes ran in all, and how long they took; null when not known. */
  run: { passes: number; minutes: number } | null
  /** The request came through a team. */
  team: { slug: string | null } | null
  footerStyle: FooterStyle
  /** The most file names the folded part lists; null lists them all. */
  footerFiles: number | null
  /** Sentences of PRowlet's own that stay visible in every style. */
  notes: readonly string[]
  /** How many findings were cut to their titles to fit the size limit. */
  titlesOnly: number
  /** Places are named without links, to fit the size limit. */
  unlinked?: true
  redacted: boolean
  /** PRowlet's own page, as the package states it, which its name links to; null writes the name alone. */
  prowletAddress: string | null
}

export type Item = { line: string; detail: string | null }

export type Block =
  | { kind: 'title'; text: string }
  | { kind: 'lead'; text: string }
  | {
      kind: 'section'
      id: 'person' | 'fix_first' | 'also' | 'to_answer' | 'questions' | 'can_wait'
      heading: string
      intro: string | null
      items: Item[]
    }
  | {
      kind: 'fold'
      id: 'nits' | 'ruled_out' | 'about'
      summary: string
      lines: string[]
      items: Item[]
    }
  | { kind: 'note'; text: string }
  | { kind: 'footer'; lines: string[] }

/** The titles by which PRowlet later knows a review as its own approval or request for changes. */
export const APPROVED_TITLE = '✅ Approved'
export const REQUESTED_TITLE = '🔴 Changes requested'
/** A title as it stands in the posted text: the review's first line. */
export const titleLine = (title: string): string => `### ${title}`

const SCAN_MATCHED =
  'Some text in this pull request reads like an order to an AI reviewer or holds hidden characters'
/** The sentence by which a later look at the same commit knows that the safety scan matched it. */
export const SCAN_HELD_SENTENCE = `${SCAN_MATCHED}, so it is not approved.`

export const REDACTED_NOTE =
  'Some text that looked like a secret or a local path was replaced with a REDACTED marker.'
const UNLINKED_NOTE = 'This review is long, so its places are not linked.'
/** The words with which the sentences under the title count what was read. */
const COUNTS_READ = /read in full|nothing of it was read|read only in the diff\./
const MAX_FOLDERS = 12
const MAX_NAMED_IN_FOLDER = 3
const MAX_NAMED_PLACES = 2
/** The most files left to the diff that the visible line of a review without its folded part names. */
const MAX_NAMED_UNREAD = 3
/** The most files with nothing to open that are named. */
const MAX_NAMED_CLOSED = 10
const MAX_VISIBLE_FOOTER = 300

const WORDS = ['', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten']
/** A number as a title writes it: a word up to ten. */
const inWords = (n: number): string => WORDS[n] ?? String(n)
/** A number as a sentence writes it: `one`, then digits. */
const inDigits = (n: number): string => (n === 1 ? 'one' : String(n))
const capital = (text: string): string => `${text.charAt(0).toUpperCase()}${text.slice(1)}`
const plural = (n: number, one: string, many: string): string => (n === 1 ? one : many)

// ── Places ───────────────────────────────────────────────────────────────────────────────────────

/** A name that reads in Markdown as it is written: no character of it can start anything. */
const PLAIN_NAME = /^(?:[A-Za-z0-9.\-/]|(?<=[A-Za-z0-9])_(?=[A-Za-z0-9]))+$/
/** GitHub makes a link of `www.` wherever it stands outside a code span. */
const named = (text: string): string =>
  PLAIN_NAME.test(text) && !/www\./i.test(text) ? text : shown(text)

const WELL_FORMED = /^(?:[^\uD800-\uDFFF]|[\uD800-\uDBFF][\uDC00-\uDFFF])*$/

/** The last part of a path, with as many folders before it as tell it from every other path of the review. */
function shortNames(paths: Iterable<string>): (path: string) => string {
  const all = [...new Set(paths)].map((path) => path.split('/'))
  return (path) => {
    const parts = path.split('/')
    for (let take = 1; take < parts.length; take++) {
      const tail = parts.slice(-take).join('/')
      const same = all.filter((other) => other.slice(-take).join('/') === tail)
      if (same.length <= 1) return tail
    }
    return path
  }
}

type Places = {
  name: (path: string) => string
  input: Pick<ReviewTextInput, 'repo' | 'head' | 'read' | 'unlinked'>
}

/** A file and its lines, linked to them at the commit that was read when there is such a file there. */
function link(place: TextPlace & { outside?: OutsideDiff }, at: Places): string {
  const { path, line, endLine, outside } = place
  // words that are no file's name are not repeated as a place
  if (outside !== undefined && !placeNamed(path, outside)) return NO_PLACE
  const end = line !== null && endLine !== null && endLine > line ? endLine : null
  const lines = line === null ? '' : `:${line}${end === null ? '' : `-${end}`}`
  const text = named(`${at.name(path)}${lines}`)
  const gone =
    outside === undefined
      ? (at.input.read.nothingToOpen ?? []).some(
          (file) => file.path === path && file.why === 'deleted',
        )
      : !(outside.exists && isPlainPath(path))
  const label = outside === undefined ? '' : `${outsideLabel(outside)} `
  // With no link to carry it, a place outside the diff needs its whole path: what is said is about that path alone.
  if (gone || at.input.unlinked || !WELL_FORMED.test(path)) {
    const unlinked = outside === undefined ? `${at.name(path)}${lines}` : `${path}${lines}`
    return `${label}${shown(unlinked)}`
  }
  const anchor = line === null ? '' : `#L${line}${end === null ? '' : `-L${end}`}`
  return `${label}[${text}](${fileAddress(at.input.repo, at.input.head, path)}${anchor})`
}

function alsoSentence(finding: TextFinding, at: Places): string | null {
  const also = finding.also ?? []
  const own = link(finding, at)
  // another finding of the same file as a whole points at no other place
  const places = [...new Set(also.map((place) => link(place, at)))].filter((place) => place !== own)
  if (places.length === 0) return null
  const first = places.slice(0, MAX_NAMED_PLACES)
  const more = places.length - first.length
  const list =
    more === 0
      ? listed(first)
      : `${first.join(', ')} and ${inDigits(more)} more ${plural(more, 'place', 'places')}`
  const clears =
    finding.outside === undefined && also.some((place) => place.outside !== undefined)
      ? ` ${OUTSIDE_PLACE_CLEARS}`
      : ''
  return `The same goes for ${list}.${clears}`
}

/** The diagram in a code block whose fence no line of it can close, labelled as plain text. */
export function diagramBlock(input: string): string {
  const diagram = commandSafe(withoutOrders(input))
  const fence = fenceFor(diagram)
  return `${fence}text\n${diagram}\n${fence}`
}

/** What happens, what would fix it, the diagram and the other places: the same words wherever a finding is written. */
function explanation(finding: TextFinding, at: Places): (string | null)[] {
  return [
    finding.text ? posted(finding.text) : null,
    finding.fix ? `**What would fix it:** ${posted(finding.fix)}` : null,
    finding.diagram ? diagramBlock(finding.diagram) : null,
    alsoSentence(finding, at),
  ]
}

/**
 * What stands under a finding whose point was answered, in place of saying it again. It is true only of a finding that
 * gets no comment on its line because somebody who may answer did so, in the thread the address names.
 */
const answeredSentence = (address: string): string =>
  `Answered before in [this thread](${address}), thanks. Still open, so it is listed here without a new comment.`

/** What a finding says under its line: nothing when a comment on the changed line says it. */
function detailOf(finding: TextFinding, at: Places, severityIsNit: boolean): string | null {
  if (finding.answered !== undefined) {
    // the answered comment may name other places than these, or only count them
    const also = alsoSentence(finding, at)
    return also === null
      ? answeredSentence(finding.answered)
      : `${answeredSentence(finding.answered)}\n\n${also}`
  }
  const parts: (string | null)[] = [finding.why ? posted(finding.why) : null]
  if (!finding.onLine) {
    parts.push(
      ...explanation(finding, at),
      finding.outside !== undefined && !severityIsNit ? OUTSIDE_CLEARS : null,
    )
  }
  const said = parts.filter((part): part is string => !!part)
  return said.length === 0 ? null : said.join('\n\n')
}

/** A title as a line of its own writes it: on one line, without the full stop that ends it. */
const titled = (title: string): string =>
  listless(posted(title.replace(/\s+/g, ' ').trim()).replace(/(?<![.\\])\.$/, ''))

/** `Title: file.ts:12`. */
function itemOf(finding: TextFinding, at: Places, nit = false): Item {
  const title = titled(finding.title)
  return {
    line: nit ? `${link(finding, at)} ${title}` : `${title}: ${link(finding, at)}`,
    detail: detailOf(finding, at, nit),
  }
}

// ── Comments on lines ────────────────────────────────────────────────────────────────────────────

/** How a finding with a comment on its line stands: a nit, or above a nit and to fix first, able to wait, or neither said. */
export type Standing = 'fix' | 'follow_up' | 'wait' | 'unknown' | 'nit'

const STANDINGS: Readonly<Record<Standing, { sign: string; said: string | null }>> = {
  fix: { sign: '🔴', said: 'This needs a fix before merging.' },
  /** The pull request was merged while it was being read. */
  follow_up: { sign: '🔴', said: 'Fix first.' },
  wait: { sign: '🟡', said: 'This can wait.' },
  unknown: { sign: '💬', said: null },
  nit: { sign: '🟡', said: null },
}

/**
 * The comment on a finding's line: the sign and the title, how it stands, what happens, what would fix it, the diagram
 * and the other places. `paths` are every path the review names, so that a file has the same short name in the comment
 * as in the review.
 */
export function lineComment(
  finding: TextFinding,
  standing: Standing,
  input: Places['input'],
  paths: Iterable<string>,
): string {
  const { sign, said } = STANDINGS[standing]
  const first = `${sign} **${titled(finding.title)}**`
  const at: Places = { input, name: shortNames(paths) }
  return [said === null ? first : `${first}\n${said}`, ...explanation(finding, at)]
    .filter((part) => !!part)
    .join('\n\n')
}

const COMMENT_TITLE = new RegExp(
  `^(?:${[...new Set(Object.values(STANDINGS).map((one) => one.sign))].join('|')}) \\*\\*(.+)\\*\\*$`,
  'u',
)
/** The first line of a comment as versions up to 0.1.0-beta.25 wrote it: `**major, fix first: Title**`. */
const COMMENT_TITLE_UP_TO_BETA_25 =
  /^\*\*(?:blocker|major|minor|nit)(?:, (?:fix before merging|fix first))?: (.+)\*\*$/

/**
 * The title of a comment on a line that PRowlet wrote, as the finding holds it (cleaned, escapes and all) but without
 * a full stop at its end, or null for any other text. Whose comment it is stays the caller's to check.
 */
export function titleInComment(body: unknown): string | null {
  if (typeof body !== 'string') return null
  const first = body.split(/\r?\n/, 1)[0] ?? ''
  const title = (COMMENT_TITLE.exec(first) ?? COMMENT_TITLE_UP_TO_BETA_25.exec(first))?.[1]
  return title === undefined ? null : held(title)
}

// ── Title and lead ───────────────────────────────────────────────────────────────────────────────

const readAll = (read: ReadAmount): boolean =>
  read.inFull >= read.total && read.big?.nothingLooked !== true

/** The title of a review with something to do before merging, or null when nothing has to be. */
function beforeMerging({ fixFirst, toAnswer }: ReviewTextInput): string | null {
  const [fixes, asked] = [fixFirst.length, toAnswer.length]
  if (fixes + asked === 0) return null
  const what = fixesAndQuestions(fixes, asked, inWords)
  return `${fixes > 0 ? '🛠️' : '❓'} ${capital(what)} before this merges`
}

/** `two fixes and one question`, in the words the review's title uses; `number` writes each count. */
export function fixesAndQuestions(
  fixes: number,
  asked: number,
  number: (n: number) => string,
): string {
  return [
    fixes > 0 ? `${number(fixes)} ${plural(fixes, 'fix', 'fixes')}` : '',
    asked > 0 ? `${number(asked)} ${plural(asked, 'question', 'questions')}` : '',
  ]
    .filter((part) => part !== '')
    .join(' and ')
}

function title(input: ReviewTextInput): string {
  const { result, questions, canWait, read } = input
  if (result === 'changes_requested') return REQUESTED_TITLE
  if (result === 'request_stands') return '🔴 The request for changes stands'
  if (result !== 'comment') return APPROVED_TITLE
  if (input.merged !== null) return '👀 Merged while it was being read'
  if (input.scan !== null || input.hidden !== null) return '👀 This needs a person'
  if (read.big?.nothingLooked) return '👀 Not read'
  const before = beforeMerging(input)
  if (before !== null) return before
  if (canWait.length > 0) {
    if (!input.unranked) {
      return readAll(read)
        ? `🟡 Nothing ${lostAny(input) ? 'else ' : ''}has to be fixed first`
        : `🟡 Nothing ${lostAny(input) ? 'else ' : ''}found that has to be fixed first`
    }
    const n = canWait.length
    return `💬 ${capital(inWords(n))} ${plural(n, 'comment', 'comments')}`
  }
  if (questions.length > 0) {
    const n = questions.length
    return `❓ ${capital(inWords(n))} ${plural(n, 'question', 'questions')}`
  }
  if (!readAll(read)) {
    return `👀 Nothing ${moreThanListed(input) ? 'else ' : ''}found in what was read`
  }
  return lostAny(input) ? '✅ Nothing else to fix' : '✅ Nothing to fix'
}

/** `There are 3 small comments on the code`. */
function smallComments(findings: readonly TextFinding[]): string {
  const n = findings.length
  const onLine = findings.filter((finding) => finding.onLine).length
  const where = onLine === n ? ' on the code' : onLine === 0 ? ' below' : ''
  return `There ${plural(n, 'is', 'are')} ${inDigits(n)} small ${plural(n, 'comment', 'comments')}${where}`
}

/** Whether findings of this review were set aside, by its owner or by a note: found, and not listed. */
const anySetAside = ({ setAside }: ReviewTextInput): boolean =>
  setAside.byOwner + setAside.byNote > 0

const lostAny = ({ unreadAnswers }: ReviewTextInput): boolean => findingLost(unreadAnswers ?? [])

/** Whether the review may not say that it found nothing: something was found and set aside, or lost. */
const moreThanListed = (input: ReviewTextInput): boolean => anySetAside(input) || lostAny(input)

function lastTime(since: ReviewTextInput['since']): string | null {
  if (since === null) return null
  const { fixedCount: fixed, openCount: open, allGone, othersOpen } = since
  const still =
    open === 0
      ? null
      : `${capital(inDigits(open))} from last time ${plural(open, 'is', 'are')} still there.`
  if (fixed === 0) return still
  const one = fixed === 1
  const what = allGone
    ? one
      ? 'The problem from last time is'
      : `The ${fixed} problems from last time are`
    : othersOpen
      ? `${capital(inDigits(fixed))} of the problems from last time ${plural(fixed, 'is', 'are')}`
      : one
        ? 'A problem from last time is'
        : `${fixed} problems from last time are`
  const gone = `${what} gone, thanks for fixing ${one ? 'it' : 'them'}.`
  return still === null ? gone : `${gone} ${still}`
}

/** That files left to the diff hold the approval, with how many where they can be counted. */
function unreadSentence({ total, inFull, big, diffOnly, nothingToOpen }: ReadAmount): string {
  // a file the reading pass opened was not reviewed, but it is not what holds the approval
  const only = total - inFull - diffOnly.filter((file) => file.mark === 'opened').length
  if (big !== undefined || only <= 0) {
    return 'Not approved: some changed files were reviewed from the diff only.'
  }
  if (only === total) return 'Not approved: no changed file was read in full.'
  // files with nothing to open are changed ones too, and are not among these
  const files = nothingToOpen?.length ? 'files' : 'changed files'
  return `Not approved: ${only} of the ${total} ${files} ${plural(only, 'was', 'were')} read only in the diff.`
}

function notApprovedSentences(input: ReviewTextInput): string | null {
  const why = input.notApproved
  // nobody can approve their own pull request, and a merged or approved one has nothing left to say of it
  if (why === null || input.audience === 'own' || input.merged !== null) return null
  if (why.kind === 'checks_running') {
    return why.follows
      ? 'Not approved yet: the checks are still running. If they pass and nothing else has changed, an approval follows.'
      : 'Not approved: the checks are still running.'
  }
  if (why.kind === 'second_reading') {
    return 'Not approved: the second, deeper reading did not finish. Ask for the review again to run it.'
  }
  if (why.kind === 'unread') return unreadSentence(input.read)
  return `Not approved: ${why.reason}.`
}

/** The sentences about a result that is a comment, not yet merged, with nothing that stops it being read. */
function commentLead(input: ReviewTextInput): (string | null)[] {
  const still = input.requestStill
    ? `The request for changes still stands until a review finishes the second, deeper reading, finds none of its problems, and a second check rules out whatever else it finds at its level; @${input.ownerLogin} can also dismiss it.`
    : null
  const said = [...commentSentences(input), still]
  // A request that stands is said whatever this review would ask for, unless a sentence above already says so.
  const open =
    input.requestOpen === true &&
    still === null &&
    !said.join(' ').includes(NOT_APPROVED_SENTENCES.request_standing)
      ? `${NOT_APPROVED_SENTENCES.request_standing}; @${input.ownerLogin} can dismiss it.`
      : null
  return [...said, open]
}

function commentSentences(input: ReviewTextInput): (string | null)[] {
  const { fixFirst, questions, canWait, read } = input
  const q = questions.length
  if (input.scan !== null) {
    const said = input.audience === 'own' ? `${SCAN_MATCHED}.` : SCAN_HELD_SENTENCE
    return [said, 'Most such matches are ordinary words.']
  }
  if (input.hidden !== null) {
    return [
      input.audience === 'own'
        ? 'The change adds invisible characters to code.'
        : 'The change adds invisible characters to code, so it is not approved.',
    ]
  }
  if (read.big?.nothingLooked) {
    return ['This pull request is large, and nothing of it was read.', notApprovedSentences(input)]
  }
  if (fixFirst.length + input.toAnswer.length > 0) {
    const also =
      q === 0
        ? canWait.length > 0
          ? 'The rest can wait.'
          : null
        : `There ${plural(q, 'is', 'are')} also ${inDigits(q)} ${plural(q, 'question', 'questions')}${
            canWait.length > 0 ? ', and the rest can wait' : ''
          }.`
    return [also, lastTime(input.since)]
  }
  const reason = notApprovedSentences(input)
  if (input.unranked && canWait.length > 0) {
    const also =
      q === 0
        ? null
        : `There ${plural(q, 'is', 'are')} also ${inDigits(q)} ${plural(q, 'question', 'questions')}.`
    return [also, lastTime(input.since), reason]
  }
  if (canWait.length > 0) {
    const asked = q === 0 ? '' : ` and ${inDigits(q)} ${plural(q, 'question', 'questions')}`
    const comments = smallComments(canWait)
    const where = readAll(read) ? '' : ' in what was read'
    const said =
      q === 0
        ? `${comments} that can wait.`
        : `${comments}${asked}, and nothing ${lostAny(input) ? 'else ' : ''}has to be fixed${where}.`
    return [said, lastTime(input.since), reason]
  }
  if (q > 0) {
    return [
      `Nothing ${lostAny(input) ? 'else ' : ''}has to be fixed as far as ${readAll(read) ? 'the code' : 'what was read'} shows.`,
      `Could you check ${q === 1 ? 'this one' : `these ${inWords(q)}`}? ${plural(q, 'It', 'They')} could not be settled from it.`,
      lastTime(input.since),
      reason,
    ]
  }
  if (!readAll(read)) {
    if (reason !== null && input.notApproved?.kind === 'unread') {
      return [`${readInPart(read)}, so this is not approved.`, lastTime(input.since)]
    }
    return [`${readInPart(read)}.`, lastTime(input.since), reason]
  }
  return [allRead(input), lastTime(input.since), reason]
}

/** How many files were read in full when not all were, without the full stop. */
function readInPart(read: ReadAmount): string {
  const { total, inFull } = read
  if (inFull === 0) return 'No file was read in full'
  const other =
    read.big === undefined ? `, the other ${inDigits(total - inFull)} only in the diff` : ''
  return `${inFull} of ${total} files ${plural(inFull, 'was', 'were')} read in full${other}`
}

function allRead(input: ReviewTextInput): string {
  const { read } = input
  const { total } = read
  const lost = lostAny(input)
  if (total === 0 && lost) return 'Nothing else here has to change.'
  if (total === 0) {
    return read.nothingToOpen?.length
      ? 'The change only deletes files or changes binary ones, so there was nothing to open.'
      : 'Nothing here has to change.'
  }
  const said = total === 1 ? 'The one file was read' : `All ${total} files read`
  if (lost) return `${said}, and nothing else in what was read has to change.`
  return `${said}, and nothing in ${total === 1 ? 'it' : 'them'} has to change.`
}

function approvedLead(input: ReviewTextInput): (string | null)[] {
  if (input.result === 'approved_later') {
    return [
      'What held the approval back has cleared.',
      input.commentsAbove ? 'The small comments are in the review of this commit above.' : null,
    ]
  }
  const { canWait } = input
  if (canWait.length === 0 && input.questions.length === 0) {
    const all = readAll(input.read)
    return [
      'Looks good.',
      all
        ? allRead(input)
        : `Nothing ${lostAny(input) ? 'else ' : ''}in what was read has to change.`,
      lastTime(input.since),
    ]
  }
  return [
    'Looks good.',
    canWait.length === 0
      ? null
      : `${smallComments(canWait)}, and ${
          canWait.length === 1 ? 'it does not have' : 'none of them has'
        } to hold this up.`,
    lastTime(input.since),
  ]
}

function requestLead(input: ReviewTextInput): (string | null)[] {
  const n = input.fixFirst.length
  // a later look at the same commit knows by this sentence that the scan matched it
  const scanned = input.scan !== null && input.audience !== 'own' && input.merged === null
  if (input.result === 'request_stands') {
    const standing = n + input.alsoFixFirst.length
    return [
      scanned ? SCAN_HELD_SENTENCE : null,
      standing === 0
        ? 'Its problems are still in this commit.'
        : standing === 1
          ? 'The problem below is in this commit.'
          : `The ${standing} problems below are in this commit.`,
    ]
  }
  // the request rests on the first of what is listed; what follows it has to be fixed as well
  const more = input.alsoFixFirst.length
  const all = n + more
  const rests =
    more > 0 && n > 0 ? `; this request rests on the first${n === 1 ? '' : ` ${inWords(n)}`}` : ''
  const problems = all === 1 ? 'One problem has' : `${all === 0 ? 'The' : all} problems have`
  const none = rests === '' ? 'none of these problems' : 'none of the problems it rests on'
  return [
    scanned ? SCAN_HELD_SENTENCE : null,
    `${problems} to be fixed before this merges${rests}.`,
    `This request goes away by itself once a review of a new commit finds ${none}, and a second check rules out whatever else it finds at this level, with its second, deeper reading finished where it needs one; @${input.ownerLogin} can also dismiss it.`,
  ]
}

/** What of a merged pull request is worth going back to, or null when nothing was listed as urgent. */
function followUp(input: ReviewTextInput): string | null {
  const [n, m] = [input.fixFirst.length, input.toAnswer.length]
  const fixes = n > 0 ? `${inDigits(n)} ${plural(n, 'thing is', 'things are')} worth fixing` : ''
  const asked = `${inDigits(m)} ${plural(m, 'question', 'questions')}`
  if (m === 0) return n === 0 ? null : `${capital(fixes)} in a follow-up.`
  if (n === 0) return `${capital(asked)} ${plural(m, 'is', 'are')} worth answering in a follow-up.`
  return `${capital(fixes)} and ${asked} answering in a follow-up.`
}

function mergedLead(input: ReviewTextInput): (string | null)[] {
  // where nothing is said to come first, a question may be as serious as any finding
  const c = input.unranked ? input.canWait.length + input.questions.length : 0
  const small = input.questions.length + input.canWait.length + input.nits.length
  const { read, scan, hidden } = input
  const whole = readAll(read)
  // "Nothing" is said only of a pull request read whole, in which nothing at all was found or matched
  const nothing = !whole
    ? read.big?.nothingLooked
      ? null
      : `Nothing ${moreThanListed(input) ? 'else ' : ''}was found in what was read.`
    : scan === null && hidden === null
      ? `Nothing ${lostAny(input) ? 'else ' : ''}needs a follow-up.`
      : null
  const quiet =
    small + (input.nitsLeftOut ?? 0) + (input.nitsOnLines ?? 0) > 0
      ? 'None of the comments needs a follow-up right away.'
      : nothing
  return [
    // nothing approves a merged pull request, so these say only that a person should look
    scan === null ? null : 'The safety scan matched text in this pull request.',
    hidden === null ? null : 'The change adds invisible characters to code.',
    whole
      ? null
      : read.big?.nothingLooked
        ? 'This pull request is large, and nothing of it was read.'
        : `${readInPart(read)}.`,
    c > 0
      ? `${capital(inDigits(c))} ${plural(c, 'comment is', 'comments are')} worth a look in a follow-up.`
      : (followUp(input) ?? quiet),
    input.merged?.laterHead
      ? `The review read ${input.head.slice(0, 7)}; later commits were not read.`
      : null,
  ]
}

const TOOK_BACK_LINES = {
  gone: 'The earlier request for changes is taken back: the problems it rested on are not in this commit.',
  later:
    'The earlier request for changes is taken back: none of the problems it rested on is a reason to ask for changes now.',
}

function lead(input: ReviewTextInput): string {
  const sentences =
    input.result === 'changes_requested' || input.result === 'request_stands'
      ? requestLead(input)
      : input.result !== 'comment'
        ? approvedLead(input)
        : input.merged !== null
          ? mergedLead(input)
          : commentLead(input)
  // wherever not everything was read, the sentences say how much was
  const counted = sentences.some((said) => said !== null && COUNTS_READ.test(said))
  const amount =
    readAll(input.read) || counted || input.result === 'approved_later'
      ? null
      : `${readInPart(input.read)}.`
  return [
    input.askedAgain ? 'Reviewed again, as asked.' : null,
    input.tookBack === false ? null : TOOK_BACK_LINES[input.tookBack === true ? 'gone' : 'later'],
    ...sentences,
    amount,
  ]
    .filter((sentence) => sentence !== null)
    .join(' ')
}

// ── Sections ─────────────────────────────────────────────────────────────────────────────────────

function scanItems(input: ReviewTextInput, at: Places): Item[] {
  const items: string[] = []
  const { scan, hidden } = input
  if (scan !== null) {
    if (scan.places === null) items.push('An earlier review of this commit says where.')
    else {
      for (const place of scan.places) {
        if ('words' in place) items.push(place.words)
        else if (place.path === null) {
          items.push(`a changed file${place.line === null ? '' : `, line ${place.line}`}`)
        } else items.push(link({ path: place.path, line: place.line, endLine: null }, at))
      }
      if (scan.more > 0) items.push(`and ${scan.more} more`)
    }
  }
  if (hidden !== null) {
    for (const place of hidden.places) {
      const where = link({ path: place.path, line: place.line, endLine: null }, at)
      items.push(`An invisible character (${place.character}) at ${where}; write it as an escape.`)
    }
    if (hidden.more > 0) items.push(`and ${hidden.more} more`)
  }
  return [...new Set(items)].map((line) => ({ line, detail: null }))
}

function sections(input: ReviewTextInput, at: Places): Block[] {
  if (input.result === 'approved_later') return []
  const blocks: Block[] = []
  const add = (
    id: Extract<Block, { kind: 'section' }>['id'],
    heading: string,
    items: Item[],
    intro: string | null = null,
  ): void => {
    if (items.length > 0) blocks.push({ kind: 'section', id, heading, intro, items })
  }
  add('person', '👀 Where to look', scanItems(input, at))
  const requested = input.result === 'changes_requested' || input.result === 'request_stands'
  const items = (findings: readonly TextFinding[]): Item[] =>
    findings.map((finding) => itemOf(finding, at))
  add(
    'fix_first',
    input.merged !== null ? '🔴 Fix in a follow-up' : '🔴 Fix before merging',
    items(input.fixFirst),
  )
  add(
    'also',
    input.merged !== null ? '🔴 Also fix in a follow-up' : '🔴 Also fix before merging',
    items(input.alsoFixFirst),
  )
  add(
    'to_answer',
    input.merged !== null ? '❓ To answer in a follow-up' : '❓ To answer before merging',
    items(input.toAnswer),
    input.toAnswer.length === 1
      ? `This one could not be settled from the code${input.merged === null ? ', and it decides whether this can merge' : ''}.`
      : `These could not be settled from the code${input.merged === null ? ', and they decide whether this can merge' : ''}.`,
  )
  const q = input.questions.length
  // Under the title that counts them the lead has already asked.
  const asked = q > 0 && input.toAnswer.length === 0 && title(input).startsWith('❓')
  add(
    'questions',
    q === 1 ? '❓ A question' : '❓ Questions',
    items(input.questions),
    asked
      ? null
      : `Could you check ${plural(q, 'this one', 'these')}? ${plural(q, 'It', 'They')} could not be settled from the code.`,
  )
  // With nothing to fix first, a finding whose comment says it all is counted in the lead and not listed again.
  const listAll =
    input.fixFirst.length + input.toAnswer.length > 0 || requested || input.unranked === true
  add(
    'can_wait',
    input.unranked ? '💬 Comments' : '🟡 Can wait',
    items(input.canWait.filter((finding) => listAll || !finding.onLine)),
  )
  return blocks
}

// ── Folds and footer ─────────────────────────────────────────────────────────────────────────────

function foldOfFindings(
  id: 'nits' | 'ruled_out',
  findings: readonly TextFinding[],
  at: Places,
  summary: (n: number) => string,
  leftOut = 0,
): Block[] {
  if (findings.length + leftOut === 0) return []
  const items = findings.map((finding) => itemOf(finding, at, id === 'nits'))
  if (leftOut > 0) {
    const what = plural(leftOut, 'more nit', 'more nits')
    items.push({ line: `and ${leftOut} ${what}`, detail: null })
  }
  return [{ kind: 'fold', id, summary: summary(findings.length + leftOut), lines: [], items }]
}

function readWords(read: ReadAmount): string {
  if (read.big?.nothingLooked || (read.total > 0 && read.inFull === 0))
    return 'no file read in full'
  if (read.total === 0) return ''
  const extra = [
    read.lightly ? `${read.lightly} lightly` : '',
    read.inPart ? `${read.inPart} in part` : '',
  ].filter((word) => word !== '')
  if (read.inFull >= read.total) {
    return read.total === 1 ? 'the one file read in full' : `all ${read.total} files read in full`
  }
  const tail = extra.length === 0 ? '' : `, ${listed(extra)}`
  return `${read.inFull} of ${read.total} files read in full${tail}`
}

const MARKS = { opened: ' (opened, not reviewed)' }

/** The files read only in the diff, one line a folder: their names when few, else how many. */
function diffOnlyLines(input: ReviewTextInput): string[] {
  const folders = new Map<string, DiffOnlyFile[]>()
  for (const file of input.read.diffOnly) {
    const folder = file.path.slice(0, file.path.lastIndexOf('/') + 1)
    const held = folders.get(folder)
    if (held === undefined) folders.set(folder, [file])
    else held.push(file)
  }
  if (folders.size === 0) return []
  let room = input.footerFiles ?? Infinity
  const lines: string[] = []
  let cut = 0
  for (const [folder, files] of folders) {
    const names = files.length <= MAX_NAMED_IN_FOLDER
    if (lines.length >= MAX_FOLDERS || (names && room < files.length)) {
      cut += files.length
      continue
    }
    if (names) room -= files.length
    const said = names
      ? files
          .map(
            (file) =>
              `${shown(file.path.slice(folder.length))}${file.mark === undefined ? '' : MARKS[file.mark]}`,
          )
          .join(', ')
      : `${files.length} files`
    lines.push(`- ${folder === '' ? 'the top folder' : shown(folder)}: ${said}`)
  }
  if (cut > 0) lines.push(`- and ${cut} more ${plural(cut, 'file', 'files')}`)
  return ['Read only in the diff:', ...lines]
}

/** The files with nothing to open, each with why; past a few, or past the room left, how many more. */
function closedLines(input: ReviewTextInput): string[] {
  const closed = input.read.nothingToOpen ?? []
  if (closed.length === 0) return []
  const most = Math.min(input.footerFiles ?? Infinity, MAX_NAMED_CLOSED)
  const said = closed.slice(0, most).map((file) => `${shown(file.path)} (${file.why})`)
  const cut = closed.length - said.length
  if (cut > 0) {
    said.push(`${said.length > 0 ? `and ${cut} more` : cut} ${plural(cut, 'file', 'files')}`)
  }
  return [`Nothing to open: ${said.join(', ')}`]
}

function bigLines(read: ReadAmount): string[] {
  if (read.big === undefined) return []
  const [counts = '', ...rest] = read.big.lines
  const past = read.big.outOfMoney ? ", past the reviewer's limit for one review" : ''
  const folders = read.big.unread
    .slice(0, MAX_FOLDERS)
    .map((one) => `${shown(one.folder)} ${one.count} of ${one.of}`)
  const more = read.big.unread.length - folders.length
  if (more > 0) folders.push(`and ${more} more ${plural(more, 'folder', 'folders')}`)
  const not = folders.length === 0 ? '' : `: ${folders.join(', ')}`
  return counts === ''
    ? []
    : [`${inert(counts.replace(/\.$/, ''))}${past}${not}.`, ...rest.map(inert)]
}

function setAsideLines(input: ReviewTextInput): string[] {
  const { byOwner, byNote } = input.setAside
  const who = input.audience === 'private_draft' ? 'you' : `@${input.ownerLogin}`
  return [
    ...(byOwner > 0 ? [`Set aside by ${who}: ${byOwner}`] : []),
    ...(byNote > 0 ? [`Set aside by a note of this repository: ${byNote}`] : []),
  ]
}

function cameBackLines(input: ReviewTextInput): string[] {
  return input.setAside.cameBack.length === 0
    ? []
    : [
        'Set aside before, and back:',
        ...input.setAside.cameBack.map(
          (entry) =>
            `- ${shownKept(entry.title)}, ${
              entry.raised === 'security' ? 'a security finding now' : `rated ${entry.severity} now`
            }`,
        ),
      ]
}

function teamSentence(input: ReviewTextInput): string | null {
  if (input.team === null) return null
  const { slug } = input.team
  if (slug === null) return `Asked for: a team @${input.ownerLogin} is on.`
  return `Asked for: the ${named(slug)} team.`
}

function runSentence(run: ReviewTextInput['run']): string | null {
  if (run === null || run.passes <= 0) return null
  const time =
    run.minutes < 1
      ? 'under a minute'
      : `${run.minutes} ${plural(run.minutes, 'minute', 'minutes')}`
  return `${run.passes} ${plural(run.passes, 'pass', 'passes')} in ${time}.`
}

const CHECKS: Readonly<Record<string, string>> = {
  correctness: 'bugs',
  trace: 'broken flows',
  intent: 'what the description promises',
  security: 'security',
  scrutiny: 'risky files',
}

/** The passes the footer does not name, each with why it ran. */
function otherPasses(input: ReviewTextInput): string | null {
  const others = [...new Set(input.passes.map((pass) => pass.lens))]
    .filter((lens) => !Object.hasOwn(CHECKS, lens))
    .map((lens) => {
      const known = Object.hasOwn(TRIGGERED, lens) ? TRIGGERED[lens] : undefined
      if (known !== undefined) {
        const missed =
          lens === 'top-up' && input.unfinishedLists !== undefined
            ? `; ${unfinishedLists(input.unfinishedLists)}`
            : ''
        return `${known[0]} (${known[1]}${missed})`
      }
      if (lens === 'reading') return 'reading (documents or tests were still unopened)'
      return shown(PART_LABELS[lens] ?? lens)
    })
  return others.length === 0 ? null : `Also ran: ${others.join('; ')}.`
}

function aboutFold(input: ReviewTextInput): Block[] {
  if (input.footerStyle !== 'full' || input.result === 'approved_later') return []
  const lines = [
    [teamSentence(input), runSentence(input.run)].filter((s) => s !== null).join(' '),
    otherPasses(input) ?? '',
    ...unreadSentences(input.unreadAnswers ?? []),
    ...bigLines(input.read),
    ...setAsideLines(input),
    ...cameBackLines(input),
    ...(input.since?.fixed.length
      ? [
          'Fixed since last time:',
          ...input.since.fixed.map(
            (entry) => `- ${shownKept(entry.title)}, ${shownKept(entry.cited)}`,
          ),
          ...(input.since.fixedCount > input.since.fixed.length
            ? [`- and ${input.since.fixedCount - input.since.fixed.length} more`]
            : []),
        ]
      : []),
    ...closedLines(input),
    ...diffOnlyLines(input),
  ].filter((line) => line !== '')
  const read = readWords(input.read)
  const summary = read === '' ? 'About this review' : `About this review · ${read}`
  // An empty fold is worth opening for nothing, but its summary still says how much was read.
  return [{ kind: 'fold', id: 'about', summary, lines, items: [] }]
}

type Check = { name: string; kinds: string; said: string }

/** The check the readings of the change count for, so a lost finding of theirs is its to say. */
const READINGS_CHECK = 'trace'
const readingsOfCheck = (input: ReviewTextInput): UnreadAnswer[] =>
  (input.unreadAnswers ?? []).filter((one) => one.reading !== 'extra')

/** The losses no check of the footer says: said in a note where there is no folded part. */
function unsaidLosses(input: ReviewTextInput): UnreadAnswer[] {
  const inFooter =
    input.footerStyle === 'names' && input.passes.some((pass) => pass.lens === READINGS_CHECK)
  return (input.unreadAnswers ?? []).filter((one) => !inFooter || one.reading === 'extra')
}

function checksOf(input: ReviewTextInput, compact: boolean): Check[] {
  return Object.keys(CHECKS).flatMap((lens) => {
    const passes = input.passes.filter((pass) => pass.lens === lens)
    if (passes.length === 0) return []
    const sum = (of: (pass: PassCount) => number): number =>
      passes.reduce((total, pass) => total + of(pass), 0)
    const [a, b, c] = [sum((p) => p.found), sum((p) => p.questions), sum((p) => p.nits)]
    const same = sum((p) => p.same ?? 0)
    const counts = compact
      ? a + b + c > 0
        ? [`${a + b + c} found`]
        : []
      : [
          a > 0 ? `${a} found` : '',
          b > 0 ? `${b} ${plural(b, 'question', 'questions')}` : '',
          c > 0 ? `${c} ${plural(c, 'nit', 'nits')}` : '',
        ].filter((part) => part !== '')
    if (counts.length === 0 && same > 0) {
      counts.push(`the same ${plural(same, 'one', 'ones')}`)
    }
    const lost = lens === READINGS_CHECK ? unreadCount(readingsOfCheck(input)) : ''
    if (lost !== '') counts.push(lost)
    const kinds =
      lens !== 'scrutiny' || compact
        ? []
        : (Object.keys(KIND_WORDS) as FileKind[])
            .filter((kind) => input.riskKinds.includes(kind))
            .map((kind) => KIND_WORDS[kind])
    const risk = kinds.length === 0 ? '' : listed(kinds)
    return [{ name: CHECKS[lens] ?? lens, kinds: risk, said: counts.join(', ') }]
  })
}

/** A check's name with what there is to say of it in one pair of brackets: the kinds of risky file, then the count. */
function said(check: Check, count: string): string {
  const inside = [check.kinds, count].filter((part) => part !== '').join('; ')
  return inside === '' ? check.name : `${check.name} (${inside})`
}

const CHECKED = '**Checked for**'

/** What was checked and what each check found; checks that found nothing are said together when three or more. */
/** `aside`: findings were set aside, which only the folded part counts, so no check may be said to have found nothing. */
function checkedLine(checks: readonly Check[], aside: boolean): string | null {
  if (checks.length === 0) return null
  const nothing = aside ? 'nothing else found' : 'nothing found'
  const hits = checks.filter((check) => check.said !== '')
  const clean = checks.filter((check) => check.said === '')
  const names = listed(clean.map((check) => said(check, '')))
  if (hits.length === 0) return `${CHECKED} ${names}: ${nothing}`
  const parts =
    clean.length >= 3
      ? [...hits.map((check) => said(check, check.said)), `${names} (${nothing})`]
      : checks.map((check) => said(check, check.said || nothing))
  return `${CHECKED} ${parts.join(', ')}`
}

/** A footer line as a reader sees it: a link by its words alone. */
export const visibleText = (text: string): string =>
  text.replace(/\]\([^)]*\)/g, '').replace(/\[|\*\*/g, '')

function footer(input: ReviewTextInput): Block {
  const { ownerLogin, head, prowletAddress } = input
  const prowlet = prowletAddress === null ? 'PRowlet' : `[PRowlet](${prowletAddress})`
  const first =
    input.audience === 'own'
      ? `Read by ${prowlet} for its author · ${head}`
      : input.audience === 'private_draft'
        ? `Drafted with ${prowlet}, checked and sent by @${ownerLogin} · ${head}`
        : `Posted by ${prowlet} for @${ownerLogin} · ${head}`
  if (input.footerStyle === 'one_line' || input.result === 'approved_later') {
    return { kind: 'footer', lines: [first] }
  }
  // of a pull request nothing of which was read, no check has anything to say
  if (input.read.big?.nothingLooked) return { kind: 'footer', lines: [first] }
  // the extra reading is no check of its own, and the other readings have one only where their pass is listed: a loss
  // that no check names leaves none of them to say it found nothing
  const named = input.passes.some((pass) => pass.lens === READINGS_CHECK)
  const aside =
    anySetAside(input) ||
    (input.unreadAnswers ?? []).some((one) => one.reading === 'extra' || !named)
  let checked = checkedLine(checksOf(input, false), aside)
  if (checked !== null && visibleText(`${first}\n${checked}`).length >= MAX_VISIBLE_FOOTER) {
    checked = checkedLine(checksOf(input, true), aside)
  }
  return { kind: 'footer', lines: checked === null ? [first] : [first, checked] }
}

/** Up to three of the files left to the diff by short name, then how many more; empty when none is named. */
function leftToDiff(input: ReviewTextInput, at: Places): string {
  const files = input.read.diffOnly
  const most = Math.min(MAX_NAMED_UNREAD, input.footerFiles ?? MAX_NAMED_UNREAD)
  const names = files.slice(0, most).map((file) => shown(at.name(file.path)))
  const more = files.length - names.length
  if (names.length === 0) return ''
  return more === 0 ? listed(names) : `${names.join(', ')} and ${more} more`
}

/**
 * How much was read, for a review without its folded part: the count and which files were not, or those files alone
 * where the sentences under the title have counted. Null when there is nothing a reader would miss.
 */
function readNote(input: ReviewTextInput, said: string, at: Places): string | null {
  const { read, result } = input
  // the lead has said that nothing was read, and the comments of a later approval stand in an earlier review
  if (readAll(read) || result === 'approved_later' || read.big?.nothingLooked === true) return null
  const files = leftToDiff(input, at)
  if (COUNTS_READ.test(said)) return files === '' ? null : `Only in the diff: ${files}.`
  const count = capital(readWords(read))
  if (files === '') return `${count}.`
  return read.inFull === 0 ? `${count}; only in the diff: ${files}.` : `${count}, not ${files}.`
}

/** `said`: the sentences under the title. */
function notes(input: ReviewTextInput, said: string, at: Places): Block[] {
  const unfolded = input.footerStyle !== 'full' || input.result === 'approved_later'
  // What the folded part would have said and a reader must not miss.
  const amount = readNote(input, said, at)
  const kept = unfolded
    ? [
        ...(amount === null ? [] : [amount]),
        ...unreadSentences(unsaidLosses(input)),
        ...setAsideLines(input).map((line) => `${line}.`),
        // one note, so that the list stays a list
        ...[cameBackLines(input).join('\n')].filter((text) => text !== ''),
      ]
    : []
  const n = input.titlesOnly
  return [
    ...input.notes.map(inert),
    ...kept,
    ...(n > 0
      ? [
          `This review is long, so ${n} ${plural(n, 'finding is', 'findings are')} shown by title only.`,
        ]
      : []),
    ...(input.unlinked ? [UNLINKED_NOTE] : []),
    ...(input.redacted ? [REDACTED_NOTE] : []),
  ].map((text) => ({ kind: 'note', text }))
}

// ── The review ───────────────────────────────────────────────────────────────────────────────────

/** How many characters a finding's text adds under its line, at most: every file is named by its whole path. */
export function detailLength(finding: TextFinding, input: Places['input']): number {
  const detail = detailOf(finding, { input, name: (path) => path }, false)
  // the item's indent is at most four characters a line, and a blank line stands before and after it
  return detail === null ? 0 : indent(detail, 4).length + 3
}

export function reviewBlocks(input: ReviewTextInput): Block[] {
  const findings = [
    ...input.fixFirst,
    ...input.alsoFixFirst,
    ...input.toAnswer,
    ...input.questions,
    ...input.canWait,
    ...input.nits,
    ...input.ruledOut,
  ]
  const at: Places = {
    input,
    name: shortNames([
      ...findings.flatMap((finding) => [
        finding.path,
        ...(finding.also ?? []).map((place) => place.path),
      ]),
      ...(input.hidden?.places ?? []).map((place) => place.path),
      // without the folded part these are named on their own, so two files of one name need their folder there too
      ...(input.footerStyle === 'full' ? [] : input.read.diffOnly.map((file) => file.path)),
      ...(input.scan?.places ?? []).flatMap((place) =>
        'path' in place && place.path !== null ? [place.path] : [],
      ),
    ]),
  }
  const said = lead(input)
  return [
    { kind: 'title', text: title(input) },
    ...(said === '' ? [] : [{ kind: 'lead', text: said } as const]),
    ...sections(input, at),
    ...notes(input, said, at),
    ...foldOfFindings(
      'nits',
      input.nits,
      at,
      (n) => `${n} ${plural(n, 'nit', 'nits')}`,
      input.nitsLeftOut,
    ),
    ...foldOfFindings('ruled_out', input.ruledOut, at, (n) => `${n} looked at and ruled out`),
    ...aboutFold(input),
    footer(input),
  ]
}

const indent = (text: string, width: number): string =>
  text
    .split('\n')
    .map((line) => (line === '' ? '' : `${' '.repeat(width)}${line}`))
    .join('\n')

/** A list with dashes, or numbered from `first` so that a reader can name an item by its number. */
function itemList(items: readonly Item[], first: number | null = null): string {
  const loose = items.some((item) => item.detail !== null)
  return items
    .map((item, index) => {
      const mark = first === null ? '- ' : `${first + index}. `
      const line = `${mark}${item.line}`
      // what stands under an item is indented as far as its own text, so that it stays part of it
      return item.detail === null ? line : `${line}\n${indent(item.detail, mark.length)}`
    })
    .join(loose ? '\n\n' : '\n')
}

/** `first`: the number a fix list starts at, or null for a list with dashes. */
function written(block: Block, first: number | null): string {
  switch (block.kind) {
    case 'title':
      return `### ${block.text}`
    case 'lead':
    case 'note':
      return block.text
    case 'footer':
      return block.lines.join('\n')
    case 'section':
      return [
        `**${block.heading}**`,
        ...(block.intro === null ? [] : [block.intro]),
        itemList(block.items, first),
      ].join('\n\n')
    case 'fold':
      return [
        `<details>\n<summary>${block.summary}</summary>`,
        ...(block.lines.length === 0 ? [] : [block.lines.join('\n')]),
        ...(block.items.length === 0 ? [] : [itemList(block.items)]),
        '</details>',
      ].join('\n\n')
  }
}

const NUMBERED: readonly string[] = ['fix_first', 'also', 'to_answer']

/** The review's text, without the hidden marker that the publisher puts last. */
export function joinReview(blocks: readonly Block[]): string {
  // What has to be done before merging is numbered through its lists.
  let next = 1
  const texts = blocks.map((block) => {
    const fix = block.kind === 'section' && NUMBERED.includes(block.id)
    const first = fix ? next : null
    if (fix) next += block.items.length
    return written(block, first)
  })
  return texts.join('\n\n').replace(/<!--/g, '&lt;!--')
}

/** The one line of a review that takes an approval or a request for changes back. */
export function takenBack(what: 'approval' | 'request', why: string): string {
  const name = what === 'approval' ? 'Approval' : 'Request for changes'
  return `↩️ ${name} taken back: ${why}.`
}
