// The pull request screen: why it needs you, the review PRowlet kept (its findings as cards, with the one button that
// posts a draft), the pass-by-pass panel, and PRowlet's own records of the pull request. Pure functions from the
// `/api/pull/...` document to nodes, like the other screens; every text from outside is only ever a text node.
import { askPanel, askSide } from './ask.js'
import { compactDuration } from './home.js'
import { icon } from './icons.js'
import { card, chip, columns, fold, pageHead, strip, valueBar } from './parts.js'
import {
  noFindingBlock,
  readingBlock,
  readingSide,
  situationOf,
  stateOf,
  statusLine,
  statusOf,
} from './pullStatus.js'
import {
  TABS,
  TAB_WORDS,
  actionButton,
  agoWords,
  compact,
  dollars,
  absoluteTime,
  clockTime,
  repoName,
  findingButton,
  githubLink,
  githubUrl,
  h,
  kindTag,
  kindWords,
  number,
  panel,
  parseTab,
  plural,
  pullActions,
  rememberButton,
  reviewWords,
  commandButton,
  runningWords,
  shownKind,
  timeNode,
  outsideSentence,
  outsideWords,
} from './render.js'

const short = (sha) => (typeof sha === 'string' ? sha.slice(0, 7) : '')

const OUTCOME_WORDS = {
  approved: 'Approved on GitHub',
  needs_you: 'Left for you to review',
  draft: 'Left a private draft',
  posted: 'Posted a comment review',
}
/** An outcome in words: a posted one is a request for changes when that commit's notice says so. */
const outcomeWords = (o, doc) =>
  // nobody is left to review the owner's own pull request
  o.kind === 'needs_you' && doc.own !== undefined
    ? 'Reviewed, not posted'
    : o.kind === 'posted' &&
        doc.notifications.some(
          (n) => n.commit === o.headSha && shownKind(n.kind, n.why) === 'requested',
        )
      ? 'Changes asked on GitHub'
      : (OUTCOME_WORDS[o.kind] ?? 'Did something')
/** A notice in words: a held item's own headline where it has one. */
const noticeWords = (n) => n.headline ?? kindWords(n.kind, n.why)
/** The job's state in words; a finished job that stopped before reading the commit says so instead of "Finished". */
const jobWord = (j, doc) =>
  j.state === 'done' && doc.story?.notRun === true && j.headSha === doc.story.head
    ? 'No review ran'
    : j.state === 'reviewing'
      ? runningWords(JOB_WORDS.reviewing)
      : (JOB_WORDS[j.state] ?? 'Unknown')
const JOB_WORDS = {
  queued: 'Waiting in the queue',
  backlog: 'In the backlog',
  reviewing: 'Reviewing now',
  done: 'Finished',
  failed: 'Failed',
  superseded: 'Replaced by a newer commit',
  dropped: 'Dropped',
}

/** The passes of a review in words (a lens is named like its pass). */
export const PASS_WORDS = {
  trace: 'Trace',
  correctness: 'Correctness',
  intent: 'Intent',
  security: 'Security',
  scrutiny: 'Scrutiny',
  'top-up': 'Top-up',
  diagnosis: 'Diagnosis',
  lighter: 'Tests and documents',
  skimmed: 'Skimmed files',
  across: 'Across the groups',
  followup: 'Follow-up',
  cross: 'Cross-exam',
  verifier: 'Verifier',
  tiebreak: 'Tie-break',
  'second-check': 'Second check',
  reading: 'Reading',
  'deep-trace': 'Deep trace',
}
const passWord = (name) => PASS_WORDS[name] ?? 'Another pass'

const SEVERITY_WORDS = {
  blocker: 'Blocker',
  major: 'Major',
  minor: 'Minor',
  nit: 'Nit',
  question: 'Question',
}

/** The severity a finding was written up with (a question, or the set's highest); the finding's own when the write-up is not given. */
const findingSeverity = (finding) => finding.postedSeverity ?? finding.severity

/** A refuted finding: the write-up says so, or, without one, the verifier's keep flag. */
const isRefuted = (finding) =>
  finding.posted === undefined ? finding.kept === false : finding.posted === 'refuted'

/** A finding the write-up folded into another is shown once, under that one. */
const isFolded = (finding) => finding.posted === 'folded'

/** A finding the owner dismissed: the review did not list it, so it is drawn only as its own dismissed card. */
const isDismissed = (finding) => finding.posted === 'dismissed'

/** A finding one of the owner's notes set aside: the review did not list it, so it is drawn only in its own list. */
const isSetAside = (finding) => finding.posted === 'set-aside'

const OUTSIDE_CLEARS =
  'It clears when the file is changed and a review sees it fixed, or when the maintainer dismisses it.'

/** "Also found at a.ts:12 and b.ts:40": where the findings folded into this one point. */
function alsoAtWords(finding) {
  const places = Array.isArray(finding.alsoAt) ? finding.alsoAt : []
  if (places.length === 0) return null
  const where = places.map((p) => {
    if (Number.isInteger(p.line)) return `${p.file}:${p.line}`
    return p.outside === undefined ? p.file : `${p.file} (${outsideWords(p.outside)})`
  })
  const last = where.length > 1 ? where.pop() : null
  return `Also found at ${last === null ? where[0] : `${where.join(', ')} and ${last}`}`
}

/** What the verifier said of a finding, in words. */
export function verdictWords(finding) {
  if (finding.posted === 'question' || finding.verdict === 'unsure') return 'checked, not sure'
  if (finding.kept === false) return 'checked and ruled out'
  if (finding.verdict === 'confirmed') return 'checked and confirmed'
  if (finding.verdict === 'unsure') return 'checked, not sure'
  return 'not double-checked'
}

/** "file:line"; null for a finding about a file the diff does not change, which has a sentence of its own. */
const lineText = (finding) => {
  if (!Number.isInteger(finding.line)) return finding.outside === undefined ? finding.file : null
  return Number.isInteger(finding.endLine) && finding.endLine > finding.line
    ? `${finding.file}:${finding.line}-${finding.endLine}`
    : `${finding.file}:${finding.line}`
}

/** Where a finding is when the path stands as a heading above its card: the line alone; nothing for a whole-file finding. */
const lineOnly = (finding) => {
  if (!Number.isInteger(finding.line)) return null
  return Number.isInteger(finding.endLine) && finding.endLine > finding.line
    ? `lines ${finding.line}-${finding.endLine}`
    : `line ${finding.line}`
}

/** The first sentence of an explanation (or its first line), for the card; the whole text stays behind "Show explanation". */
export function firstSentence(text) {
  const line = String(text).split('\n')[0]
  const match = /^(.+?[.!?])(\s|$)/.exec(line)
  return match === null ? line : match[1]
}

/** What the reviewer said would fix the finding, when the record kept it. */
const fixNote = (finding) =>
  typeof finding.fix === 'string' && finding.fix !== ''
    ? h('p', { class: 'finding-note finding-fix' }, `What would fix it: ${finding.fix}`)
    : null

/**
 * One finding as a card: the severity square and word, where it is, who found it and what the verifier said, then its
 * title and the first sentence of its explanation, the rest behind "Show explanation" (kept in the page, so the
 * browser's find reaches it). `hold` is given for a finding that holds the approval: its card carries Dismiss (or Undo
 * when it is dismissed) and what happened to a dismissal. `pathAbove` is true when the path stands as a heading above the
 * card, so the card gives only the line.
 */
