// The shape of a finding and the validator that turns the reviewer's raw answer into findings. A
// finding is what a person would be told about: it must point at a line the diff shows, carry no
// secret and no link, and say how serious it is.
//
//   raw JSON ─► shape and sizes ─► text scrubbed (hidden characters, secrets, home paths, addresses;
//               prose also escaped so nothing in it can render as a link, image, tag or code)
//            ─► anchored against the diff ─► Finding[] with a count of what was removed
//
// Anything that is not exactly this shape rejects the whole answer, so a half-understood answer is never half-used,
// except for the passes a review can go on without (`validateFindingsKeeping`), which keep the findings that are exact
// and count the rest. The one softer outcome of an entry is anchoring: a finding about a file the diff shows, at a line
// it does not show, is kept as a general finding (to be posted in the combined comment) rather than lost. A finding
// about a plain path the diff does not change is kept with no line and marked as outside the diff (outsideDiff.ts), a
// few per answer at most. Any other path the diff does not show rejects the answer: the model made it up or misread the
// diff.

import { findDiffFile, findRenamedAway, rangeInDiff } from './diffParse.js'
import type { ParsedDiff } from './diffParse.js'
import {
  breakCommands,
  decodeProse,
  detectionViews,
  hasCommandLine,
  hasLiveSyntax,
  hasToken,
  removeAddresses,
  removeSuggestionFences,
  stripHidden,
  stripHtml,
  unwrapGenerated,
  renderProse,
} from './markup.js'
import { inRepositoryWords } from './checkoutPath.js'
import { thisComputer, withoutLocalFacts } from './localFacts.js'
import { MAX_OUTSIDE_DIFF, outsidePath } from './outsideDiff.js'
import type { OutsideDiff } from './outsideDiff.js'
import type { RedactionKinds } from './redact.js'
import {
  HOME_EVIDENCE_REMOVED,
  SECRET_EVIDENCE_REMOVED,
  addKinds,
  hasHomePath,
  redactHomeShapes,
  redactHomePaths,
  redactSecrets,
} from './redact.js'

/**
 * By consequence, from least to most: nit, minor, major, blocker. The definitions every pass is given are
 * `SEVERITY_DEFINITIONS` in prompts.ts. Anything above a nit counts against approving.
 */
export const SEVERITIES = ['nit', 'minor', 'major', 'blocker'] as const
export type Severity = (typeof SEVERITIES)[number]

export const CATEGORIES = [
  'correctness',
  'security',
  'reliability',
  'performance',
  'concurrency',
  'compatibility',
  'tests',
  'maintainability',
  'other',
] as const
export type Category = (typeof CATEGORIES)[number]

/** Whether two findings' line ranges touch; a finding without a line overlaps nothing. */
export function overlap(a: Finding, b: Finding): boolean {
  if (a.line === null || b.line === null) return false
  return a.line <= (b.endLine ?? b.line) && b.line <= (a.endLine ?? a.line)
}

/** True for minor, major and blocker: the findings that stop an approval. */
export function isAboveNit(severity: Severity): boolean {
  return severity !== 'nit'
}

/** A finding without its `note` citation: the citation belongs to the pass that was shown the notes and to nothing after it. */
export function withoutNote<T extends { note?: string }>(finding: T): Omit<T, 'note'> {
  const rest: { note?: string } = { ...finding }
  delete rest.note
  return rest as Omit<T, 'note'>
}

/** Whether a finding is a security finding: its category is security, or a security lens reported it. */
export function isSecurityFinding(category: string, lens: string | undefined): boolean {
  return category === 'security' || lens === 'security'
}

/**
 * Whether a finding weighs as a security one in an approval, so that it holds in every mode: the security lens reported
 * it, at any severity, or it is a major or a blocker of the security category. A minor of that category from any other
 * pass weighs as a minor: the security lens looks for these on purpose, and the others use the word loosely.
 */
export function weighsAsSecurity(
  category: string,
  lens: string | undefined,
  severity: Severity,
): boolean {
  return (
    lens === 'security' ||
    (category === 'security' && (severity === 'major' || severity === 'blocker'))
  )
}

/**
 * Whether a finding about the pull request's own text weighs as intent in an approval, so that it holds in every mode:
 * the intent lens reported it, or it is tagged as an unmet claim of the text, and it is a major or a blocker. A minor
 * keeps the weight of a minor whichever pass reported it.
 */
