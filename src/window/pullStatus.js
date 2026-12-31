// Which situation the pull request page is in, and the parts that say it: the chip and the way back in the header, the
// one tinted line at the top of the card, the block for a review under way or with no finding, and the two side cards
// of a running review. Pure functions from the `/api/pull/...` document (and the last inbox reply) to nodes.
import { compactDuration, reviewShare } from './home.js'
import { owl } from './owl.js'
import { card } from './parts.js'
import {
  commandButton,
  h,
  plural,
  pullHref,
  runningWords,
  shownKind,
  START_SERVICE,
} from './render.js'

const COMMENTED = { kind: 'commented', words: 'Commented', back: 'comments' }
const SITUATIONS = {
  approved: { kind: 'approved', words: 'Approved', back: 'approved' },
  // on GitHub it is gone, so nothing here may look like an approval
  withdrawn: { kind: 'failed', words: 'Approval withdrawn', back: 'approved', from: 'Approved' },
  commented: COMMENTED,
  requested: { kind: 'changes', words: 'Changes asked', back: 'requested' },
  none: { kind: 'queued', words: 'No findings', back: 'no-findings' },
  failed: { kind: 'failed', words: 'Failed', back: 'failed' },
  dropped: { kind: 'queued', words: 'Dropped', back: null },
  reviewing: { kind: 'reviewing', words: 'Reviewing', back: null },
  queued: { kind: 'queued', words: 'In line', back: null },
  backlog: { kind: 'queued', words: 'Backlog', back: null },
  own: { kind: 'queued', words: 'Your own', back: null },
}

/** What the newest finished review did on GitHub: its record, else its outcome or its notice. */
function postedOf(doc) {
  const commit = doc.detail?.headSha ?? doc.jobs[0]?.headSha
  const asked = doc.notifications.some(
    (n) => n.commit === commit && shownKind(n.kind, n.why) === 'requested',
  )
  if (asked || doc.request?.stands === true) return 'requested'
  const kind =
    doc.detail?.postedKind ??
    doc.outcomes.find((o) => o.headSha === commit)?.kind ??
    doc.notifications.find((n) => n.commit === commit && !n.dry)?.kind
  if (kind === 'changes_requested') return 'requested'
  if (kind === 'approval' || kind === 'approved')
    return doc.story?.takenBack ? 'withdrawn' : 'approved'
  // nothing was written on GitHub, because there was nothing to say
  if (doc.notifications.find((n) => n.commit === commit && !n.dry)?.kind === 'no_findings')
    return 'none'
  return kind === 'comment' || kind === 'posted' ? 'commented' : null
}

/** The one name of where a pull request stands, or null when its own words say it better (dry run, replaced). */
export function situationOf(doc) {
  const job = doc.jobs[0]
  const state = doc.review?.state ?? job?.state
  let name = null
  if (state === 'reviewing') name = 'reviewing'
  else if (state === 'queued' || state === 'backlog' || state === 'failed') name = state
  // a newer review dropped because the pull request had ended leaves the kept one to speak; the end is said already
  else if (state === 'dropped' && doc.own === undefined && !(doc.story?.ended && doc.detail))
    name = state
  else if (doc.own !== undefined) name = 'own'
  else if (job?.dry !== true) name = postedOf(doc)
  return name === null ? null : { name, ...SITUATIONS[name] }
}

/**
 * Where the review stands and what happens next: the story's words, except that a stopped service interrupts a review
 * the record still calls running.
 */
export function stateOf(doc) {
  const state = doc.story?.state ?? null
  if (state === null) return null
  const reviewing = (doc.review?.state ?? doc.jobs[0]?.state) === 'reviewing'
  const label = runningWords(state.label)
  if (reviewing && label !== state.label && label !== 'Interrupted')
    return { label, next: 'This is what PRowlet said when it was last read.' }
  if (reviewing && label !== state.label)
    return {
      label,
      next: `PRowlet stopped during this review. ${START_SERVICE} The review runs again.`,
      stopped: true,
    }
  return { ...state, next: doc.story.sameStop ?? state.next }
}