export function findingCard(finding, hold = null, repo = null, pathAbove = false) {
  const shown = findingSeverity(finding)
  const severity = Object.hasOwn(SEVERITY_WORDS, shown) ? shown : 'nit'
  const refuted = isRefuted(finding)
  const preview = firstSentence(finding.body)
  const dismissed = hold !== null && hold.f.dismissed !== null
  const attrs =
    hold === null
      ? {}
      : {
          'data-finding-card': hold.f.id,
          'data-repo': hold.doc.repo,
          'data-number': String(hold.doc.number),
          'data-finding': hold.f.id,
          'data-head': hold.head,
          'data-ref': hold.f.ref,
          'data-dismissed': dismissed ? 'yes' : 'no',
        }
  return h(
    'article',
    {
      class: `finding sev-${severity}${refuted ? ' refuted' : ''}${
        hold === null ? '' : ' hold'
      }${dismissed || isDismissed(finding) || isSetAside(finding) ? ' dismissed' : ''}`,
      ...attrs,
    },
    h('h3', { class: 'finding-title' }, finding.title),
    preview === '' ? null : h('p', { class: 'finding-body' }, preview),
    finding.body === '' || finding.body === preview
      ? null
      : fold(
          `explain-${finding.id ?? finding.title}`,
          'explain',
          'Show explanation',
          h('p', { class: 'finding-body full' }, finding.body),
        ),
    finding.outside === undefined || Number.isInteger(finding.line)
      ? null
      : h('p', { class: 'finding-note' }, outsideSentence(finding.outside, finding.file)),
    fixNote(finding),
    h(
      'div',
      { class: 'finding-head' },
      h('b', { class: 'sev' }, SEVERITY_WORDS[severity]),
      (pathAbove ? lineOnly(finding) : lineText(finding)) === null
        ? null
        : h('code', { class: 'where' }, pathAbove ? lineOnly(finding) : lineText(finding)),
      h(
        'span',
        { class: 'found-by' },
        `${finding.foundBy.map(passWord).join(', ')} · ${verdictWords(finding)}`,
      ),
    ),
    finding.tiebreak === null
      ? null
      : h(
          'p',
          { class: 'finding-note' },
          `The tie-break settled it as ${finding.tiebreak.severity}: ${finding.tiebreak.reason}`,
        ),
    alsoAtWords(finding) === null ? null : h('p', { class: 'finding-note' }, alsoAtWords(finding)),
    finding.outside === undefined && !(finding.alsoAt ?? []).some((a) => a.outside !== undefined)
      ? null
      : h('p', { class: 'finding-note' }, OUTSIDE_CLEARS),
    hold !== null && hold.f.restsRequest === true
      ? h(
          'p',
          { class: 'finding-note' },
          "PRowlet's request for changes on this pull request rests on this finding.",
        )
      : null,
    isSetAside(finding) && typeof finding.setAsideByNote === 'string'
      ? h(
          'p',
          { class: 'finding-note' },
          'Set aside by your note ',
          repo === null
            ? finding.setAsideByNote
            : h(
                'a',
                { href: `#/memory/${repo}`, 'data-key': `note-${finding.setAsideByNote}` },
                finding.setAsideByNote,
              ),
          '.',
        )
      : null,
    finding.answered === true ? h('p', { class: 'finding-note' }, ANSWERED_WORDS) : null,
    hold === null ? null : holdNotes(hold, dismissed),
  )
}

/** Who dismissed a finding and when, then the reason on its own line. */
function dismissedNotes(at, reason, now) {
  return [
    h('p', { class: 'finding-note' }, 'Dismissed by you ', timeNode(at, now, true)),
    h('p', { class: 'finding-note' }, `Reason: ${reason}`),
  ]
}

/** What the owner did to a holding finding, a raised severity, and the buttons that dismiss it (with or without keeping the reason as a note) or undo that. */
function holdNotes({ f, doc, head, now }, dismissed) {
  const pull = { repo: doc.repo, number: doc.number }
  const seen = { id: f.id, head, ref: f.ref }
  return [
    dismissed ? dismissedNotes(f.dismissed.at, f.dismissed.reason, now) : null,
    f.raised === null ? null : h('p', { class: 'finding-note' }, RAISED_WORDS[f.raised]),
    fixFirstNote(f.fixFirst, f.kind === 'question'),
    f.canFollow === true
      ? h(
          'p',
          { class: 'finding-note' },
          doc.findings?.own === true ? OWN_FOLLOWS_WORDS : FOLLOWS_WORDS,
        )
      : null,
    f.holdsNothing === true && doc.findings?.own !== true
      ? h('p', { class: 'finding-note' }, HOLDS_NOTHING_WORDS)
      : null,
    f.countsAsMinor === true && f.holdsNothing !== true && doc.findings?.own !== true
      ? h('p', { class: 'finding-note' }, COUNTS_WORDS)
      : null,
    h(
      'div',
      { class: 'finding-actions' },
      githubUrl(doc.repo, doc.number) === null
        ? null
        : findingButton(
            dismissed ? 'undismiss-finding' : 'dismiss-finding',
            `${dismissed ? 'undismiss' : 'dismiss'}-${f.id}`,
            pull,
            seen,
          ),
      dismissed || githubUrl(doc.repo, doc.number) === null
        ? null
        : rememberButton(`remember-${f.id}`, pull, seen),
    ),
  ]
}

const ANSWERED_WORDS = 'Answered before on the pull request, so it got no new comment.'

const FOLLOWS_WORDS = 'Can follow later: it does not hold the approval.'

const OWN_FOLLOWS_WORDS = 'Can follow later.'

const HOLDS_NOTHING_WORDS =
  'It does not hold the approval here: this repository approves with any number of minor findings.'

const COUNTS_WORDS =
  'A question rated minor: it holds the approval only when it must be fixed before merging, and under strict any minor holds it.'

/** "Fix before merging", or "Answer before merging" for a question, with its sentence when there is one. */
const fixFirstNote = (fixFirst, question) =>
  fixFirst === null || typeof fixFirst !== 'object'
    ? null
    : h(
        'p',
        { class: 'finding-note' },
        typeof fixFirst.why === 'string' && fixFirst.why !== ''
          ? `${question ? 'Answer' : 'Fix'} before merging: ${fixFirst.why}`
          : `${question ? 'Answer' : 'Fix'} before merging.`,
      )

const RAISED_WORDS = {
  severity: 'A dismissal of this finding no longer reaches it: it is rated higher now.',
  security: 'A dismissal of this finding no longer reaches it: it is a security finding now.',
}

/** A finding that holds the approval but is not among the review's cards (the list was cut): its own small card. */
function holdingCard(f, doc, head, now) {
  const severity = Object.hasOwn(SEVERITY_WORDS, f.severity) ? f.severity : 'nit'
  const dismissed = f.dismissed !== null
  return h(
    'article',
    {
      class: `finding hold sev-${severity}${dismissed ? ' dismissed' : ''}`,
      'data-finding-card': f.id,
      'data-repo': doc.repo,
      'data-number': String(doc.number),
      'data-finding': f.id,
      'data-head': head,
      'data-ref': f.ref,
      'data-dismissed': dismissed ? 'yes' : 'no',
    },
    h('h3', { class: 'finding-title' }, f.title),
    f.outside === undefined
      ? null
      : h('p', { class: 'finding-note' }, outsideSentence(f.outside, f.path)),
    h(
      'div',
      { class: 'finding-head' },
      h(
        'b',
        { class: 'sev' },
        // a question holds the approval as one: it is no finding of that severity
        f.kind === 'question' ? `${SEVERITY_WORDS[severity]} question` : SEVERITY_WORDS[severity],
      ),
      f.outside === undefined ? h('code', { class: 'where' }, f.path) : null,
      h('span', { class: 'found-by' }, f.security ? `${f.id} · security` : f.id),
    ),
    holdNotes({ f, doc, head, now }, dismissed),
  )
}