export function isIntentFinding(
  lens: string | undefined,
  claim: boolean | undefined,
  severity: string,
): boolean {
  return (lens === 'intent' || claim === true) && (severity === 'major' || severity === 'blocker')
}

/**
 * Whether a finding is about the pull request doing what it says at any severity: the intent lens reported it, or any
 * pass tagged it as an unmet claim of the text. A request for changes by kind uses this meaning.
 */
export function isIntentOrClaimFinding(
  lens: string | undefined,
  claim: boolean | undefined,
): boolean {
  return lens === 'intent' || claim === true
}

/**
 * Whether an open question holds an approval whatever "must this be fixed first?" was answered although it is minor:
 * one about what the pull request says that is also of the security category. Any other minor question about the text
 * is a plain minor question, as a confirmed minor about the same claim is a plain minor.
 */
export function claimQuestionHolds(
  category: string,
  lens: string | undefined,
  claim: boolean | undefined,
): boolean {
  return category === 'security' && isIntentOrClaimFinding(lens, claim)
}

/** What was taken out of a finding's text. All zero means the model's text went through as it was. */
export type TextSignals = {
  /** Secrets replaced by a marker. Above zero, the model had something it should never have had: treat the finding with suspicion. */
  secrets: number
  /**
   * Home-folder paths replaced by a marker (or, in `evidence` and `suggestion`, the whole field
   * dropped). Not a sign of a leak by itself: a route such as `/users/42` reads as one.
   */
  homePaths: number
  /**
   * How many values each kind of marker replaced (`secret`, `github-token`, `home-path`, ...), never the values.
   * The counts add up to `secrets + homePaths`.
   */
  redactionKinds: RedactionKinds
  /** Bare addresses (URLs, `//host`, `www.`, mail addresses) removed from prose. */
  linksRemoved: number
  /** Invisible and bidirectional characters removed. */
  hiddenChars: number
  /** Diagrams left out of a finding because they broke a rule (too long, too wide, not plain ASCII, or holding a secret or home path). The finding is kept. */
  diagramsDropped: number
}

export const NO_SIGNALS: TextSignals = {
  secrets: 0,
  homePaths: 0,
  redactionKinds: {},
  linksRemoved: 0,
  hiddenChars: 0,
  diagramsDropped: 0,
}

export function addSignals(a: TextSignals, b: TextSignals): TextSignals {
  return {
    secrets: a.secrets + b.secrets,
    homePaths: a.homePaths + b.homePaths,
    redactionKinds: addKinds(a.redactionKinds, b.redactionKinds),
    linksRemoved: a.linksRemoved + b.linksRemoved,
    hiddenChars: a.hiddenChars + b.hiddenChars,
    diagramsDropped: a.diagramsDropped + b.diagramsDropped,
  }
}

/** Which pass and lens produced a finding. Set by PRowlet, never read from the model's answer. */
export type FindingSource = { pass: 'reviewer'; lens: string }

/**
 * The verifier's answer to "must this be fixed before merging?": `must`, and one cleaned sentence (empty when it gave
 * none that can be shown).
 */
export type MustFix = {
  must: boolean
  why: string
  /**
   * The commit, and the pull request's title and description, the answer was last given for. A kept answer keeps it;
   * absent on a record made before it was kept.
   */
  at?: { head: string; text?: string }
}