const sentence = (text) => (/[.!?]$/.test(text) ? text : `${text}.`)

/**
 * The line at the top of the card when no item waits on the owner (a failed review's own notice aside): what happened,
 * why, and whether anything waits. `gate` is the sentence of the review's gate, `short` the commit of an earlier review.
 */
export function statusOf(doc, { waiting, gate, short, draft }) {
  const story = doc.story ?? {}
  const state = stateOf(doc)
  const situation = situationOf(doc)
  const failed = situation?.name === 'failed'
  const running = situation?.name === 'reviewing'
  const review = story.review ?? null
  const parts = []
  let tone =
    { approved: 'green', withdrawn: 'pink', requested: 'violet', failed: 'pink' }[
      situation?.name
    ] ?? 'light'
  let bold = null
  if (failed) {
    const said = story.pending ?? story.trouble ?? waiting[0]?.why ?? 'The review failed.'
    const cut = said.indexOf(': ')
    bold = cut < 0 ? sentence(said) : said.slice(0, cut + 1)
    if (cut >= 0) parts.push(said.slice(cut + 2))
    parts.push(state?.next ?? story.next)
    // what stands below is an earlier review, of the same commit or of the one before
    if (review !== null)
      parts.push(`The review below is of commit ${short(review.commit)}: ${review.line}.`)
  } else if (draft !== null) {
    tone = 'amber'
    bold = 'A private draft waits, not posted.'
    parts.push(draft)
  } else if (doc.request?.stands === true) {
    bold = 'The request for changes stands.'
    parts.push(doc.request.detail, review && sentence(review.line))
  } else if (review !== null && story.takenBack) {
    bold = 'The approval was taken back.'
    parts.push(story.takenBack)
  } else if (review !== null) {
    bold = review.line === 'Approved' ? 'Approved on GitHub.' : sentence(review.line)
  } else if (state !== null) {
    bold = sentence(state.label)
    // that no review was kept yet is what `happened` says too
    parts.push(state.next)
  } else {
    const waits = situation?.name === 'queued' || situation?.name === 'backlog'
    bold = (waits ? null : story.pending) ?? story.happened ?? 'Nothing is recorded yet.'
  }
  if (!failed && review !== null) {
    parts.push(story.held, gate)
    if (review.moved) {
      parts.push(
        `The pull request has a newer commit${story.head ? `, ${short(story.head)}` : ''}: this review is of the earlier one, ${short(review.commit)}.`,
      )
    }
    if (story.trouble) parts.push(`A newer review did not finish. ${story.trouble}`)
    // a job on its way says its place in the line; the chip says only that it waits
    if (situation?.name === 'queued' || situation?.name === 'backlog') parts.push(state?.label)
    if (running) parts.push(state?.next)
  }
  if (doc.request && doc.request.stands !== true) parts.push(doc.request.label, doc.request.detail)
  if (!failed && !running && draft === null) {
    // what was done is said above by the review; without one, PRowlet's last act says it
    if (review === null && bold !== story.happened) parts.push(story.happened)
    parts.push(state === null ? story.next : state.next)
    if (waiting.length === 0) parts.push('Nothing is waiting on you here.')
  }
  const said = [...new Set(parts.filter((p) => typeof p === 'string' && p !== '' && p !== bold))]
  return { tone, bold, words: said.map(sentence).join(' '), stopped: state?.stopped === true }
}

export const statusLine = ({ tone, bold, words, stopped }) =>
  h(
    'div',
    { class: `status-line tone-${tone}` },
    h('p', {}, h('b', {}, bold), words === '' ? null : ` ${words}`),
    stopped ? commandButton('status') : null,
  )

/** The inbox's own entry of this pull request's running review, which has the time it began. */
const runningJob = (doc, inbox) =>
  inbox?.home?.reviewing.find((j) => j.repo === doc.repo && j.number === doc.number) ?? null