/** A dismissal the newest review no longer shows: it can still be undone. */
function goneCard(g, doc, head, now) {
  return h(
    'article',
    {
      class: 'finding hold dismissed',
      'data-finding-card': g.id,
      'data-repo': doc.repo,
      'data-number': String(doc.number),
      'data-finding': g.id,
      'data-head': head,
      'data-ref': g.ref,
      'data-dismissed': 'yes',
    },
    h('h3', { class: 'finding-title' }, g.title),
    dismissedNotes(g.at, g.reason, now),
    h('p', { class: 'finding-note' }, 'The newest review did not report it again.'),
    h(
      'div',
      { class: 'finding-actions' },
      githubUrl(doc.repo, doc.number) === null
        ? null
        : findingButton(
            'undismiss-finding',
            `undismiss-${g.id}`,
            { repo: doc.repo, number: doc.number },
            {
              id: g.id,
              head,
              ref: g.ref,
            },
          ),
    ),
  )
}

/**
 * The holding findings the review's own cards do not carry (`shown` has the ids that they do), and the dismissals the
 * newest review no longer shows. Null when there are none of either.
 */
function holdingHeading(apart, own) {
  const all = (is) => apart.length > 0 && apart.every(is)
  if (all((f) => f.canFollow === true)) return 'Findings that can follow later'
  if (own) return 'Findings'
  return all((f) => f.canFollow === true || f.holdsNothing === true)
    ? 'Findings that do not hold the approval'
    : 'Findings holding the approval'
}

function holdingBlock(doc, now, shown) {
  const found = doc.findings ?? null
  if (found === null || !Array.isArray(found.holding) || !Array.isArray(found.gone)) return null
  const apart = found.holding.filter((f) => !shown.has(f.id))
  if (apart.length === 0 && found.gone.length === 0) return null
  return h(
    'section',
    { class: 'panel holding-block', 'aria-labelledby': 'holding-h' },
    h(
      'div',
      { class: 'review-title' },
      h('h2', { id: 'holding-h' }, holdingHeading(apart, found.own === true)),
      h('span', { class: 'note' }, `commit ${short(found.head)}`),
    ),
    apart.map((f) => holdingCard(f, doc, found.head, now)),
    found.gone.length === 0
      ? null
      : [
          h('p', { class: 'panel-text quiet' }, 'Dismissed, and not in the newest review:'),
          found.gone.map((g) => goneCard(g, doc, found.head, now)),
        ],
  )
}

/** A whole time: "37 s" or "4 m 7 s". */
export function totalWords(ms) {
  const total = Math.round(ms / 1000)
  return total < 60 ? `${total} s` : `${Math.floor(total / 60)} m ${total % 60} s`
}

const GATE_WORDS = {
  PASS: 'After the last check, nothing was more than a nit.',
  REVISE: 'After the last check, at least one finding was more than a nit.',
  STOP: 'The review stopped before it could judge the change.',
}
const SHORT_GATE = {
  PASS: 'nothing serious found',
  REVISE: 'something needs fixing',
  STOP: 'the review stopped early',
}
const REASON_WORDS = {
  diff_truncated: 'the diff was cut',
  file_list_mismatch: "git's file list and the diff disagreed",
  nothing_to_read: 'nothing in the change could be read',
  severity_split: 'two checks did not agree how serious one finding is',
  forbidden_tool_attempt: 'the reviewer tried a tool it may not use',
  surviving_finding: 'a finding was left after the last check',
}
const DECISION_WORDS = {
  comment: 'Posted a Comment review.',
  approval: 'Approved the pull request.',
  changes_requested: 'Requested changes on the pull request.',
  draft: 'Left you a private draft.',
  nothing: 'Wrote nothing on GitHub.',
}
/** What a review did on GitHub. A request for changes sent just before PRowlet stopped is known only once it is read back. */
const decisionWords = (detail) =>
  detail.requestUnconfirmed === true
    ? 'May have requested changes; PRowlet has not confirmed it yet.'
    : DECISION_WORDS[detail.postedKind]

const FOLLOWS = 'What was found can follow later.'
/** An approval that stands can stand over small findings: the gate's sentence would then contradict it. */
const followsLater = (detail, story) =>
  detail?.postedKind === 'approval' && detail.gate === 'REVISE' && !story?.takenBack
const gateWords = (detail, story) =>
  followsLater(detail, story) ? FOLLOWS : GATE_WORDS[detail?.gate]
const shortGate = (detail, story) =>
  followsLater(detail, story) ? 'what was found can follow later' : SHORT_GATE[detail.gate]

/** How it was read: one row per recorded pass with its result, time, cost and a bar as long as its time, then the gate. */
export function passPanel(detail, story = null) {
  // The reason every REVISE has is already in the gate sentence; the others say what else mattered.
  const gate = detail.reasons
    .filter((r) => r !== 'surviving_finding')
    .map((r) => REASON_WORDS[r])
    .filter((w) => w !== undefined)
    .join('; ')
  const longest = Math.max(0, ...detail.passes.map((p) => p.durationMs ?? 0))
  return card(
    {
      id: 'passes-h',
      title: 'How it was read',
      aside:
        detail.passes.length === 0
          ? null
          : `${plural(detail.passes.length, 'pass', 'passes')}${
              detail.totalMs === null ? '' : ` · ${totalWords(detail.totalMs)}`
            }`,
      extra: 'passes',
    },
    detail.passes.length === 0
      ? h('p', { class: 'panel-text quiet' }, 'No pass of this review was recorded.')
      : h(
          'ol',
          { class: 'pass-rows' },
          detail.passes.map((p, i) => {
            const found = /[1-9]\d* found/.test(p.result ?? '')
            return h(
              'li',
              { class: p.ran ? 'pass' : 'pass skipped' },
              h('span', { class: 'n' }, String(i + 1)),
              h('span', { class: 'pname' }, passWord(p.pass)),
              h('span', { class: found ? 'presult found' : 'presult' }, p.result ?? ''),
              h(
                'span',
                { class: 'ptime' },
                Number.isFinite(p.durationMs) ? totalWords(p.durationMs) : '–',
                p.costUsd === null ? null : h('span', { class: 'pcost' }, dollars(p.costUsd)),
              ),
              valueBar(p.durationMs ?? 0, longest, found ? 'amber' : 'grey'),
            )
          }),
        ),
    (detail.refusedTools ?? []).map((said) => h('p', { class: 'panel-text' }, said)),
    h(
      'div',
      { class: 'gate' },
      h(
        'span',
        { class: `gate-word${GATE_TONES[detail.postedKind] ?? ''}` },
        h('span', { class: 'sr' }, 'Gate: '),
        detail.requestUnconfirmed === true
          ? 'Not confirmed'
          : (POSTED_WORDS[detail.postedKind] ?? 'Left to you'),
      ),
      h(
        'span',
        { class: 'gate-text' },
        `${gateWords(detail, story) ?? ''}${gate === '' ? '' : ` Also: ${gate}.`} ${decisionWords(detail) ?? ''}`.trim(),
      ),
    ),
  )
}

/**
 * The review's figures: how long it waited and took (from its job), what it cost and wrote, and the attempt. A figure
 * that was not stored is left out, and with none there is no card. While a review runs they are its own, never those of
 * the earlier review shown below it.
 */