export type Finding = {
  /** Unique within one answer. */
  id: string
  severity: Severity
  category: Category
  /** The file as the diff names it (its new path; for a file renamed away, the old one). */
  path: string
  /** A line on the new side of the diff; the first of a range. Null: about the file as a whole. */
  line: number | null
  /** The last line of a range, or null. */
  endLine: number | null
  title: string
  body: string
  /** Quoted code, exactly as the model quoted it (secrets and hidden characters still removed). */
  evidence: string | null
  /** Replacement code, as the model wrote it. */
  suggestion: string | null
  /** One plain sentence that says what to change, when a finder gave one that could be kept. It decides nothing. */
  fix?: string
  /** A small plain-text picture of a flow, an ordering, a race or a state change; null for most findings. */
  diagram?: string | null
  /**
   * True when the finding says the change does not do, or only partly does, what the pull request's title,
   * description or commit messages claim. Only the value `true` counts; anything else is false.
   */
  claim?: boolean
  /** Set by the verifier or the follow-up check, never by a finder. Absent: nobody answered, which is never "no". */
  mustFix?: MustFix
  /**
   * A sentence of the title or description names this risk as accepted: the finding makes no request for changes, and
   * nothing else reads it. `text` is the hash of the text that held the sentence; the sentence itself is not kept.
   */
  acceptedInText?: { text: string }
  /** A second, separate check agreed that it asks for changes. Set for this review only; never carried to a later one. */
  confirmedTwice?: true
  /**
   * The second check judged it and did not agree. `refused`: it did not confirm the problem, so this finding alone keeps
   * no request standing. `accepted`: it confirmed it, but quoted a sentence of the title or description that accepts the
   * risk, which makes no request and lets none go. Absent with no `confirmedTwice`: no second check judged it.
   */
  secondAnswer?: 'refused' | 'accepted'
  /**
   * The id of the owner's note this finding says it concerns, exactly as the finder wrote it (cut at
   * `LIMITS.noteId`): a claim to be checked, never a fact. Only a note that was shown to the review and passes the
   * rules in `noteAside.ts` ever sets the finding aside.
   */
  note?: string
  /**
   * inline: the line (or range) is shown by one hunk of the diff, so a review comment can sit there.
   * general: it cannot be anchored (no line, a line outside the hunks, a deleted, renamed-away or
   * binary file) and goes in the one combined comment.
   */
  anchor: 'inline' | 'general'
  /** Set when the diff does not change the file: the finding has no line and is never an inline comment. */
  outside?: OutsideDiff
  /** It was outside the diff in this review or an earlier one, so deleting its file never clears it. */
  wasOutside?: true
  source: FindingSource
  signals: TextSignals
}

export type RejectionReason =
  | 'not-an-object'
  | 'no-findings-list'
  | 'too-many-findings'
  | 'bad-finding'
  | 'missing-field'
  | 'bad-field'
  | 'unknown-severity'
  | 'unknown-category'
  | 'duplicate-id'
  | 'text-too-long'
  | 'unstable-text'
  | 'unsafe-text'
  | 'empty-text'
  | 'bad-line'
  | 'path-not-in-diff'

/** Why an answer was rejected. `detail` names a position and a field, never what the model wrote. */
export type FindingsRejection = { reason: RejectionReason; detail: string }

export type ValidatedFindings = {
  findings: Finding[]
  /** The sum of every finding's signals. */
  signals: TextSignals
}

export type FindingsResult =
  { ok: true; value: ValidatedFindings } | { ok: false; rejection: FindingsRejection }

export const LIMITS = {
  findings: 50,
  id: 64,
  /** A cited note id is kept up to this many characters; a longer one is cut and can never match a real id. */
  noteId: 64,
  path: 512,
  title: 200,
  body: 6000,
  evidence: 4000,
  suggestion: 4000,
  /** The one sentence that says what to change. */
  fix: 300,
  /** A diagram: at most this many lines, each at most this many characters. */
  diagramLines: 12,
  diagramWidth: 100,
  /** A diagram as the model wrote it, before any cleaning: longer than this is dropped unread. */
  diagramRaw: 4000,
} as const

const MAX_LINE = 10_000_000
const ID = /^[A-Za-z0-9._-]+$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

type Scrubbed = { text: string; signals: TextSignals }

/** Whether a text is shown as prose, as a single line of prose (a title), or as code. */
export type TextKind = 'prose' | 'line' | 'code' | 'diagram'

/**
 * What the text still holds that must reject it: a secret, a path in a home folder by its shape, an address.
 * A fact of this computer never rejects an answer, so it is not asked about here.
 */
function remaining(text: string): number {
  const secrets = redactSecrets(removeSuggestionFences(text))
  const paths = redactHomeShapes(secrets.text)
  return secrets.count + paths.count + removeAddresses(paths.text).count
}

const WWW = /www\./i

/**
 * True when the written text, or the text read another way (without its emphasis markers, escapes
 * or generated spans), still holds anything the cleaner exists to remove: a secret, a home path, an
 * address, a mention, a reference, a bot command, or a character of Markdown or HTML syntax. The
 * other readings are only looked through, never written; the answer is rejected rather than
 * choosing one of them.
 */
