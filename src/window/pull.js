// The pull request screen: why it needs you, the review PRowlet kept (its findings as cards, with the one button that
// posts a draft), the pass-by-pass panel, and PRowlet's own records of the pull request. Pure functions from the
// `/api/pull/...` document to nodes, like the other screens; every text from outside is only ever a text node.
import {
  ASK_SOON,
  TABS,
  TAB_WORDS,
  actionButton,
  agoWords,
  compact,
  dollars,
  durationWords,
  findingButton,
  githubLink,
  githubUrl,
  h,
  kindTag,
  number,
  panel,
  parseTab,
  plural,
  pullActions,
  reviewWords,
  timeNode,
} from './render.js'

const short = (sha) => (typeof sha === 'string' ? sha.slice(0, 7) : '')

const OUTCOME_WORDS = {
  approved: 'Approved on GitHub',
  needs_you: 'Left for you to review',
  draft: 'Left a private draft',
  posted: 'Posted a comment review',
}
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
  followup: 'Follow-up',
  cross: 'Cross-exam',
  verifier: 'Verifier',
  tiebreak: 'Tie-break',
}
const passWord = (name) => PASS_WORDS[name] ?? 'Another pass'

const SEVERITY_WORDS = {
  blocker: 'Blocker',
  major: 'Major',
  minor: 'Minor',
  nit: 'Nit',
  question: 'Question',
}

/** What the verifier said of a finding, in words. */
export function verdictWords(finding) {
  if (finding.kept === false) return 'refuted by the verifier'
  if (finding.verdict === 'confirmed') return 'kept by the verifier'
  if (finding.verdict === 'unsure') return 'the verifier was unsure'
  return 'not put to the verifier'
}

const lineText = (finding) => {
  if (!Number.isInteger(finding.line)) return finding.file
  return Number.isInteger(finding.endLine) && finding.endLine > finding.line
    ? `${finding.file}:${finding.line}-${finding.endLine}`
    : `${finding.file}:${finding.line}`
}

/**
 * One finding as a card: the severity square and word, where it is, who found it and what the verifier said, then its
 * title and explanation.
 */
export function findingCard(finding) {
  const severity = Object.hasOwn(SEVERITY_WORDS, finding.severity) ? finding.severity : 'nit'
  return h(
    'article',
    { class: `finding sev-${severity}${finding.kept === false ? ' refuted' : ''}` },
    h(
      'div',
      { class: 'finding-head' },
      h('span', { class: `sq sev-${severity}`, 'aria-hidden': 'true' }),
      h('b', { class: 'sev' }, SEVERITY_WORDS[severity]),
      h('code', { class: 'where' }, lineText(finding)),
      h(
        'span',
        { class: 'found-by' },
        `${finding.foundBy.map(passWord).join(', ')} · ${verdictWords(finding)}`,
      ),
    ),
    h('h3', { class: 'finding-title' }, finding.title),
    finding.body === '' ? null : h('p', { class: 'finding-body' }, finding.body),
    finding.tiebreak === null
      ? null
      : h(
          'p',
          { class: 'finding-note' },
          `The tie-break settled it as ${finding.tiebreak.severity}: ${finding.tiebreak.reason}`,
        ),
  )
}

const RAISED_WORDS = {
  severity: 'A dismissal of this finding no longer reaches it: it is rated higher now.',
  security: 'A dismissal of this finding no longer reaches it: it is a security finding now.',
}

/** One finding that holds the approval, with the button that dismisses it or undoes its dismissal. */
function holdingCard(f, doc, head, now) {
  const severity = Object.hasOwn(SEVERITY_WORDS, f.severity) ? f.severity : 'nit'
  const pull = { repo: doc.repo, number: doc.number }
  const seen = { id: f.id, head, ref: f.ref }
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
    h(
      'div',
      { class: 'finding-head' },
      h('span', { class: `sq sev-${severity}`, 'aria-hidden': 'true' }),
      h('b', { class: 'sev' }, SEVERITY_WORDS[severity]),
      h('code', { class: 'where' }, f.path),
      h('span', { class: 'found-by' }, f.security ? `${f.id} · security` : f.id),
    ),
    h('h3', { class: 'finding-title' }, f.title),
    dismissed
      ? h(
          'p',
          { class: 'finding-note' },
          'Dismissed by you ',
          timeNode(f.dismissed.at, now, undefined, true),
          `: ${f.dismissed.reason}`,
        )
      : null,
    f.raised === null ? null : h('p', { class: 'finding-note' }, RAISED_WORDS[f.raised]),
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
    ),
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
    h(
      'p',
      { class: 'finding-note' },
      'Dismissed by you ',
      timeNode(g.at, now, undefined, true),
      `: ${g.reason}. The newest review did not report it again.`,
    ),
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
 * The findings that hold the approval in the newest review, each with Dismiss (or Undo when it is dismissed), and the
 * dismissals the newest review no longer shows. Null when the pull request has none of either.
 */