function figures(doc, running = false) {
  const detail = running ? null : (doc.detail ?? null)
  const job = (running ? undefined : doc.jobs.find((j) => j.id === detail?.jobId)) ?? doc.jobs[0]
  const cost = job?.costUsd ?? detail?.costUsd ?? null
  const partial = typeof job?.costUsd === 'number' ? job.costPartial : detail?.costPartial
  const tokens = detail?.outputTokens ?? null
  const attempt = detail?.attempt ?? null
  const cells = compact([
    typeof job?.waitedMs === 'number'
      ? {
          label: 'Waited',
          value: compactDuration(job.waitedMs),
          // a job still in line has not started, so its wait is still growing
          note: ['queued', 'backlog'].includes(job.state) ? 'so far' : 'request to start',
        }
      : null,
    typeof job?.tookMs === 'number'
      ? {
          label: 'Took',
          value: compactDuration(job.tookMs),
          note: job.state === 'reviewing' ? 'so far' : 'start to end',
        }
      : null,
    cost === null
      ? null
      : { label: 'Cost', value: `${dollars(cost)}${partial ? '+' : ''}`, note: 'at API prices' },
    tokens === null
      ? null
      : {
          label: 'Output',
          value: number(tokens),
          note: attempt > 1 ? `tokens, attempt ${attempt}` : 'tokens',
        },
    tokens === null && attempt !== null ? { label: 'Attempt', value: String(attempt) } : null,
  ])
  if (cells.length === 0) return null
  const node = strip(cells)
  return h(
    'section',
    { ...node.attrs, class: 'card strip figures', 'aria-label': 'This review' },
    node.children,
  )
}

/** The kinds of reading a changed file got, in the order of the bar: how many, the word and the tone. */
function fileShares(detail) {
  const big = detail.big ?? null
  return [
    ['full', 'In full', detail.filesInFull.length],
    ['diff', 'From the diff alone', detail.filesDiffOnly.length],
    ['part', 'Read in part', big?.inPartCount ?? 0],
    ['skimmed', 'Only skimmed', big?.skimmedCount ?? 0],
    ['left', 'Not reached', big?.notReachedCount ?? 0],
  ].filter(([, , n]) => n > 0)
}

/** The colour of the gate's word where it went well or asked for changes; amber otherwise. */
const GATE_TONES = { approval: ' approved', comment: ' commented', changes_requested: ' changes' }

const POSTED_WORDS = {
  approval: 'Approved',
  comment: 'Commented',
  changes_requested: 'Changes asked',
}

/** The shares as one bar; the legend under it says the same in words. */
function shareBar(shares, total) {
  let at = 0
  return h(
    'svg',
    {
      class: 'share-bar',
      viewBox: '0 0 100 6',
      preserveAspectRatio: 'none',
      'aria-hidden': 'true',
    },
    shares.map(([tone, , n]) => {
      const width = (n / total) * 100
      const x = at
      at += width
      return h('rect', {
        class: `share-${tone}`,
        x: String(x),
        width: String(Math.max(0, width - 0.8)),
        height: '6',
      })
    }),
  )
}

/** "Files read": which changed files the review read in full and which it knew from the diff alone, then each by name. */
function filesPanel(detail) {
  const big = detail.big ?? null
  const inPart = big?.inPart ?? []
  const inPartCount = big?.inPartCount ?? 0
  const shares = fileShares(detail)
  const total = shares.reduce((sum, [, , n]) => sum + n, 0)
  if (total === 0) return null
  const out = (paths, what) =>
    paths.map((f) => h('li', {}, h('code', {}, f), h('span', { class: 'quiet' }, ` ${what}`)))
  const rows = [
    ...(big === null ? [] : out(big.notReached, 'not reached')),
    ...out(inPart, 'read in part'),
    ...detail.filesInFull.map((f) => h('li', {}, h('code', {}, f))),
    ...detail.filesDiffOnly.map((f) =>
      h(
        'li',
        {},
        h('code', {}, f),
        h(
          'span',
          { class: 'quiet' },
          (detail.filesOpenedOnly ?? []).includes(f) ? ' opened, not reviewed' : ' diff only',
        ),
      ),
    ),
    ...(big === null ? [] : out(big.skimmed, 'only skimmed')),
  ]
  const cut =
    detail.filesCut ||
    (big !== null &&
      (big.notReachedCount > big.notReached.length ||
        inPartCount > inPart.length ||
        big.skimmedCount > big.skimmed.length))
  return card(
    { id: 'files-h', title: 'Files read', aside: `${total} changed`, extra: 'files-fold' },
    shareBar(shares, total),
    h(
      'ul',
      { class: 'file-legend' },
      shares.map(([tone, words, n]) =>
        h(
          'li',
          {},
          h('span', { class: `swatch share-${tone}`, 'aria-hidden': 'true' }),
          h('span', {}, words),
          h('b', {}, String(n)),
        ),
      ),
    ),
    big === null
      ? null
      : h(
          'p',
          { class: 'quiet' },
          `A large pull request, reviewed in parts: ${plural(big.groups, 'group', 'groups')} of code ran.${
            big.planned === undefined ? '' : ` It was ${big.planned}.`
          }${
            big.reused
              ? ` ${plural(big.reused, 'pass was', 'passes were')} taken from an earlier review of it.`
              : ''
          }`,
        ),
    fold(
      'files',
      'file-list',
      'List the files',
      h('ul', { class: 'files' }, rows),
      cut ? h('p', { class: 'quiet' }, 'More files are not listed.') : null,
    ),
  )
}

const DRAFT_NOTE = 'private · not posted'
const FROM_NEWEST = 'Findings from the newest review, which is not the one that left this draft.'

const COUNT_ORDER = ['blocker', 'major', 'minor', 'question', 'nit']

/** "1 blocker · 10 minors · 7 nits": the findings that stood, by severity. */
function countsLine(counts) {
  const parts = COUNT_ORDER.filter((k) => (counts?.[k] ?? 0) > 0).map((k) => {
    const n = counts[k]
    const word = SEVERITY_WORDS[k].toLowerCase()
    return `${n} ${n === 1 ? word : `${word}s`}`
  })
  return parts.join(' · ')
}

const GROUP_WORDS = {
  blocker: ['Blockers', 'blocker'],
  major: ['Majors', 'major'],
  minor: ['Minors', 'minor'],
  question: ['Questions', 'question'],
  nit: ['Nits', 'nit'],
}
const OPEN_SEVERITIES = ['blocker', 'major']

/** Findings of one severity; a small heading per file only when the severity spans more than one (the list is in file order). */
function fileGroups(findings, card) {
  const many = new Set(findings.map((f) => f.file)).size > 1
  const out = []
  let file = null
  for (const f of findings) {
    if (many && f.file !== file) {
      file = f.file
      out.push(h('p', { class: 'file-head' }, h('code', {}, f.file)))
    }
    out.push(card(f, many))
  }
  return out
}

/** One group under a heading that says what to do with it. */
const answeredGroup = (title, findings, card) =>
  findings.length === 0
    ? null
    : h(
        'section',
        { class: 'sev-group answered' },
        h(
          'h3',
          { class: 'group-head' },
          `${title} `,
          h('span', { class: 'count' }, String(findings.length)),
        ),
        // each card says its whole path: these groups cut across files
        findings.map((f) => card(f)),
      )

/**
 * The findings that stood. When the review said of one that it must be fixed before merging, those lead, then the ones
 * that can follow later, and the rest by severity; with no such answer, all by severity.
 */