function leaks(written: string): boolean {
  if (hasCommandLine(written) || hasLiveSyntax(written)) return true
  // Each reading is also looked at with its entities decoded and its HTML tags removed, as a tool that
  // drops tags would read it; `www.` is never left in any reading, whatever follows it.
  return detectionViews(written).some((view) =>
    [view, stripHtml(decodeProse(view))].some(
      (reading) => remaining(reading) > 0 || hasToken(reading) || WWW.test(reading),
    ),
  )
}

// Null when the written text would not pass the check above: the caller rejects the answer.
function cleanProse(input: string, singleLine: boolean): Scrubbed | null {
  const hidden = stripHidden(input)
  // The cleaner's own spans from an earlier pass are taken apart first, so the text is read the same
  // way each time: what is read is what would render, cleaned of what must not be there, escaped, and
  // only then are mentions wrapped again.
  const decoded = stripHidden(decodeProse(unwrapGenerated(hidden.text)))
  // Each step can leave what the next one needs (a removed address leaves a value with a digit in it,
  // a removed emphasis marker leaves a doubled space), so the steps repeat until the text stops changing.
  const tidy = (value: string): string =>
    singleLine ? value.replace(/\s+/g, ' ') : value.replace(/\n{3,}/g, '\n\n')
  let text = tidy(decoded.text)
  const signals = { ...NO_SIGNALS, hiddenChars: hidden.count + decoded.count }
  for (let round = 0; round < 6; round++) {
    const done = cleanOnce(text)
    signals.secrets += done.secrets
    signals.homePaths += done.homePaths
    signals.redactionKinds = addKinds(signals.redactionKinds, done.kinds)
    signals.linksRemoved += done.linksRemoved
    const next = tidy(done.text)
    const settled = next === text
    text = next
    if (settled) break
  }
  const written = breakCommands(renderProse(text).trim())
  return leaks(written) ? null : { text: written, signals }
}

type Round = {
  text: string
  secrets: number
  homePaths: number
  kinds: RedactionKinds
  linksRemoved: number
}

function cleanOnce(input: string): Round {
  const text = removeSuggestionFences(input)
  const secrets = redactSecrets(text)
  const paths = redactHomePaths(secrets.text)
  const addresses = removeAddresses(paths.text)
  return {
    text: addresses.text,
    secrets: secrets.count,
    homePaths: paths.count,
    kinds: addKinds(secrets.kinds, paths.kinds),
    linksRemoved: addresses.count,
  }
}

// Code keeps its text. A home path anywhere in it, as written or as it would read with its character
// references and escapes decoded, drops the field whole: it quotes a file from outside the checkout. A fact of
// this computer is replaced where it stands. A secret is replaced where it stands. Replacing inside the raw
// text can cut a character reference in half and leave the rest of a token without its prefix, so when the
// decoded view shows a secret and the field holds any reference or escape at all, the field is dropped whole.
function cleanCode(input: string, keepIndent = false): Scrubbed {
  const stripped = stripHidden(input)
  // a file of the checkout is the repository's own file, so it keeps its place in the repository
  const hidden = { ...stripped, text: inRepositoryWords(removeSuggestionFences(stripped.text)) }
  const signals = { ...NO_SIGNALS, hiddenChars: hidden.count }
  const decoded = stripHidden(decodeProse(hidden.text))
  if (hasHomePath(hidden.text) || hasHomePath(decoded.text)) {
    return {
      text: HOME_EVIDENCE_REMOVED,
      signals: { ...signals, homePaths: 1, redactionKinds: { 'home-path': 1 } },
    }
  }
  if (decoded.text !== hidden.text) {
    const seen = redactSecrets(decoded.text)
    if (seen.count > 0) {
      return {
        text: SECRET_EVIDENCE_REMOVED,
        signals: { ...signals, secrets: seen.count, redactionKinds: seen.kinds },
      }
    }
  }
  const secrets = redactSecrets(hidden.text)
  const plain = redactHomePaths(secrets.text)
  const text = keepIndent ? trimDiagram(plain.text) : plain.text.trim()
  return {
    text,
    signals: {
      ...signals,
      homePaths: plain.count,
      secrets: secrets.count,
      redactionKinds: addKinds(secrets.kinds, plain.kinds),
    },
  }
}

/** A diagram's lines with trailing space removed and blank lines at its start and end dropped; indentation stays. */
function trimDiagram(text: string): string {
  return text
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .replace(/^(?:[ \t]*\n)+/, '')
    .replace(/(?:\n[ \t]*)+$/, '')
}

