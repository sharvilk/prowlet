// What a review found and decided, as the plain data `reviewText.ts` writes it from. Pure: nothing here decides what
// a review does, only which finding is listed where and which of PRowlet's own sentences go with it.
//
//   publish input + which findings have a comment on their line ──► reviewTextInput ──► ReviewTextInput
//
// A finding is listed once: among what to fix first, among the questions to answer before merging, among the other
// questions, among the rest, or among the nits.

import {
  NOT_APPROVED_SENTENCES,
  notApprovedSentence,
  onlyChecksRunning,
  publicNotApprovedSentence,
  publicStateLines,
  saysWhyHeld,
} from './approvalGates.js'
import type { NotApprovedWhy } from './approvalGates.js'
import { SEVERITIES, isAboveNit } from './findings.js'
import { codePointLabel } from './pretrust.js'
import type { ScanStop, ScanStops } from './pretrust.js'
import { CHECKS_RUNNING_CLAUSE, withoutWait } from './prState.js'
import type { StateNote } from './prState.js'
import type {
  CleanedFinding,
  DismissedNote,
  HowRead,
  Merged,
  PublishFindings,
  Since,
} from './publisher.js'
import type { FileKind } from './fileKinds.js'
import { secondUnread } from './lensLine.js'
import type { UnreadAnswer } from './lensLine.js'
import type { FooterStyle, NitDetail } from './publishingSettings.js'
import type {
  ClosedFile,
  DiffOnlyFile,
  NotApproved,
  ReadAmount,
  ReviewResult,
  ReviewTextInput,
  ScanPlaceText,
  Standing,
  TextFinding,
} from './reviewText.js'

/** What the first line of a review is about: an approval, a short Comment, the findings, or a request. */
export type Headline =
  'approved' | 'approved_with_comments' | 'short' | 'findings' | 'requested' | 'request_stands'

/** The part of a checked publish input that a review's words are made of. */
export type TextSource = {
  job: { repo: string }
  /** The findings that get no comment because their point was answered, each with the thread's address. */
  answeredAt?: ReadonlyMap<CleanedFinding, string>
  reviewedHead: string
  again?: number
  /** `can_follow`: the problems are still there, and each was answered "it can follow after the merge". */
  tookBack?: true | 'can_follow'
  own: boolean
  ownerLogin: string
  merged: Merged | null
  headline: Headline
  notApproved: NotApprovedWhy | 'unspecified'
  /** The first approval gate that does not hold, for a review whose decision gave no reason. */
  heldBy?: NotApprovedWhy
  /** An approval is held for when running checks pass, and nothing known now ends it otherwise. */
  approvalFollows?: true
  requestStill?: true
  requestOpen?: true
  findings: PublishFindings
  fixFirst: boolean
  foldNits: boolean
  nitDetail: NitDetail
  diagrams: boolean
  lensesRan: readonly string[]
  unfinishedLists?: number
  unreadAnswers?: readonly UnreadAnswer[]
  changedFiles: number
  notOpened: readonly string[]
  deleted: readonly string[]
  binary: readonly string[]
  openedOnly?: readonly string[]
  howRead?: HowRead
  riskKinds?: readonly FileKind[]
  footerStyle?: FooterStyle
  footerFiles?: number | null
  stateNotes: readonly StateNote[]
  since?: Since
  team?: { slug: string | null }
  hidden: { places: readonly { path: string; line: number; cp: number }[]; more: number } | null
  scanHold: { places: ScanStops | null } | null
  run: { passes: number; minutes: number } | null
  prowletAddress: string | null
}

/** What the size limit leaves of the review. */
export type Fit = {
  /** The findings shown with their text; every other one is listed by its title. */
  full: ReadonlySet<CleanedFinding>
  titlesOnly: number
  unlinked?: true
  /** The most file names listed, and the most nits. */
  files: number
  nits: number
  redacted: boolean
}

/** The entries to fix before merging: none on an approval or with the setting off. */
export function fixFirstIds(
  input: Pick<TextSource, 'fixFirst' | 'headline' | 'findings'>,
): ReadonlySet<string> {
  return new Set(
    input.fixFirst && input.headline !== 'approved_with_comments'
      ? (input.findings.fixFirst ?? [])
      : [],
  )
}