function standingGroups(kept, holds, card) {
  const holdOf = (f) =>
    f.holdId === null || f.holdId === undefined ? undefined : holds.get(f.holdId)
  const first = kept.filter((f) => typeof holdOf(f)?.fixFirst === 'object' && holdOf(f).fixFirst)
  if (first.length === 0) return severityGroups(kept, card)
  const later = kept.filter((f) => !first.includes(f) && holdOf(f)?.canFollow === true)
  const rest = kept.filter((f) => !first.includes(f) && !later.includes(f))
  return compact([
    answeredGroup('Fix before merging', first, card),
    answeredGroup('Can follow later', later, card),
    ...severityGroups(rest, card),
  ])
}

/** The findings that stood, grouped by severity: blockers and majors open, the rest folded with their count. */
function severityGroups(kept, card) {
  const known = Object.keys(GROUP_WORDS)
  return known
    .map((severity) => {
      const own = kept.filter(
        (f) => (known.includes(findingSeverity(f)) ? findingSeverity(f) : 'nit') === severity,
      )
      if (own.length === 0) return null
      const [, word] = GROUP_WORDS[severity]
      if (OPEN_SEVERITIES.includes(severity))
        return h(
          'section',
          { class: `sev-group sev-${severity}` },
          h('h3', { class: 'group-head' }, plural(own.length, word, `${word}s`)),
          fileGroups(own, card),
        )
      return fold(
        severity,
        `sev-group folded sev-${severity}`,
        plural(own.length, word, `${word}s`),
        fileGroups(own, card),
      )
    })
    .filter((n) => n !== null)
}

/** The one-line summary of a review: severities, files, the gate, what was posted, passes and time. */
export function summaryLine(detail, story = null) {
  const files = detail.filesInFull.length + detail.filesDiffOnly.length
  const posted = decisionWords(detail)?.replace(/\.$/, '')
  return [
    countsLine(detail.counts) || 'No findings',
    files === 0 ? null : plural(files, 'file read', 'files read'),
    shortGate(detail, story) ?? null,
    posted ?? null,
    detail.passes.length === 0 ? null : plural(detail.passes.length, 'pass', 'passes'),
  ]
    .filter((x) => x !== null)
    .join(' · ')
}

/**
 * The review block: its outcome in one line, the findings as cards (worst first, one set: the cards that hold the
 * approval carry Dismiss themselves), and for a waiting draft the Post button.
 */
function reviewBlock(doc, detail, now, shown, asking) {
  const draft = doc.draft ?? null
  const story = doc.story?.review ?? null
  // with nothing to answer, the line at the top of the card says what was posted and why; else these lines do
  const kept = detail.findings.filter(
    (f) => !isRefuted(f) && !isFolded(f) && !isDismissed(f) && !isSetAside(f),
  )
  const refuted = detail.findings.filter((f) => isRefuted(f))
  const dismissed = detail.findings.filter((f) => isDismissed(f))
  const setAside = detail.findings.filter((f) => isSetAside(f))
  const holds = new Map((doc.findings?.holding ?? []).map((f) => [f.id, f]))
  const head = doc.findings?.head
  const card = (f, pathAbove = false) => {
    const hold = f.holdId === null || f.holdId === undefined ? undefined : holds.get(f.holdId)
    if (hold === undefined || typeof head !== 'string')
      return findingCard(f, null, doc.repo, pathAbove)
    shown.add(hold.id)
    return findingCard(f, { f: hold, doc, head, now }, doc.repo, pathAbove)
  }
  const title = draft === null ? 'The review' : 'The draft review'
  // the findings come from the newest review record, the draft from the newest outcome; they can be two jobs
  const elsewhere = draft !== null && draft.jobId !== detail.jobId
  const note =
    draft === null
      ? story === null
        ? (decisionWords(detail)?.replace(/\.$/, '') ?? '')
        : ''
      : `${DRAFT_NOTE} · commit ${short(draft.headSha)}`
  return h(
    'section',
    { class: 'panel review-block', 'aria-labelledby': 'review-h' },
    h(
      'div',
      { class: !asking && draft === null && !elsewhere ? 'review-title sr' : 'review-title' },
      h('h2', { id: 'review-h' }, title),
      note === '' ? null : h('span', { class: 'note' }, note),
    ),
    !asking || story === null
      ? null
      : h(
          'p',
          { class: 'outcome-line' },
          h('b', {}, story.line),
          doc.story?.held ? h('span', {}, ` · ${doc.story.held}`) : null,
          h('span', { class: 'quiet' }, ` · reviewed commit ${short(story.commit)}`),
        ),
    !asking || doc.request === undefined || doc.request === null
      ? null
      : h(
          'p',
          {
            class: 'outcome-line request-line',
            'data-request': doc.request.stands ? 'stands' : 'over',
          },
          h('span', { class: 'tag t-req' }, doc.request.label),
          h('span', {}, ` ${doc.request.detail}`),
        ),
    asking && story !== null && story.moved
      ? h(
          'p',
          { class: 'panel-text quiet moved-note' },
          `The pull request has a newer commit${doc.story?.head ? `, ${short(doc.story.head)}` : ''}: this review is of the earlier one.`,
        )
      : null,
    elsewhere ? h('p', { class: 'panel-text quiet' }, FROM_NEWEST) : null,
    kept.length === 0
      ? noFindingBlock(
          detail.postedKind === 'approval' && !doc.story?.takenBack,
          setAside.length > 0
            ? 'One of your notes set a finding aside, so none is left.'
            : 'What was read is at the side.',
        )
      : standingGroups(kept, holds, card),
    dismissed.length === 0
      ? null
      : h(
          'div',
          { class: 'dismissed-list' },
          h(
            'p',
            { class: 'panel-text quiet' },
            `Dismissed by you, left out of the review: ${dismissed.length}`,
          ),
          fileGroups(dismissed, card),
        ),
    setAside.length === 0
      ? null
      : h(
          'div',
          { class: 'dismissed-list' },
          h(
            'p',
            { class: 'panel-text quiet' },
            `Set aside by one of your notes, left out of the review: ${setAside.length}`,
          ),
          fileGroups(setAside, card),
        ),
    refuted.length === 0
      ? null
      : fold(
          'refuted',
          'refuted-list',
          `${plural(refuted.length, 'finding', 'findings')} that did not hold up`,
          fileGroups(refuted, card),
        ),
    detail.findingsCut
      ? h('p', { class: 'quiet' }, 'There are more findings than are shown here.')
      : null,
  )
}

/** The one button that sends a waiting draft to GitHub. */
function postButton(doc) {
  return (doc.draft ?? null) === null ||
    (doc.detail ?? null) === null ||
    githubUrl(doc.repo, doc.number) === null
    ? null
    : actionButton('post-draft', 'post-draft', { repo: doc.repo, number: doc.number })
}

function copyButton(repo, num) {
  if (githubUrl(repo, num) === null) return null
  return h(
    'button',
    {
      type: 'button',
      class: 'btn small icon-only',
      title: 'Copy link',
      'data-key': 'copy-pull',
      'data-copy': 'link',
      'data-repo': repo,
      'data-number': String(num),
    },
    icon('copy'),
    h('span', { class: 'sr' }, `Copy link (${repo} number ${num})`),
  )
}

/** The tab row: a real tablist, one tab selected and in the tab order, the others reached by the arrow keys. */
function tabRow(selected) {
  return h(
    'div',
    { class: 'ptabs', role: 'tablist', 'aria-label': 'Pull request' },
    TABS.map((name) =>
      h(
        'button',
        {
          type: 'button',
          role: 'tab',
          class: 'ptab',
          id: `tab-${name}`,
          'aria-selected': name === selected ? 'true' : 'false',
          'aria-controls': 'tabpanel',
          tabindex: name === selected ? '0' : '-1',
          'data-tab': name,
          'data-key': `tab-${name}`,
        },
        TAB_WORDS[name],
      ),
    ),
  )
}