function holdingBlock(doc, now) {
  const found = doc.findings ?? null
  if (found === null || !Array.isArray(found.holding) || !Array.isArray(found.gone)) return null
  if (found.holding.length === 0 && found.gone.length === 0) return null
  const open = found.holding.filter((f) => f.dismissed === null).length
  return h(
    'section',
    { class: 'panel holding-block', 'aria-labelledby': 'holding-h' },
    h(
      'div',
      { class: 'review-title' },
      h('h2', { id: 'holding-h' }, 'Findings holding the approval'),
      h(
        'span',
        { class: 'note' },
        found.holding.length === 0
          ? 'none in the newest review'
          : `${open} of ${found.holding.length} still hold it · commit ${short(found.head)}`,
      ),
    ),
    found.holding.map((f) => holdingCard(f, doc, found.head, now)),
    found.gone.length === 0
      ? null
      : [
          h('p', { class: 'panel-text quiet' }, 'Dismissed, and not in the newest review:'),
          found.gone.map((g) => goneCard(g, doc, found.head, now)),
        ],
  )
}

/** Minutes and seconds, "0:37"; a dash when the time was not recorded. */
export function clock(ms) {
  if (!Number.isFinite(ms) || ms === null) return '–'
  const total = Math.round(ms / 1000)
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}

/** A whole time for the header of the panel: "4 m 7 s". */
export function totalWords(ms) {
  const total = Math.round(ms / 1000)
  return total < 60 ? `${total} s` : `${Math.floor(total / 60)} m ${total % 60} s`
}

const GATE_WORDS = {
  PASS: 'Nothing above a nit stood after the verifier.',
  REVISE: 'A finding above a nit stood after the verifier.',
  STOP: 'The review stopped before it could judge the change.',
}
const REASON_WORDS = {
  diff_truncated: 'the diff was cut',
  file_list_mismatch: "git's file list and the diff disagreed",
  nothing_to_read: 'nothing in the change could be read',
  severity_split: 'two lenses put one issue on both sides of the nit line',
  forbidden_tool_attempt: 'the reviewer tried a tool it may not use',
  surviving_finding: 'a finding stood after the verifier',
}
const DECISION_WORDS = {
  comment: 'Posted a Comment review.',
  approval: 'Approved the pull request.',
  draft: 'Left a private draft for you.',
  nothing: 'Wrote nothing on GitHub.',
}

/** The pass-by-pass panel: one row per recorded pass with its result, time and cost, then the gate and the decision. */
export function passPanel(detail) {
  // The reason every REVISE has is already in the gate sentence; the others say what else mattered.
  const gate = detail.reasons
    .filter((r) => r !== 'surviving_finding')
    .map((r) => REASON_WORDS[r])
    .filter((w) => w !== undefined)
    .join('; ')
  return h(
    'section',
    { class: 'panel passes', 'aria-labelledby': 'passes-h' },
    h(
      'h2',
      { id: 'passes-h' },
      'The review panel',
      detail.passes.length === 0
        ? null
        : h(
            'span',
            { class: 'count' },
            `${plural(detail.passes.length, 'pass', 'passes')}${
              detail.totalMs === null ? '' : ` · ${totalWords(detail.totalMs)}`
            }`,
          ),
    ),
    detail.passes.length === 0
      ? h('p', { class: 'panel-text quiet' }, 'No pass of this review was recorded.')
      : h(
          'ol',
          { class: 'pass-rows' },
          detail.passes.map((p, i) =>
            h(
              'li',
              { class: p.ran ? 'pass' : 'pass skipped' },
              h('span', { class: 'n' }, String(i + 1)),
              h('span', { class: 'pname' }, passWord(p.pass)),
              h('span', { class: 'presult' }, p.result ?? ''),
              h(
                'span',
                { class: 'ptime' },
                clock(p.durationMs),
                p.costUsd === null ? null : h('span', { class: 'pcost' }, dollars(p.costUsd)),
              ),
            ),
          ),
        ),
    h(
      'div',
      { class: 'gate' },
      h('span', { class: 'gate-word mono' }, `GATE · ${detail.gate}`),
      h(
        'span',
        { class: 'gate-text' },
        `${GATE_WORDS[detail.gate] ?? ''}${gate === '' ? '' : ` Also: ${gate}.`} ${DECISION_WORDS[detail.postedKind] ?? ''}`.trim(),
      ),
    ),
  )
}