/** Why a text was not kept: it would change if cleaned again, or it still held something that must not be posted. */
export type ScrubFailure = 'unstable' | 'unsafe'

/**
 * One text field cleaned, or the reason it cannot be kept (the caller rejects the answer: nothing
 * unstable or unsafe is ever kept).
 *
 * Prose and title lines are read as they would render, cleaned, and escaped, so that no character of
 * them can build a link, image, tag, entity or code span; the only code in them is a span the
 * cleaner generated round a mention or reference. HTML comments and tags are shown as escaped text;
 * suggestion fences and a leading slash command are broken. The written text is made from the text as read; it
 * is then checked again as written and as read without its emphasis markers, escapes and generated
 * spans, and anything found there that the written text's own cleaning did not remove rejects the
 * text. Code (`evidence`, `suggestion`) is kept as written apart from invisible characters, suggestion
 * fences and secrets, and dropped whole if it names a home path.
 */
export function scrubTextWhy(
  input: string,
  kind: TextKind,
): { ok: true; value: Scrubbed } | { ok: false; why: ScrubFailure } {
  const clean = (text: string): Scrubbed | null =>
    kind === 'code' || kind === 'diagram'
      ? cleanCode(text, kind === 'diagram')
      : cleanProse(text, kind === 'line')
  let once = clean(input)
  if (once === null) return { ok: false, why: 'unsafe' }
  let again = clean(once.text)
  // A marker can end a mention where words went on, so that a slash now touches it and the next pass parts
  // them with a space. A marker must reject nothing, so such a text is given that one more pass.
  if (again !== null && again.text !== once.text && once.signals.homePaths > 0) {
    once = { text: again.text, signals: once.signals }
    again = clean(once.text)
  }
  if (again === null) return { ok: false, why: 'unsafe' }
  return again.text === once.text ? { ok: true, value: once } : { ok: false, why: 'unstable' }
}

/** `scrubTextWhy` without the reason: null when the text cannot be kept. */
export function scrubText(input: string, kind: TextKind): Scrubbed | null {
  const done = scrubTextWhy(input, kind)
  return done.ok ? done.value : null
}

function reject(
  reason: RejectionReason,
  detail: string,
): { ok: false; rejection: FindingsRejection } {
  return { ok: false, rejection: { reason, detail } }
}

type Text = { ok: true; value: string | null } | { ok: false; rejection: FindingsRejection }

function readText(
  item: Record<string, unknown>,
  field: 'title' | 'body' | 'evidence' | 'suggestion',
  position: string,
  required: boolean,
): Text {
  const value = item[field]
  if (value === undefined || value === null) {
    return required
      ? reject('missing-field', `${position}: "${field}" is missing`)
      : { ok: true, value: null }
  }
  if (typeof value !== 'string') return reject('bad-field', `${position}: "${field}" is not text`)
  if (value.length > LIMITS[field]) {
    return reject('text-too-long', `${position}: "${field}" is over ${LIMITS[field]} characters`)
  }
  return { ok: true, value }
}

/** Printable ASCII only: a diagram is a picture made of plain characters. */
const DIAGRAM_LINE = /^[\x20-\x7e]*$/

/** Whether a diagram is within the line and width caps, plain ASCII, and holds no HTML comment opening or closing. */
export function diagramFits(text: string): boolean {
  if (text.includes('<!--') || text.includes('-->')) return false
  const lines = text.split('\n')
  return (
    lines.length <= LIMITS.diagramLines &&
    lines.every((line) => line.length <= LIMITS.diagramWidth && DIAGRAM_LINE.test(line))
  )
}

/**
 * The diagram of a finding as it may be kept: cleaned like code, within the line and width caps, plain ASCII. A
 * diagram that breaks a rule (a comment marker among them, which could pass for PRowlet's own) is left out and the finding stays; `dropped` counts it. A secret or a home path in one
 * counts too, so the answer is not trusted any more than if it had been in another field.
 */