/** The ids a request for changes rests on, in a review that asks for changes or says its request still stands. */
export function requestingIds(
  input: Pick<TextSource, 'headline' | 'findings'>,
): ReadonlySet<string> {
  return new Set(
    input.headline === 'requested' || input.headline === 'request_stands'
      ? (input.findings.requesting ?? [])
      : [],
  )
}

const STRICT_WHY = 'PRowlet approves nothing above a nit here.'

/**
 * Why an entry has to be fixed first: the sentence its answer gave, else what holds it whatever was answered. A major
 * or a blocker needs none. A minor answered "it can follow" with nothing else to hold it is listed only where nothing
 * above a nit is approved.
 */
function whyFirst(input: TextSource, finding: CleanedFinding): string {
  const { mustFix } = finding
  if (mustFix?.must === true && mustFix.why !== '') return `Why now: ${mustFix.why}`
  if (finding.severity !== 'minor') return ''
  const members = [finding, ...(input.findings.folded?.[finding.id] ?? [])]
  if (members.some((one) => one.source.lens === 'security')) return 'From the security check.'
  // nothing approves a merged pull request, and nobody their own
  const strict = input.merged === null && !input.own ? STRICT_WHY : ''
  if (input.findings.noneCanFollow === true) return mustFix?.must === true ? '' : strict
  if (mustFix === undefined) return 'PRowlet did not settle whether it can follow.'
  return mustFix.must ? '' : strict
}

const lastLine = (finding: CleanedFinding): number | null =>
  finding.line === null ? null : (finding.endLine ?? finding.line)

/** Whether `other` lies wholly inside the lines `kept` points at. */
function insideKept(kept: CleanedFinding, other: CleanedFinding): boolean {
  const keptLast = lastLine(kept)
  const otherLast = lastLine(other)
  if (kept.path !== other.path) return false
  // two findings about one file as a whole point at one place
  if (kept.outside !== undefined && other.outside !== undefined) return true
  if (kept.line === null || keptLast === null || other.line === null || otherLast === null) {
    return false
  }
  return other.line >= kept.line && otherLast <= keptLast
}

/** Where the findings folded into `kept` point outside its own lines, ordered by path then line. */
export function otherPlaces(
  kept: CleanedFinding,
  folded: PublishFindings['folded'],
): CleanedFinding[] {
  const members =
    folded !== undefined && Object.hasOwn(folded, kept.id) ? (folded[kept.id] ?? []) : []
  return members
    .filter((member) => !insideKept(kept, member))
    .sort(
      (a, b) =>
        (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) ||
        (a.line ?? 0) - (b.line ?? 0) ||
        (lastLine(a) ?? 0) - (lastLine(b) ?? 0),
    )
}