/** "This review": what the review used, from what was stored; a figure that was not stored is left out. */
function usagePanel(detail) {
  const stats = compact([
    detail.outputTokens === null
      ? null
      : h(
          'div',
          {},
          h('span', { class: 'k' }, 'Output tokens'),
          h('b', {}, number(detail.outputTokens)),
        ),
    detail.costUsd === null
      ? null
      : h(
          'div',
          {},
          h('span', { class: 'k' }, 'API-equivalent'),
          h('b', {}, `${dollars(detail.costUsd)}${detail.costPartial ? '+' : ''}`),
        ),
    detail.attempt === null
      ? null
      : h('div', {}, h('span', { class: 'k' }, 'Attempt'), h('b', {}, String(detail.attempt))),
  ])
  return stats.length === 0
    ? null
    : panel('usage-h', 'This review', null, h('div', { class: 'stats' }, stats))
}

/** "Files read": which changed files the review read in full and which it knew from the diff alone. */
function filesPanel(detail) {
  const total = detail.filesInFull.length + detail.filesDiffOnly.length
  if (total === 0) return null
  const rows = [
    ...detail.filesInFull.map((f) => h('li', {}, h('code', {}, f))),
    ...detail.filesDiffOnly.map((f) =>
      h('li', {}, h('code', {}, f), h('span', { class: 'quiet' }, ' diff only')),
    ),
  ]
  return panel(
    'files-h',
    'Files read',
    null,
    h(
      'p',
      { class: 'panel-text quiet' },
      `${detail.filesInFull.length} in full, ${detail.filesDiffOnly.length} from the diff alone`,
    ),
    h('ul', { class: 'files' }, rows),
    detail.filesCut ? h('p', { class: 'quiet' }, 'More files are not listed.') : null,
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

/** The review block: its outcome in one line, the findings as cards (worst first), and for a waiting draft the Post button. */
function reviewBlock(doc, detail) {
  const draft = doc.draft ?? null
  const story = doc.story?.review ?? null
  const kept = detail.findings.filter((f) => f.kept)
  const refuted = detail.findings.filter((f) => !f.kept)
  const loud = kept.filter((f) => f.severity !== 'nit')
  const nits = kept.filter((f) => f.severity === 'nit')
  const title = draft === null ? 'The review' : 'The draft review'
  // the findings come from the newest review record, the draft from the newest outcome; they can be two jobs
  const elsewhere = draft !== null && draft.jobId !== detail.jobId
  const note =
    draft === null
      ? story === null
        ? (DECISION_WORDS[detail.postedKind]?.replace(/\.$/, '') ?? '')
        : ''
      : `${DRAFT_NOTE} · commit ${short(draft.headSha)}`
  const counts = countsLine(detail.counts)
  return h(
    'section',
    { class: 'panel review-block', 'aria-labelledby': 'review-h' },
    h(
      'div',
      { class: 'review-title' },
      h('h2', { id: 'review-h' }, title),
      note === '' ? null : h('span', { class: 'note' }, note),
      draft === null || githubUrl(doc.repo, doc.number) === null
        ? null
        : actionButton('post-draft', 'post-draft', { repo: doc.repo, number: doc.number }),
    ),
    story === null
      ? null
      : h(
          'p',
          { class: 'outcome-line' },
          h('b', {}, story.line),
          h('span', { class: 'quiet' }, ` · reviewed commit ${short(story.commit)}`),
        ),
    story !== null && story.moved
      ? h(
          'p',
          { class: 'panel-text quiet moved-note' },
          `The pull request has a newer commit${doc.story?.head ? `, ${short(doc.story.head)}` : ''}: this review is of the earlier one.`,
        )
      : null,
    counts === '' ? null : h('p', { class: 'counts-line' }, counts),
    elsewhere ? h('p', { class: 'panel-text quiet' }, FROM_NEWEST) : null,
    kept.length === 0
      ? h('p', { class: 'panel-text quiet' }, 'No finding stood after the verifier.')
      : loud.map((f) => findingCard(f)),
    nits.length === 0
      ? null
      : h(
          'details',
          { class: 'refuted-list nit-list' },
          h('summary', {}, plural(nits.length, 'nit', 'nits')),
          nits.map((f) => findingCard(f)),
        ),
    refuted.length === 0
      ? null
      : h(
          'details',
          { class: 'refuted-list' },
          h('summary', {}, `${plural(refuted.length, 'finding', 'findings')} the verifier refuted`),
          refuted.map((f) => findingCard(f)),
        ),
    detail.findingsCut
      ? h('p', { class: 'quiet' }, 'More findings are kept than are shown here.')
      : null,
  )
}

function copyButton(repo, num) {
  if (githubUrl(repo, num) === null) return null
  return h(
    'button',
    {
      type: 'button',
      class: 'btn small',
      'data-key': 'copy-pull',
      'data-copy': 'link',
      'data-repo': repo,
      'data-number': String(num),
    },
    'Copy link',
    h('span', { class: 'sr' }, ` (${repo} number ${num})`),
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
        name === 'ask' ? h('span', { class: 'soon' }, 'next version') : null,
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
    'Waiting ',
    h('time', { datetime: iso }, durationWords(now - Date.parse(iso))),
  )
}

/**
 * The Detail tab: why it needs you and the review in the left column, the panel and the review's figures on the
 * right, then PRowlet's records.
 */
function detailPanels(doc, now, empty, waiting) {
  const rows = (id, title, items) => panel(id, title, null, h('ul', { class: 'rows' }, items))
  const detail = doc.detail ?? null
  const records = compact([
    doc.jobs.length === 0
      ? null
      : rows(
          'jobs-h',
          'Reviews',
          doc.jobs.map((j) =>
            h(
              'li',
              {},
              `${JOB_WORDS[j.state] ?? 'Unknown'} · commit ${short(j.headSha)} · `,
              timeNode(j.at, now, undefined, true),
            ),
          ),
        ),
    doc.outcomes.length === 0
      ? null
      : rows(
          'out-h',
          'What PRowlet did',
          doc.outcomes.map((o) =>
            h(
              'li',
              {},
              `${OUTCOME_WORDS[o.kind] ?? 'Did something'} · commit ${short(o.headSha)} · `,
              timeNode(o.at, now, undefined, true),
            ),
          ),
        ),
    doc.notifications.length === 0
      ? null
      : rows(
          'notes-h',
          'Notices',
          doc.notifications.map((n) =>
            h(
              'li',
              {},
              kindTag(n.kind, n.counts),
              ' ',
              n.why === null ? null : h('span', {}, `${n.why} `),
              timeNode(n.at, now, undefined, true),
            ),
          ),
        ),
    doc.activity.length === 0
      ? null
      : rows(
          'hist-h',
          'History',
          doc.activity.map((a) => h('li', {}, timeNode(a.at, now, undefined, true), ' ', a.detail)),
        ),
    doc.truncated ? h('p', { class: 'quiet' }, 'Older records are not shown.') : null,
  ])
  if (empty) return [h('p', { class: 'quiet' }, 'PRowlet has no record of this pull request.')]
  return [
    h(
      'div',
      { class: 'pull-grid' },
      h(
        'div',
        { class: 'pull-main' },
        panel(
          'why-h',
          'Why it needs you',
          null,
          waiting.length === 0
            ? h(
                'p',
                { class: 'panel-text quiet' },
                `Nothing is waiting on you here. ${doc.story?.happened ?? ''} ${doc.story?.next ?? ''}`.trim(),
              )
            : waiting.map((n) =>
                h(
                  'div',
                  { class: 'why' },
                  kindTag(n.kind, n.counts),
                  ' ',
                  n.why === null ? null : h('span', {}, n.why),
                  n.commit
                    ? h(
                        'span',
                        { class: 'quiet' },
                        ` On commit ${short(n.commit)}${
                          doc.story?.head && doc.story.head !== n.commit
                            ? ' (an earlier commit)'
                            : ''
                        }.`,
                      )
                    : null,
                  ' ',
                  waitNode(n.at, now),
                ),
              ),
        ),
        detail === null ? null : reviewBlock(doc, detail),
        holdingBlock(doc, now),
        records,
      ),
      detail === null
        ? null
        : h(
            'aside',
            { class: 'pull-side' },
            passPanel(detail),
            usagePanel(detail),
            filesPanel(detail),
          ),
    ),
  ]
}

/** The tag under the title: where the review stands in words, with what happens next; else the review in progress. */
function stateTag(doc) {
  const state = doc.story?.state ?? null
  if (state !== null) {
    return [
      h('span', { class: 'tag t-neu review-now' }, state.label),
      h('span', { class: 'state-next quiet' }, ` ${state.next}`),
    ]
  }
  const words = reviewWords(doc.review)
  return words === null ? null : h('span', { class: 'tag t-neu review-now' }, words)
}

/**
 * The pull request screen from `/api/pull/<owner>/<name>/<number>`: the title and the buttons (Open in GitHub, Copy
 * link, Review again, Dismiss), the facts line, then the tab row, then the tab that is `tab`.
 */
export function pullView(doc, now, tab = 'detail') {
  const name = `${doc.repo} #${doc.number}`
  const title = doc.title || name
  const empty =
    doc.jobs.length === 0 &&
    doc.outcomes.length === 0 &&
    doc.notifications.length === 0 &&
    doc.activity.length === 0
  const waiting = doc.notifications.filter((n) => n.waiting)
  const selected = parseTab(tab)
  const head = doc.story?.head ?? doc.detail?.headSha ?? doc.jobs[0]?.headSha
  const facts = compact([
    typeof doc.author === 'string' && doc.author !== '' ? doc.author : null,
    head === undefined || head === '' ? null : `head ${short(head)}`,
    doc.jobs.length === 0 || doc.story?.state ? null : (JOB_WORDS[doc.jobs[0].state] ?? null),
  ])
  const tags = compact([
    ...[stateTag(doc)].flat(),
    ...waiting.slice(0, 1).map((n) => kindTag(n.kind, n.counts)),
  ])
  return [
    h(
      'div',
      { class: 'pull-screen' },
      ...pullNodes(doc, now, selected, name, title, empty, waiting, facts, tags),
    ),
  ]
}

function pullNodes(doc, now, selected, name, title, empty, waiting, facts, tags) {
  return compact([
    h(
      'p',
      { class: 'crumb' },
      h('a', { href: '#/', 'data-key': 'back' }, 'Home'),
      h('span', {}, name),
    ),
    h(
      'div',
      { class: 'pull-top' },
      h('h1', { id: 'title', tabindex: '-1', 'data-key': 'title', class: 'wrap', title }, title),
      h(
        'div',
        { class: 'acts' },
        githubLink(doc.repo, doc.number, 'gh-pull', true),
        copyButton(doc.repo, doc.number),
        empty
          ? null
          : pullActions(
              doc.repo,
              doc.number,
              { review: 'review-pull', dismiss: 'dismiss-pull' },
              { dismiss: waiting.length > 0 },
            ),
      ),
    ),
    tags.length === 0 ? null : h('p', { class: 'meta' }, tags),
    facts.length === 0 ? null : h('p', { class: 'meta facts' }, facts.join(' · ')),
    tabRow(selected),
    h(
      'div',
      { role: 'tabpanel', id: 'tabpanel', 'aria-labelledby': `tab-${selected}` },
      selected === 'ask'
        ? panel('ask-h', 'Ask', null, h('p', { class: 'panel-text' }, ASK_SOON))
        : detailPanels(doc, now, empty, waiting),
    ),
  ])
}