/** "Waiting 5 minutes": how long something has waited, as a time element; null when the time is not one. */
function waitNode(iso, now) {
  if (agoWords(iso, now) === '') return null
  return h(
    'span',
    { class: 'wait' },
    'waiting ',
    h('time', { datetime: iso, title: absoluteTime(iso) }, compactDuration(now - Date.parse(iso))),
  )
}

/** The outcome or job state a notice of each kind only repeats (an approval and its "Approved" notice are one event). */
const NOTICE_REPEATS = {
  approved: 'approved',
  posted: 'posted',
  draft_ready: 'draft',
  needs_you: 'needs_you',
  failed: 'failed',
}

/** The history lines that say again what a job, an outcome or a notice row of the timeline already says. */
const HISTORY_ECHOES = new Set([
  'review_started',
  'review_done',
  'review_failed',
  'review_usage',
  'notification',
])
const SAME_EVENT_MS = 90_000

/**
 * The timeline as a strip at the foot of the card (arrived, review began, where it is now, each with its time), with
 * every record behind "Everything recorded", from the four records PRowlet keeps (its reviews, what it did, its notices and its history), newest
 * first, rows of one event (one commit, within a minute and a half) merged into one. The reason a review failed or needed you is given once, on the review card and in "Why it
 * needs you", so the rows only name what happened.
 */
function timelinePanel(doc, now) {
  const steps = courseSteps(doc, now)
  const items = [
    ...doc.jobs.map((j) => ({
      at: Date.parse(j.at),
      commit: j.headSha,
      iso: j.at,
      parts: [
        `${jobWord(j, doc)} · commit ${short(j.headSha)}`,
        j.dry ? 'dry run, nothing posted' : null,
        j.state === 'failed' && j.attempts > 0
          ? `tried ${plural(j.attempts, 'time', 'times')}`
          : null,
        j.state === 'dropped' && j.failure ? j.failure : null,
      ],
      says: j.state === 'failed' ? ['failed'] : [],
    })),
    ...doc.outcomes.map((o) => ({
      at: Date.parse(o.at),
      commit: o.headSha,
      iso: o.at,
      parts: [outcomeWords(o, doc)],
      says: [o.kind],
    })),
    ...doc.notifications.map((n) => ({
      at: Date.parse(n.at),
      commit: n.commit ?? null,
      iso: n.at,
      parts: [n.dry ? `${noticeWords(n)} (dry run)` : noticeWords(n)],
      repeats: NOTICE_REPEATS[n.kind] ?? null,
    })),
    ...doc.activity.map((a) => ({
      at: Date.parse(a.at),
      commit: null,
      iso: a.at,
      parts: [a.detail],
      history: true,
      echoes: HISTORY_ECHOES.has(a.kind),
    })),
  ]
    .filter((item) => Number.isFinite(item.at))
    .sort((a, b) => b.at - a.at)
  const merged = []
  for (const item of items) {
    const into = merged.find(
      (m) =>
        !item.history &&
        !m.history &&
        m.commit === item.commit &&
        Math.abs(m.at - item.at) <= SAME_EVENT_MS,
    )
    if (into === undefined) merged.push({ ...item, parts: item.parts.filter((x) => x !== null) })
    else {
      // a notice that only repeats what a job or an outcome of the same event already says is left out
      const repeated =
        item.repeats !== null && item.repeats !== undefined && into.says?.includes(item.repeats)
      if (!repeated) into.parts.push(...item.parts.filter((x) => x !== null))
      into.says = [...(into.says ?? []), ...(item.says ?? [])]
    }
  }
  for (const m of merged) {
    if (
      m.repeats !== null &&
      m.repeats !== undefined &&
      m.says?.includes(m.repeats) &&
      m.parts.length > 1
    ) {
      m.parts = m.parts.slice(1)
    }
  }
  // a history line that only repeats a row of the same event (a review that started, finished or failed, a notice) is
  // dropped; one that says something else (the head moved, an approval was dismissed, a draft was posted) stays
  const rows = merged.filter(
    (m) =>
      !m.history ||
      !m.echoes ||
      !merged.some((o) => !o.history && Math.abs(o.at - m.at) <= SAME_EVENT_MS),
  )
  if (rows.length === 0 && !doc.truncated && steps.length === 0) return null
  const li = (m) =>
    h(
      'li',
      { class: 'tl-row' },
      timeNode(m.iso, now, true),
      h('span', { class: 'tl-text' }, m.parts.join(' · ')),
    )
  return h(
    'section',
    { class: 'course', 'aria-labelledby': 'timeline-h' },
    h('h2', { id: 'timeline-h', class: 'sr' }, 'Timeline'),
    steps.length === 0
      ? null
      : h(
          'ol',
          { class: 'course-steps' },
          steps.map(([tone, word, ...rest]) =>
            h(
              'li',
              { class: `course-step ${tone}` },
              h('span', { class: 'dot', 'aria-hidden': 'true' }),
              h('b', {}, word),
              ' ',
              rest,
            ),
          ),
        ),
    rows.length === 0
      ? null
      : fold(
          'timeline',
          'timeline-more',
          `Everything recorded, ${rows.length}`,
          h('ul', { class: 'rows timeline' }, rows.map(li)),
        ),
    doc.truncated ? h('p', { class: 'quiet' }, 'Older records are not shown.') : null,
  )
}

/** A moment of the course as its clock time, with the day in its tooltip. */
const clockNode = (ms) => {
  const iso = new Date(ms).toISOString()
  return h('time', { datetime: iso, title: absoluteTime(iso) }, clockTime(ms))
}

/** The course of the newest job: `[tone, word, time]` for each step that is known. */
function courseSteps(doc, now) {
  const job = doc.jobs[0]
  if (job === undefined) return []
  const at = (v) => (typeof v === 'string' ? Date.parse(v) : NaN)
  const arrived = at(doc.course?.arrivedAt)
  const began = at(doc.course?.startedAt)
  const situation = situationOf(doc)
  const cut = situation?.name === 'failed' || situation?.name === 'dropped'
  // a run that failed may have recorded no pass, and a dropped one never ran: the job's own time is when it ended
  const ended = at(cut ? job.at : doc.course?.endedAt)
  const steps = []
  if (Number.isFinite(arrived)) steps.push(['is-past', 'Arrived', clockNode(arrived)])
  if (situation?.name === 'queued' || situation?.name === 'backlog') {
    if (Number.isFinite(arrived))
      steps.push(['is-now', situation.words, `for ${compactDuration(now - arrived)}`])
    return steps
  }
  if (Number.isFinite(began)) steps.push(['is-past', 'Review began', clockNode(began)])
  if (situation?.name === 'reviewing') {
    if (Number.isFinite(began) && runningWords('Reviewing now') === 'Reviewing now')
      steps.push(['is-now', 'Reading', `for ${compactDuration(now - began)}`])
  } else if (situation?.name === 'withdrawn') {
    if (Number.isFinite(ended)) steps.push(['is-past', 'Approved', clockNode(ended)])
    steps.push(['to-failed', 'Taken back', 'since'])
  } else if (situation !== null && Number.isFinite(ended)) {
    steps.push([`to-${situation.kind}`, situation.words, clockNode(ended)])
  }
  return steps
}