/** A word that ends in a full stop without ending the sentence: `e.g.`, `i.e.`, `etc.`, `vs.`. */
const ABBREVIATION = /(?:^|[\s(])(?:e\.g|i\.e|etc|vs)\.$/i

/** The longest a nit's first sentence runs before it is cut. */
const MAX_FIRST_SENTENCE = 200

/**
 * The body up to its first sentence end (a full stop, `!` or `?` followed by a space or the end, outside a code
 * span, and not the stop of `e.g.`, `i.e.`, `etc.` or `vs.`; a dot inside `config.ts` or `v1.2` is never followed by a space), or its first 200 characters followed by an ellipsis when that comes first. A cut never leaves a code span
 * or an escape half open.
 */
export function firstSentence(body: string): string {
  const flat = body.replace(/\s+/g, ' ').trim()
  const chars = [...flat]
  let inCode = false
  let end = chars.length
  for (let i = 0; i < chars.length; i++) {
    if (chars[i] === '`') inCode = !inCode
    else if (
      !inCode &&
      '.!?'.includes(chars[i] as string) &&
      (i + 1 === chars.length || chars[i + 1] === ' ') &&
      !ABBREVIATION.test(chars.slice(Math.max(0, i - 5), i + 1).join(''))
    ) {
      end = i + 1
      break
    }
  }
  if (end <= MAX_FIRST_SENTENCE) return chars.slice(0, end).join('')
  let kept = chars.slice(0, MAX_FIRST_SENTENCE)
  if (kept.filter((c) => c === '`').length % 2 === 1) kept = kept.slice(0, kept.lastIndexOf('`'))
  while (kept.at(-1) === '\\' && kept.filter((c) => c === '\\').length % 2 === 1) kept.pop()
  return `${kept.join('').trimEnd()}\u2026`
}

/**
 * A finding as the review lists it. With `full` its text stands under it, unless a comment on its line says it; a nit
 * shown short keeps its first sentence (`short`) and the places folded into it.
 */
export function textFinding(
  input: TextSource,
  finding: CleanedFinding,
  { full, onLine, why }: { full: boolean; onLine: boolean; why?: string },
): TextFinding {
  const compact = !isAboveNit(finding.severity) && input.nitDetail !== 'full'
  const text = compact
    ? input.nitDetail === 'short'
      ? firstSentence(finding.body) || null
      : null
    : full
      ? finding.body
      : null
  const diagram = !compact && full && input.diagrams ? (finding.diagram ?? null) : null
  const fix = !compact && full ? (finding.fix ?? null) : null
  const also = compact || full ? otherPlaces(finding, input.findings.folded) : []
  const answered = input.answeredAt?.get(finding)
  return {
    ...(answered === undefined ? {} : { answered }),
    title: finding.title,
    path: finding.path,
    line: finding.line,
    endLine: finding.endLine,
    text,
    fix,
    onLine,
    ...(why ? { why } : {}),
    ...(also.length === 0
      ? {}
      : {
          also: also.map((place) => ({
            path: place.path,
            line: place.line,
            endLine: place.endLine,
            ...(place.outside === undefined ? {} : { outside: place.outside }),
          })),
        }),
    ...(diagram === null ? {} : { diagram }),
    ...(finding.outside === undefined ? {} : { outside: finding.outside }),
  }
}

/** A path that can be named as it is: nothing in it reads as markup, a mention or a reference. */
const PLAIN_PATH = /^[A-Za-z0-9._/-]+$/

/**
 * Where one signal stands, in PRowlet's words. A line number and a plain path are all that is taken from the pull
 * request: never the text that matched, and no file name the scan flagged or that could read as markup.
 */
function scanPlace(stop: ScanStop, all: readonly ScanStop[]): ScanPlaceText {
  const line = stop.line === undefined ? '' : `, line ${stop.line}`
  switch (stop.source) {
    case 'title':
      return { words: 'the title' }
    case 'body':
      return { words: `the description${line}` }
    case 'commit':
      return {
        words: `${stop.commit === undefined ? 'a commit message' : `the message of commit ${stop.commit}`}${line}`,
      }
    case 'file-name':
      return { words: 'the name of a changed file' }
    case 'added-line': {
      const { path } = stop
      const named =
        path !== undefined &&
        PLAIN_PATH.test(path) &&
        !all.some((other) => other.source === 'file-name' && other.path === path)
      return { path: named ? path : null, line: stop.line ?? null }
    }
    default:
      return { words: 'the pull request' }
  }
}

function scanOf(hold: TextSource['scanHold']): ReviewTextInput['scan'] {
  if (hold === null) return null
  const { places } = hold
  if (places === null) return { places: null, more: 0 }
  return {
    places: places.signals.map((stop) => scanPlace(stop, places.signals)),
    more: places.total - places.signals.length,
  }
}

/** The files with nothing to open: the deleted ones and the exempt binary ones, each once. */
function nothingToOpen(input: TextSource): Map<string, ClosedFile> {
  const files = new Map<string, ClosedFile>()
  for (const path of input.binary) files.set(path, { path, why: 'binary' })
  for (const path of input.deleted) files.set(path, { path, why: 'deleted' })
  return files
}

/** Every file that could be opened and was read only in the diff, once, with what is to be said of it. */
function diffOnly(input: TextSource, closed: ReadonlyMap<string, ClosedFile>): DiffOnlyFile[] {
  const files = new Map<string, DiffOnlyFile>()
  for (const path of input.notOpened) files.set(path, { path })
  for (const path of input.openedOnly ?? []) files.set(path, { path, mark: 'opened' })
  return [...files.values()].filter((file) => !closed.has(file.path))
}

function readOf(input: TextSource): ReadAmount {
  const closed = nothingToOpen(input)
  const files = diffOnly(input, closed)
  const big = input.howRead
  const total = Math.max(input.changedFiles - closed.size, files.length)
  const unread = new Set([...files.map((file) => file.path), ...(big?.notReached ?? [])])
  for (const path of closed.keys()) unread.delete(path)
  return {
    total,
    inFull: big?.read?.full ?? Math.max(0, total - unread.size),
    ...(big?.read === undefined ? {} : { lightly: big.read.lightly, inPart: big.read.inPart }),
    diffOnly: files,
    nothingToOpen: [...closed.values()],
    ...(big === undefined
      ? {}
      : {
          big: {
            lines: big.lines,
            unread: big.unread,
            outOfMoney: big.outOfMoney,
            nothingLooked: big.nothingLooked,
          },
        }),
  }
}

/** The second reading that an approval needs is missing: it did not finish, was not read whole or was never run. */
function secondReading(input: TextSource): NotApproved | null {
  const why = input.notApproved
  if (why === 'light_read') {
    const unread = secondUnread(input.unreadAnswers ?? [])
    return unread === null
      ? { kind: 'second_reading' }
      : { kind: 'because', reason: `${unread}. Ask for the review again to run it` }
  }
  if (why !== 'not_reread') return null
  const reason = `${NOT_APPROVED_SENTENCES.not_reread}. Ask for the review again to run it`
  return { kind: 'because', reason }
}

/**
 * Whether checks still running are all that holds the approval of a posted review, so that one follows. None is held
 * for a review the owner asked for again.
 */
const waitsForChecks = (input: TextSource, posted: boolean): boolean =>
  posted &&
  input.notApproved === 'state' &&
  onlyChecksRunning(input.stateNotes) &&
  (input.again ?? 0) === 0

const checksRunning = (input: TextSource): NotApproved =>
  input.approvalFollows ? { kind: 'checks_running', follows: true } : { kind: 'checks_running' }

/** The gate's reason as a Comment says it: in the author's words when it is posted, in the owner's in a draft. */
function gateReason(
  input: TextSource,
  posted: boolean,
  why: NotApprovedWhy | 'unspecified',
): NotApproved {
  if ((why === 'unread' || why === 'big_unopened') && input.notOpened.length > 0) {
    return { kind: 'unread' }
  }
  return {
    kind: 'because',
    reason: posted
      ? publicNotApprovedSentence(why, input.stateNotes, input.howRead?.outOfMoney)
      : notApprovedSentence(why, input.stateNotes),
  }
}

/** Why a Comment is not an approval, in the words its reader may be told; null when it is not to be said. */
function notApprovedOf(input: TextSource, posted: boolean, fixing: boolean): NotApproved | null {
  const why = input.notApproved
  if (input.merged !== null || input.own) return null
  const second = secondReading(input)
  if (input.headline === 'findings') {
    if (second !== null || fixing) return second
    // with `fix_first = false` nothing is shown as a fix, but what must be fixed first still is what holds it
    if ((input.findings.fixFirst?.length ?? 0) > 0) return null
    if (waitsForChecks(input, posted)) return checksRunning(input)
    // asked for again, nothing waits: the checks are the reason and no approval is promised
    if (posted && why === 'state' && onlyChecksRunning(input.stateNotes)) {
      return { kind: 'because', reason: CHECKS_RUNNING_CLAUSE }
    }
    const held = why === 'unspecified' ? input.heldBy : why
    return posted && held !== undefined && saysWhyHeld(held)
      ? gateReason(input, posted, held)
      : null
  }
  if (input.headline !== 'short') return null
  // with a scan match the reason is said on its own; the owner's own review, or their being taken off the reviewers,
  // is between the owner and PRowlet
  if (input.scanHold !== null || why === 'own_review' || why === 'taken_off') return null
  if (second !== null) return second
  if (waitsForChecks(input, posted)) return checksRunning(input)
  return gateReason(input, posted, why)
}

/**
 * The state notes a review lists: a posted one only those that stop an approval and are about the pull request. What
 * the lead already says is left out, and where something has to be fixed first nothing speaks of an approval.
 */
function notesOf(
  input: TextSource,
  posted: boolean,
  lead: NotApproved | null,
  fixing: boolean,
): string[] {
  // every state note is about approving, which nobody can do to their own pull request
  if (input.own) return []
  const said = lead?.kind === 'because' ? lead.reason : ''
  const kept = input.stateNotes.filter((note) => {
    if (fixing) return !/approv/i.test(note.text)
    if (lead?.kind === 'checks_running') return note.because !== CHECKS_RUNNING_CLAUSE
    return note.because === undefined || !said.split('; ').includes(note.because)
  })
  // an approval follows a short Comment the state alone holds back; no other review may say that one waits
  const waits =
    posted &&
    input.headline === 'short' &&
    input.notApproved === 'state' &&
    input.approvalFollows === true &&
    (input.again ?? 0) === 0
  const notes = waits ? kept : kept.map((note) => ({ ...note, text: withoutWait(note.text) }))
  if (!posted) return notes.map((note) => note.text)
  const lines = publicStateLines(notes, said)
  return fixing ? lines.filter((line) => !/approv/i.test(line)) : lines
}

function resultOf(headline: Headline): ReviewResult {
  if (headline === 'requested') return 'changes_requested'
  if (headline === 'short' || headline === 'findings') return 'comment'
  return headline
}

/**
 * Whether nothing can be said to wait: the owner does not have PRowlet say what to fix first, or a serious finding
 * stands and none was named.
 */
function isUnranked(input: TextSource): boolean {
  const result = resultOf(input.headline)
  if (result === 'approved' || result === 'approved_with_comments') return false
  const first = fixFirstIds(input)
  const asks = requestingIds(input)
  return (
    !input.fixFirst ||
    (first.size === 0 &&
      input.findings.blocking.some(
        (f) => !asks.has(f.id) && (f.severity === 'major' || f.severity === 'blocker'),
      ))
  )
}

/** How a finding with a comment on its line stands, which its comment says in a sign and a sentence. */
export function standingOf(input: TextSource, finding: CleanedFinding): Standing {
  if (!isAboveNit(finding.severity)) return 'nit'
  if (requestingIds(input).has(finding.id) || fixFirstIds(input).has(finding.id)) {
    return input.merged === null ? 'fix' : 'follow_up'
  }
  // an approval leaves nothing unranked, but with the setting off no comment says what can wait
  return !input.fixFirst || isUnranked(input) ? 'unknown' : 'wait'
}

const bySeverity = (a: CleanedFinding, b: CleanedFinding): number =>
  SEVERITIES.indexOf(b.severity) - SEVERITIES.indexOf(a.severity)

/** The passes the footer names as checks. */
const CHECK_LENSES: readonly string[] = ['correctness', 'trace', 'intent', 'security', 'scrutiny']

/** The check a finding counts under: its pass, and for one of an extra reading pass security or bugs by its category. */
function checkOf(finding: CleanedFinding, ran: readonly string[]): string {
  const { lens } = finding.source
  if (CHECK_LENSES.includes(lens)) return lens
  const check = finding.category === 'security' ? 'security' : 'correctness'
  return ran.includes(check) ? check : lens
}

export function reviewTextInput(
  input: TextSource,
  onLine: ReadonlySet<CleanedFinding>,
  posted: boolean,
  fit: Fit,
): ReviewTextInput {
  const result = resultOf(input.headline)
  const { blocking, questions, dropped, nits } = input.findings
  const first = fixFirstIds(input)
  const asks = requestingIds(input)
  const requesting = blocking.filter((finding) => asks.has(finding.id))
  const marked = blocking
    .filter((finding) => first.has(finding.id) && !asks.has(finding.id))
    .sort(bySeverity)
  // a question that decides whether this can merge is asked, not listed as a fix
  const answer = questions.filter((finding) => first.has(finding.id)).sort(bySeverity)
  const listed = (finding: CleanedFinding, why?: string): TextFinding =>
    textFinding(input, finding, {
      full: fit.full.has(finding),
      onLine: onLine.has(finding),
      ...(why === undefined ? {} : { why }),
    })
  const urgent = (finding: CleanedFinding): TextFinding => listed(finding, whyFirst(input, finding))
  const rest = blocking.filter((finding) => !asks.has(finding.id) && !first.has(finding.id))
  const unranked = isUnranked(input)
  const fixFirst = requesting.length > 0 ? requesting : marked
  const fixing = fixFirst.length + answer.length > 0
  const lead = notApprovedOf(input, posted, fixing)
  const read = readOf(input)
  // the lead says the reason only where nothing else takes its place
  const spoken = !fixing && input.scanHold === null && input.hidden === null
  const since = input.since
  const dismissed: readonly DismissedNote[] = since?.dismissed ?? []
  const lenses = [...new Set(input.lensesRan)]
  if ((input.openedOnly ?? []).length > 0) lenses.push('reading')
  const from = (list: readonly CleanedFinding[], lens: string): number =>
    list.filter((finding) => checkOf(finding, lenses) === lens).length
  const folded = [...blocking, ...questions, ...nits].flatMap(
    (finding) => input.findings.folded?.[finding.id] ?? [],
  )
  const limit = Math.min(input.footerFiles ?? Infinity, fit.files)
  const shownNits = nits.filter((nit) => input.foldNits || !onLine.has(nit))
  return {
    result,
    audience: input.own ? 'own' : posted ? 'posted' : 'private_draft',
    ownerLogin: input.ownerLogin,
    repo: input.job.repo,
    head: input.reviewedHead,
    merged: input.merged,
    askedAgain: (input.again ?? 0) > 0,
    tookBack: input.tookBack ?? false,
    fixFirst: requesting.length > 0 ? requesting.map((f) => listed(f)) : marked.map(urgent),
    alsoFixFirst: requesting.length > 0 ? marked.map(urgent) : [],
    toAnswer: answer.map((f) =>
      listed(f, f.mustFix?.must && f.mustFix.why !== '' ? `Why now: ${f.mustFix.why}` : ''),
    ),
    questions: questions.filter((f) => !first.has(f.id)).map((f) => listed(f)),
    canWait: (unranked ? [...rest].sort(bySeverity) : rest).map((f) => listed(f)),
    unranked,
    nits: shownNits.slice(0, fit.nits).map((f) => listed(f)),
    nitsLeftOut: Math.max(0, shownNits.length - fit.nits),
    nitsOnLines: nits.length - shownNits.length,
    ruledOut: dropped.map((f) => listed(f)),
    since:
      since === undefined
        ? null
        : {
            fixed: since.fixed,
            fixedCount: since.fixed.length + since.moreFixed,
            allGone:
              since.open.length + since.moreOpen === 0 &&
              dismissed.length === 0 &&
              !since.noteAside,
            othersOpen: since.open.length + since.moreOpen > 0,
            // of those beyond the list it is not known which are still there, so then no number is given
            openCount:
              since.moreOpen > 0 ? 0 : since.open.filter((one) => one.status === 'still').length,
          },
    setAside: {
      byOwner:
        dismissed.filter((entry) => entry.raised === undefined).length +
        (since?.moreDismissed ?? 0),
      byNote: since?.noteAside ?? 0,
      cameBack: dismissed.filter((entry) => entry.raised !== undefined),
    },
    ...(input.requestStill === true ? { requestStill: true as const } : {}),
    ...(input.requestOpen === true ? { requestOpen: true as const } : {}),
    notApproved: lead,
    scan: scanOf(input.scanHold),
    hidden:
      input.hidden === null || input.hidden.places.length === 0
        ? null
        : {
            places: input.hidden.places.map((place) => ({
              character: codePointLabel(place.cp),
              path: place.path,
              line: place.line,
            })),
            more: input.hidden.more,
          },
    read,
    passes: lenses.map((lens) => ({
      lens,
      found: from(blocking, lens),
      questions: from(questions, lens),
      nits: from(nits, lens),
      ...(from(folded, lens) === 0 ? {} : { same: from(folded, lens) }),
    })),
    ...(input.unfinishedLists === undefined ? {} : { unfinishedLists: input.unfinishedLists }),
    ...(input.unreadAnswers === undefined ? {} : { unreadAnswers: input.unreadAnswers }),
    riskKinds: input.riskKinds ?? [],
    run: input.run,
    team: input.team ?? null,
    footerStyle: input.footerStyle ?? 'full',
    footerFiles: limit === Infinity ? null : limit,
    notes: notesOf(input, posted, spoken ? lead : null, fixing),
    titlesOnly: fit.titlesOnly,
    ...(fit.unlinked ? { unlinked: true as const } : {}),
    redacted: fit.redacted,
    prowletAddress: input.prowletAddress,
  }
}