function readDiagram(value: unknown): { text: string | null; signals: TextSignals } {
  const none = { text: null, signals: NO_SIGNALS }
  if (value === undefined || value === null) return none
  const dropped = (signals: TextSignals = NO_SIGNALS) => ({
    text: null,
    signals: { ...signals, diagramsDropped: 1 },
  })
  if (typeof value !== 'string' || value.length > LIMITS.diagramRaw) return dropped()
  const flat = value.replace(/\r\n?/g, '\n').replace(/\t/g, '  ')
  const done = scrubTextWhy(flat, 'diagram')
  if (!done.ok) return dropped()
  const { text, signals } = done.value
  if (signals.secrets > 0 || text === HOME_EVIDENCE_REMOVED) return dropped(signals)
  if (text === '') return { text: null, signals }
  return diagramFits(text) ? { text, signals } : dropped(signals)
}

/**
 * The fix of a finding as it may be kept: one line of prose, scrubbed as the body is. Unlike the body it never costs
 * the finding or the answer: a value that is not text, is over `LIMITS.fix` as written or once cleaned, is empty once
 * cleaned or cannot be made safe is left out. What the scrubbing removed still counts in the finding's signals.
 */
function readFix(value: unknown): { text: string | null; signals: TextSignals } {
  const none = { text: null, signals: NO_SIGNALS }
  if (typeof value !== 'string' || value.length > LIMITS.fix) return none
  const done = scrubTextWhy(value, 'line')
  if (!done.ok) return none
  const { text, signals } = done.value
  return { text: text === '' || text.length > LIMITS.fix ? null : text, signals }
}

function readLine(
  item: Record<string, unknown>,
  field: 'line' | 'endLine',
  position: string,
): { ok: true; value: number | null } | { ok: false; rejection: FindingsRejection } {
  const value = item[field]
  if (value === undefined || value === null) return { ok: true, value: null }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_LINE) {
    return reject('bad-line', `${position}: "${field}" is not a line number`)
  }
  return { ok: true, value }
}

/** How much longer a text gets by taking this computer's facts out, which must not put it over its limit. */
const grownBy = (value: string | null): number =>
  value === null
    ? 0
    : Math.max(0, withoutLocalFacts(value, thisComputer()).text.length - value.length)

/**
 * The path of a file outside the diff is only the model's word for it, so unless the commit holds it, this
 * computer's facts in it are replaced where they stand.
 */
function outsideName(
  path: string,
  inCommit: ReadonlySet<string> | undefined,
): { path: string; signals: TextSignals } {
  if (inCommit?.has(path) === true) return { path, signals: NO_SIGNALS }
  const done = redactHomePaths(path)
  return {
    path: done.text,
    signals: { ...NO_SIGNALS, homePaths: done.count, redactionKinds: done.kinds },
  }
}

/** Where a finding sits, and the path as the diff writes it; null when the diff does not show the file. */
function anchorOf(
  diff: ParsedDiff,
  path: string,
  line: number | null,
  endLine: number | null,
): { anchor: 'inline' | 'general'; path: string } | null {
  const file = findDiffFile(diff, path)
  if (file === undefined) {
    const old = findRenamedAway(diff, path)
    return old === undefined ? null : { anchor: 'general', path: old.oldPath ?? path }
  }
  if (line === null || file.binary || file.hunks.length === 0) {
    return { anchor: 'general', path: file.path }
  }
  return {
    anchor: rangeInDiff(file, line, endLine ?? line) ? 'inline' : 'general',
    path: file.path,
  }
}

/** What the findings accepted so far of the same answer leave for the next one to keep to. */
type Accepted = { ids: ReadonlySet<string>; outside: number }

type OneFinding = { ok: true; finding: Finding } | { ok: false; rejection: FindingsRejection }