/** The review under way: the owl whose ring fills as Home's does, and what shows when it ends. */
export function readingBlock(doc, now, inbox) {
  const at = runningJob(doc, inbox)?.at ?? doc.course?.startedAt ?? doc.jobs[0]?.at
  const state = stateOf(doc)
  const going = runningWords('Reviewing now') === 'Reviewing now'
  return h(
    'section',
    { class: 'owl-block reading', 'aria-labelledby': 'reading-h' },
    owl(going ? 'reviewing' : 'idle', {
      size: 'review',
      value: going && at ? reviewShare({ at }, now) : 0,
    }),
    h('h2', { id: 'reading-h' }, going ? 'Reading it now' : (state?.label ?? 'Interrupted')),
    h(
      'p',
      {},
      going
        ? 'Each pass is recorded when the review ends, so its findings show here then. This page fills in by itself.'
        : (state?.next ?? `PRowlet stopped during this review. ${START_SERVICE}`),
    ),
    state?.stopped === true ? commandButton('status') : null,
  )
}

/** A finished review nothing stood in; the owl is pleased only about an approval. */
export const noFindingBlock = (approved, words) =>
  h(
    'section',
    { class: 'owl-block no-finding', 'aria-labelledby': 'none-h' },
    owl(approved ? 'approved' : 'idle', { size: 'empty' }),
    h('h3', { id: 'none-h' }, 'No findings'),
    h('p', {}, words),
  )

function inLineCard(doc, now, inbox) {
  const home = inbox?.home
  if (!home) return null
  const next = home.next.filter((j) => j.repo !== doc.repo || j.number !== doc.number)
  const places = inbox.health.places ?? 1
  return card(
    {
      id: 'inline-h',
      title: 'In line',
      aside: places === 1 ? 'one review at a time' : `${places} reviews at a time`,
      extra: 'in-line',
    },
    next.length === 0
      ? h('p', { class: 'panel-text quiet' }, 'Nothing else is in line.')
      : h(
          'ul',
          { class: 'line-rows' },
          next.map((j) =>
            h(
              'li',
              {},
              h(
                'a',
                {
                  class: 'cut',
                  href: pullHref(j.repo, j.number),
                  'data-key': `line-${j.repo}#${j.number}`,
                },
                j.title || `${j.repo} #${j.number}`,
              ),
              h('span', { class: 'quiet' }, compactDuration(now - Date.parse(j.at))),
            ),
          ),
        ),
    home.nextMore > 0
      ? h('p', { class: 'panel-text quiet' }, `and ${plural(home.nextMore, 'more', 'more')} queued`)
      : null,
  )
}

const BAR_HEIGHT = 100

/** "The last ten took": whole minutes of the newest finished reviews, oldest first, the longest marked. */
export function tookCard(tookMs) {
  if (!Array.isArray(tookMs) || tookMs.length < 3) return null
  const minutes = tookMs.map((ms) => Math.max(1, Math.round(ms / 60_000)))
  const longest = Math.max(...minutes)
  const least = Math.min(...minutes)
  return card(
    {
      id: 'took-h',
      title: minutes.length === 10 ? 'The last ten took' : `The last ${minutes.length} took`,
      aside: least === longest ? `${longest} m` : `${least} to ${longest} m`,
      extra: 'took',
    },
    h(
      'ol',
      { class: 'took-bars' },
      minutes.map((m) =>
        h(
          'li',
          { class: m === longest && longest > least ? 'longest' : '' },
          h('span', {}, String(m)),
          h(
            'svg',
            { 'aria-hidden': 'true', viewBox: `0 0 10 ${BAR_HEIGHT}`, preserveAspectRatio: 'none' },
            h('rect', {
              x: '0',
              y: String(BAR_HEIGHT - (m / longest) * BAR_HEIGHT),
              width: '10',
              height: String((m / longest) * BAR_HEIGHT),
            }),
          ),
        ),
      ),
    ),
    h('p', { class: 'quiet' }, 'Minutes from start to end, oldest first.'),
  )
}

export const readingSide = (doc, now, inbox) =>
  [inLineCard(doc, now, inbox), tookCard(doc.recentTookMs)].filter((n) => n !== null)