/** What an item says when PRowlet stored no sentence for it. */
const DEFAULT_WHY = {
  draft_ready: 'PRowlet reviewed this and left a private draft for you.',
  needs_you: 'PRowlet left this one for you to review yourself.',
}

/** What a private draft with nothing in it says, in place of the usual draft sentences. */
const EMPTY_DRAFT_WHY = 'PRowlet found nothing to flag, so its private draft is empty.'
const EMPTY_DRAFT_NEXT = 'Post the empty review here, or dismiss it.'
/** The same when nothing waits, so there is no Dismiss to offer. */
const EMPTY_DRAFT_POST = 'Post the empty review here.'

/** The waiting private draft is of a review that kept no finding. */
function emptyDraft(doc) {
  const detail = doc.detail ?? null
  return (
    doc.draft !== null &&
    doc.draft !== undefined &&
    detail !== null &&
    detail.jobId === doc.draft.jobId &&
    Object.values(detail.counts ?? {}).every((n) => n === 0)
  )
}

/** A sentence made of text and code pieces (a path is code, drawn as a text node in a code element). */
const pieceNodes = (pieces) =>
  pieces.map((p) => (typeof p === 'string' ? p : h('code', { class: 'stop-code' }, p.code)))

/** The card of a review that left the pull request to its owner, for the waiting item of that review's commit; null for any other item. */
function stopOf(doc, n) {
  const stop = doc.story?.stop ?? null
  return stop !== null && n.kind === 'needs_you' && n.commit === doc.detail?.headSha ? stop : null
}

/** One labelled row of the card: a quiet label, then what is true under it. */
const stopRow = (label, ...parts) =>
  h(
    'div',
    { class: 'stop-row' },
    h('dt', { class: 'stop-label' }, label),
    h('dd', { class: 'stop-text' }, parts),
  )

/**
 * What stopped a review, in four labelled rows (Stopped by, The author, Approval, What to do); a row with nothing true
 * to say is not drawn. The words are the story's: the page adds none of its own except the labels and, for a record
 * that kept no places, the notice's own sentence. The button copies the findings for the author.
 */
function stopItem(doc, n, stop, now, many) {
  const lines = stop.stopped.length === 0 ? [[n.why ?? DEFAULT_WHY.needs_you]] : stop.stopped
  const todo = stop.todo ?? [NEXT_STEP.needs_you]
  return h(
    'div',
    { class: 'why has-stop' },
    many ? [kindTag(n.kind, n.counts, n.why, n.headline), ' '] : null,
    h(
      'dl',
      { class: 'stop-rows' },
      stopRow(
        // nothing is stopped on the owner's own: these are reasons
        doc.own === undefined ? 'Stopped by' : 'Because',
        lines.map((line) => h('span', { class: 'stop-line' }, pieceNodes(line))),
        stop.again === null ? null : h('span', { class: 'stop-line' }, stop.again),
      ),
      stop.author === null ? null : stopRow('The author', stop.author),
      stop.approval === null ? null : stopRow('Approval', stop.approval),
      stopRow('What to do', pieceNodes(todo)),
    ),
    h(
      'p',
      { class: 'why-line quiet' },
      n.commit
        ? `On commit ${short(n.commit)}${
            doc.story?.head && doc.story.head !== n.commit ? ' (an earlier commit)' : ''
          }.`
        : null,
    ),
    stop.copy && typeof doc.detail?.forAuthor === 'string'
      ? h(
          'p',
          { class: 'why-line' },
          h(
            'button',
            {
              type: 'button',
              class: 'btn small',
              'data-key': 'copy-findings',
              'data-copy': 'findings',
            },
            doc.own === undefined ? 'Copy findings for the author' : 'Copy findings',
          ),
        )
      : null,
  )
}

/** What the owner does about an item that waits, by its kind. */
const NEXT_STEP = {
  needs_you: 'Open it on GitHub and review it yourself.',
  draft_ready: 'Open the draft on GitHub to edit and send it, or Post it here.',
}

const nextStep = (n, zeroDraft, own) => {
  // a notice about the owner's own pull request says what there is to do itself
  if (own && n.kind === 'needs_you') return undefined
  return zeroDraft && n.kind === 'draft_ready' ? EMPTY_DRAFT_NEXT : NEXT_STEP[n.kind]
}

/** What a private draft nobody is waiting on says, else null. */
function draftWords(doc) {
  if (!doc.draft) return null
  const commit = short(doc.draft.headSha)
  return emptyDraft(doc)
    ? `${EMPTY_DRAFT_WHY} The draft is on commit ${commit}. ${EMPTY_DRAFT_POST}`
    : `PRowlet left a private draft on commit ${commit} that is not posted. Post it here, or open it on GitHub to edit and send it.`
}

/** The waiting items that need their own card: a failed review's notice is said by the line at the top. */
const askingItems = (waiting) => waiting.filter((n) => n.kind !== 'failed')

/**
 * The Review tab: why it needs you, the review and the timeline in the main card; the review's figures, how it was read
 * and the files beside it.
 */
function detailPanels(doc, now, empty, waiting, inbox) {
  const detail = doc.detail ?? null
  if (empty)
    return [
      h(
        'section',
        { class: 'card pr-main' },
        h('p', { class: 'panel-text quiet' }, 'PRowlet has no record of this pull request.'),
        h(
          'p',
          { class: 'panel-text quiet' },
          'It shows up here once PRowlet finds it as a request for you, or reviews it.',
        ),
      ),
    ]
  const shown = new Set()
  const zeroDraft = emptyDraft(doc)
  const reading = situationOf(doc)?.name === 'reviewing'
  const asking = askingItems(waiting)
  const review = detail === null ? null : reviewBlock(doc, detail, now, shown, asking.length > 0)
  const top =
    asking.length > 0
      ? whyPanel(doc, now, zeroDraft, asking)
      : reading && detail === null
        ? null
        : statusLine(
            statusOf(doc, {
              waiting,
              gate: gateWords(detail, doc.story) ?? null,
              short,
              draft: draftWords(doc),
            }),
          )
  const main = h(
    'div',
    { class: 'card pr-main' },
    top,
    asking.length > 0 && detail === null && !reading && doc.story?.pending
      ? h('p', { class: 'panel-text' }, doc.story.pending)
      : null,
    reading ? readingBlock(doc, now, inbox) : null,
    review,
    holdingBlock(doc, now, shown),
    timelinePanel(doc, now),
  )
  const side = reading ? [...readingSide(doc, now, inbox), figures(doc, true)] : [figures(doc)]
  // how the review shown was read, also while a newer one runs
  const read = detail === null ? [] : [passPanel(detail, doc.story), filesPanel(detail)]
  const beside = compact([...side, ...read])
  return [beside.length === 0 ? main : columns([main], beside, 'About this review')]
}

/** Why it needs you: a waiting item's reason and what to do, else where it stands. */
function whyPanel(doc, now, zeroDraft, waiting) {
  const why = panel(
    'why-h',
    'Why it needs you',
    null,
    waiting.map((n) =>
      stopOf(doc, n) !== null
        ? stopItem(doc, n, stopOf(doc, n), now, waiting.length > 1)
        : h(
            'div',
            { class: 'why' },
            waiting.length > 1 ? [kindTag(n.kind, n.counts, n.why, n.headline), ' '] : null,
            h(
              'span',
              {},
              n.why ??
                (zeroDraft && n.kind === 'draft_ready'
                  ? EMPTY_DRAFT_WHY
                  : (DEFAULT_WHY[n.kind] ?? '')),
            ),
            n.commit
              ? h(
                  'span',
                  { class: 'quiet' },
                  ` On commit ${short(n.commit)}${
                    doc.story?.head && doc.story.head !== n.commit ? ' (an earlier commit)' : ''
                  }.`,
                )
              : null,
            nextStep(n, zeroDraft, doc.own !== undefined)
              ? h(
                  'p',
                  { class: 'why-next' },
                  h('b', {}, 'What to do: '),
                  nextStep(n, zeroDraft, doc.own !== undefined),
                )
              : null,
          ),
    ),
  )
  return { ...why, attrs: { ...why.attrs, class: 'panel waits' } }
}