/** One entry of the list, or what is wrong with it. */
function readFinding(
  item: unknown,
  position: string,
  diff: ParsedDiff,
  source: FindingSource,
  inCommit: ReadonlySet<string> | undefined,
  kept: Accepted,
): OneFinding {
  if (!isRecord(item)) return reject('bad-finding', `${position} is not an object`)

  const id = item.id
  if (typeof id !== 'string' || id === '')
    return reject('missing-field', `${position}: "id" is missing`)
  if (id.length > LIMITS.id || !ID.test(id))
    return reject('bad-field', `${position}: "id" is not a plain id`)
  if (kept.ids.has(id)) return reject('duplicate-id', `${position}: its id is used twice`)

  const severity = item.severity
  if (severity === undefined) return reject('missing-field', `${position}: "severity" is missing`)
  if (typeof severity !== 'string' || !(SEVERITIES as readonly string[]).includes(severity)) {
    return reject(
      'unknown-severity',
      `${position}: "severity" is not one of ${SEVERITIES.join(', ')}`,
    )
  }
  const category = item.category
  if (category === undefined) return reject('missing-field', `${position}: "category" is missing`)
  if (typeof category !== 'string' || !(CATEGORIES as readonly string[]).includes(category)) {
    return reject(
      'unknown-category',
      `${position}: "category" is not one of ${CATEGORIES.join(', ')}`,
    )
  }

  const path = item.path
  if (path === undefined) return reject('missing-field', `${position}: "path" is missing`)
  if (typeof path !== 'string' || path === '' || path.length > LIMITS.path) {
    return reject('bad-field', `${position}: "path" is not a file path`)
  }

  const line = readLine(item, 'line', position)
  if (!line.ok) return line
  const endLine = readLine(item, 'endLine', position)
  if (!endLine.ok) return endLine
  if (endLine.value !== null && (line.value === null || endLine.value < line.value)) {
    return reject('bad-line', `${position}: "endLine" is without a "line" or before it`)
  }

  const title = readText(item, 'title', position, true)
  if (!title.ok) return title
  const body = readText(item, 'body', position, true)
  if (!body.ok) return body
  const evidence = readText(item, 'evidence', position, false)
  if (!evidence.ok) return evidence
  const suggestion = readText(item, 'suggestion', position, false)
  if (!suggestion.ok) return suggestion

  const diagram = readDiagram(item.diagram)
  const fix = readFix(item.fix)
  const claim = item.claim === true
  // A note id is only a claim about which note covers the finding; any other value is ignored, never a rejection.
  const cited = typeof item.note === 'string' ? item.note.trim().slice(0, LIMITS.noteId) : ''

  const shown = anchorOf(diff, path, line.value, endLine.value)
  const elsewhere = shown === null ? outsidePath(diff, path, inCommit) : null
  if (shown === null && elsewhere === null) {
    return reject('path-not-in-diff', `${position}: its "path" is not a file in the diff`)
  }
  if (shown === null && kept.outside >= MAX_OUTSIDE_DIFF) {
    return reject(
      'path-not-in-diff',
      `${position}: more than ${MAX_OUTSIDE_DIFF} findings name a file that is not in the diff`,
    )
  }
  const named = elsewhere === null ? null : outsideName(elsewhere, inCommit)
  const where = shown ?? { anchor: 'general' as const, path: named?.path ?? '' }

  const scrub = (
    field: string,
    value: string | null,
    kind: TextKind,
  ): { ok: true; value: Scrubbed | null } | { ok: false; rejection: FindingsRejection } => {
    if (value === null) return { ok: true, value: null }
    const done = scrubTextWhy(value, kind)
    if (done.ok) return { ok: true, value: done.value }
    return done.why === 'unsafe'
      ? reject(
          'unsafe-text',
          `${position}: "${field}" still holds a secret, path, address, mention or command once cleaned`,
        )
      : reject('unstable-text', `${position}: "${field}" would change if cleaned again`)
  }
  const titleDone = scrub('title', title.value, 'line')
  if (!titleDone.ok) return titleDone
  const bodyDone = scrub('body', body.value, 'prose')
  if (!bodyDone.ok) return bodyDone
  const evidenceDone = scrub('evidence', evidence.value, 'code')
  if (!evidenceDone.ok) return evidenceDone
  const suggestionDone = scrub('suggestion', suggestion.value, 'code')
  if (!suggestionDone.ok) return suggestionDone
  const cleanTitle = titleDone.value
  const cleanBody = bodyDone.value
  const cleanEvidence = evidenceDone.value
  const cleanSuggestion = suggestionDone.value
  if (cleanTitle === null || cleanBody === null) {
    return reject('empty-text', `${position}: its title or body is empty once cleaned`)
  }
  if (cleanTitle.text === '' || cleanBody.text === '') {
    return reject('empty-text', `${position}: its title or body is empty once cleaned`)
  }
  // Cleaning can make text longer (a marker for a short secret, a code span round a mention, an
  // escape). The limits hold for what is kept, and the answer is rejected rather than cut: a cut
  // could split an escape or the end of a code span.
  for (const [field, part, raw] of [
    ['title', cleanTitle, title.value],
    ['body', cleanBody, body.value],
    ['evidence', cleanEvidence, evidence.value],
    ['suggestion', cleanSuggestion, suggestion.value],
  ] as const) {
    if (part !== null && part.text.length > LIMITS[field] + grownBy(raw)) {
      return reject(
        'text-too-long',
        `${position}: "${field}" is over ${LIMITS[field]} characters once cleaned`,
      )
    }
  }
  const signals = [cleanTitle, cleanBody, cleanEvidence, cleanSuggestion].reduce<TextSignals>(
    (sum, part) => (part === null ? sum : addSignals(sum, part.signals)),
    addSignals(addSignals(diagram.signals, fix.signals), named?.signals ?? NO_SIGNALS),
  )
  return {
    ok: true,
    finding: {
      id,
      severity: severity as Severity,
      category: category as Category,
      path: where.path,
      line: shown === null ? null : line.value,
      endLine: shown === null ? null : endLine.value,
      ...(shown === null ? { outside: { exists: false }, wasOutside: true as const } : {}),
      title: cleanTitle.text,
      body: cleanBody.text,
      evidence: cleanEvidence === null || cleanEvidence.text === '' ? null : cleanEvidence.text,
      suggestion:
        cleanSuggestion === null || cleanSuggestion.text === '' ? null : cleanSuggestion.text,
      ...(fix.text === null ? {} : { fix: fix.text }),
      diagram: diagram.text,
      claim,
      ...(cited === '' ? {} : { note: cited }),
      anchor: where.anchor,
      source,
      signals,
    },
  }
}

export type LeftOut = {
  /** How many findings of the answer could not be read. */
  count: number
  /** What was wrong with the first of them. */
  reason: RejectionReason
}

/** The list of an answer read entry by entry. `keepGoing` leaves an entry that cannot be read out, and counts it. */
function readList(
  raw: unknown,
  diff: ParsedDiff,
  source: FindingSource,
  inCommit: ReadonlySet<string> | undefined,
  keepGoing: boolean,
):
  | { ok: true; value: ValidatedFindings; leftOut?: LeftOut }
  | { ok: false; rejection: FindingsRejection } {
  if (!isRecord(raw)) return reject('not-an-object', 'the answer is not a JSON object')
  const list = raw.findings
  if (!Array.isArray(list)) return reject('no-findings-list', 'the answer has no "findings" list')
  if (list.length > LIMITS.findings) {
    return reject('too-many-findings', `more than ${LIMITS.findings} findings`)
  }
  const ids = new Set<string>()
  const findings: Finding[] = []
  let total = NO_SIGNALS
  let outside = 0
  let leftOut: LeftOut | undefined
  for (const [index, item] of list.entries()) {
    const position = `finding ${index + 1}`
    const read = readFinding(item, position, diff, source, inCommit, { ids, outside })
    if (!read.ok) {
      if (!keepGoing) return read
      leftOut ??= { count: 0, reason: read.rejection.reason }
      leftOut.count++
      continue
    }
    ids.add(read.finding.id)
    if (read.finding.outside !== undefined) outside++
    total = addSignals(total, read.finding.signals)
    findings.push(read.finding)
  }
  const value = { findings, signals: total }
  return leftOut === undefined ? { ok: true, value } : { ok: true, value, leftOut }
}

/**
 * Turns the parsed JSON of a reviewer answer, `{ "findings": [...] }`, into findings. The answer is
 * rejected as a whole on the first thing that is wrong.
 */
export function validateFindings(
  raw: unknown,
  diff: ParsedDiff,
  source: FindingSource,
  /** The reviewed commit's paths, in comparable form, when the caller has them. */
  inCommit?: ReadonlySet<string>,
): FindingsResult {
  return readList(raw, diff, source, inCommit, false)
}

/**
 * As `validateFindings`, for a pass the review can go on without: an entry that cannot be read is left out and counted
 * in `leftOut`, and only what is wrong with the answer as a whole rejects it. A caller must never let an approval rest
 * on a pass that left a finding out.
 */
export function validateFindingsKeeping(
  raw: unknown,
  diff: ParsedDiff,
  source: FindingSource,
  inCommit?: ReadonlySet<string>,
): ReturnType<typeof readList> {
  return readList(raw, diff, source, inCommit, true)
}

/** The findings that could not be anchored inline: the ones for the one combined comment. */
export function generalFindings(findings: readonly Finding[]): Finding[] {
  return findings.filter((finding) => finding.anchor === 'general')
}