/** The pull request's end, when the head-move pass saw one ("Merged 2 hours ago"), else the newest job's state. */
function headerWord(doc, now) {
  const ended = doc.story?.ended ?? null
  if (ended === null) return jobWord(doc.jobs[0], doc)
  const when = agoWords(doc.story.endedAt, now)
  return `${ended === 'merged' ? 'Merged' : 'Closed'}${when === '' ? '' : ` (seen ${when})`}`
}

/** The review in progress, on a page with a waiting item and no state of its own. */
function stateTag(doc) {
  const words = reviewWords(doc.review)
  return words === null ? null : h('span', { class: 'tag t-neu review-now' }, words)
}

/**
 * The pull request screen from `/api/pull/<owner>/<name>/<number>`: its reference as the screen's title, then the pull
 * request's own title with its facts and buttons, the tab row, then the tab that is `tab`.
 */
export function pullView(doc, now, tab = 'detail', ask = undefined, inbox = null) {
  const name = `${doc.repo} #${doc.number}`
  const empty =
    doc.jobs.length === 0 &&
    doc.outcomes.length === 0 &&
    doc.notifications.length === 0 &&
    doc.activity.length === 0
  const waiting = doc.notifications.filter((n) => n.waiting)
  const asking = askingItems(waiting)
  const situation = empty ? null : situationOf(doc)
  const selected = parseTab(tab)
  // with an item to answer, the chip says what waits and a sentence below says where the review stands
  const state = asking.length > 0 ? stateOf(doc) : null
  const tags =
    asking.length > 0
      ? compact([
          state === null ? stateTag(doc) : null,
          // the chip says only what waits; what was found stands in the summary line
          kindTag(
            asking[0].kind,
            null,
            asking[0].why,
            asking[0].headline ?? CHIP_WORDS[asking[0].kind],
          ),
        ])
      : compact([situation === null ? stateTag(doc) : chip(situation.kind, situation.words)])
  const stateLine =
    state === null
      ? null
      : [
          `${state.label}. ${state.next}`,
          ...(state.stopped === true ? [' ', commandButton('status')] : []),
        ]
  const list = situation?.back ?? null
  const back =
    asking.length > 0
      ? { href: '#/needs-you', words: 'Needs you' }
      : list === null
        ? { href: '#/', words: 'Home' }
        : { href: `#/posted/${list}`, words: situation.from ?? situation.words }
  const summary =
    (doc.detail ?? null) !== null
      ? summaryLine(doc.detail, doc.story)
      : situation?.name === 'reviewing' && runningWords('Reviewing now') === 'Reviewing now'
        ? 'PRowlet is reading it now.'
        : null
  return [
    // the reference as it reads everywhere: a long owner is cut first, the number never
    pageHead(
      h(
        'span',
        { class: 'repo', title: name },
        repoName(doc.repo),
        ' ',
        h('span', { class: 'rnum' }, `#${doc.number}`),
      ),
      null,
      { back },
    ),
    h(
      'div',
      { class: 'pull-screen' },
      compact([
        headRow(doc, now, empty, asking, tags, situation),
        stateLine === null ? null : h('p', { class: 'meta state-line' }, stateLine),
        h(
          'div',
          { class: 'pr-tabrow' },
          tabRow(selected),
          summary === null ? null : h('p', { class: 'summary-line' }, summary),
        ),
        h(
          'div',
          { role: 'tabpanel', id: 'tabpanel', 'aria-labelledby': `tab-${selected}` },
          selected === 'ask'
            ? askTab(doc, now, ask)
            : detailPanels(doc, now, empty, waiting, inbox),
        ),
      ]),
    ),
  ]
}

/** What the chip over a waiting pull request says, where the list's own words say something else. */
const CHIP_WORDS = { needs_you: 'Your call', posted: 'Commented' }

/** "under review for 6 m" while it runs, else how long ago the review ended. */
function sinceNode(doc, now, situation) {
  if (situation?.name === 'reviewing') {
    const began = Date.parse(doc.course?.startedAt ?? '')
    return Number.isFinite(began) && runningWords('Reviewing now') === 'Reviewing now'
      ? h('span', {}, `under review for ${compactDuration(now - began)}`)
      : null
  }
  // the time belongs to what the chip says: the newest job's own end, or when the review it speaks of was finished
  const job = doc.jobs[0]
  const iso =
    situation?.name === 'failed' || situation?.name === 'dropped'
      ? job?.at
      : job?.state === 'queued' || job?.state === 'backlog'
        ? (doc.course?.arrivedAt ?? job.at)
        : (doc.detail?.reviewedAt ?? doc.course?.endedAt ?? job?.at)
  return agoWords(iso, now) === '' ? null : timeNode(iso, now)
}

/** The pull request's title, the facts under it and its buttons. */
function headRow(doc, now, empty, waiting, tags, situation) {
  const head = doc.story?.head ?? doc.detail?.headSha ?? doc.jobs[0]?.headSha
  const facts = compact([
    typeof doc.author === 'string' && doc.author !== '' ? h('span', {}, doc.author) : null,
    head === undefined || head === ''
      ? null
      : h('code', {}, h('span', { class: 'sr' }, 'head '), short(head)),
    // the chip says where the job stands; an end of the pull request is said beside it
    doc.jobs.length === 0 ||
    ((doc.story?.ended ?? null) === null &&
      (situation !== null || jobWord(doc.jobs[0], doc) === JOB_WORDS.done))
      ? null
      : h('span', {}, headerWord(doc, now)),
    waiting.length === 0 ? sinceNode(doc, now, situation) : waitNode(waiting[0].at, now),
  ])
  const post = postButton(doc)
  // with a newer commit and nothing to post, reviewing it is what there is to do
  const newer = post === null && doc.story?.review?.moved === true
  return h(
    'div',
    { class: 'pull-top' },
    h(
      'div',
      { class: 'pr-id' },
      h(
        'h2',
        { class: 'pr-title wrap', title: doc.title || `${doc.repo} #${doc.number}` },
        doc.title || `${doc.repo} #${doc.number}`,
      ),
      tags.length + facts.length === 0 ? null : h('p', { class: 'meta facts' }, tags, facts),
    ),
    h(
      'div',
      { class: newer || situation?.name === 'failed' ? 'acts newer' : 'acts' },
      post,
      githubLink(doc.repo, doc.number, 'gh-pull'),
      copyButton(doc.repo, doc.number),
      empty
        ? null
        : pullActions(
            doc.repo,
            doc.number,
            { review: 'review-pull', dismiss: 'dismiss-pull' },
            {
              dismiss: doc.notifications.some((n) => n.waiting),
              review: doc.story?.canReview !== false,
            },
          ),
    ),
  )
}

/** The Ask tab: the conversation, and beside it what it is about once there is a review. */
function askTab(doc, now, ask) {
  const side = askSide(doc, ask)
  const panel = askPanel(doc, now, ask)
  return side === null ? panel : columns([panel], [side], 'What it is about')
}
