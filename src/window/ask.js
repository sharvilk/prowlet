// The Ask tab of a pull request: what it asks the service, what it remembers for each pull request and what it draws.
// Pure functions; app.js does the requests, the timer and the DOM. Everything from an answer, a source or GitHub ends up
// as a text node, and the only links are addresses built (file) or checked (comment) here, all on github.com.
//
//   GET /api/ask/o/r/n ─► readAskReply ─► mergeTurns ─► askState ─► askPanel(doc, now, state) ─► nodes
//   typed text ─► state.draft ─► canSend ─► askRequest ─► POST ─► askSent | askRefused

import {
  absoluteDate,
  absoluteTime,
  actionButton,
  charCount,
  clockTime,
  dollars,
  githubUrl,
  h,
  isConnectionLost,
  runningWords,
} from './render.js'
import { owl } from './owl.js'
import { card, valueBar } from './parts.js'

/** How often the tab reads again while a question is waiting or being answered. */
export const ASK_POLL_MS = 500
export const ASK_MAX_CHARS = 4000
export const STARTERS = [
  'Why does this need me?',
  'What is the riskiest change?',
  'What did the review not read?',
]
export const ASK_PLACEHOLDER = 'Ask about this pull request'
export const POLL_FAILED = 'Could not read the conversation from PRowlet.'

const TURN_STATES = ['asked', 'running', 'answered', 'failed', 'cancelled']
const HEX = /^[0-9a-f]{40}$/

const ABOUT_SHOWN = 6
const COSTS_SHOWN = 5
const isPending = (turn) => turn.state === 'asked' || turn.state === 'running'
export const pendingTurn = (state) => state.turns.findLast(isPending) ?? null

export const askApiPath = (repo, number, before = null) =>
  `/api/ask/${repo}/${number}${before === null ? '' : `?before=${before}`}`

export const askRequest = (repo, number, question) => ({
  path: askApiPath(repo, number),
  body: JSON.stringify({ question }),
})

/** The turn the window shows rides along, so a window never cancels a question asked later from somewhere else. */
export const cancelBody = (turn) => JSON.stringify(Number.isSafeInteger(turn) ? { turn } : {})

export const cancelRequest = (repo, number, turn) => ({
  path: `${askApiPath(repo, number)}/cancel`,
  body: cancelBody(turn),
})

// ---------------------------------------------------------------------------------------------
// what the page remembers of one pull request's conversation

export function newAskState() {
  return {
    turns: [],
    loaded: false,
    /** The id to ask older questions before, and whether there are any. */
    before: null,
    more: false,
    running: false,
    /** Typed and not yet sent; kept until the service has taken it. */
    draft: '',
    sending: false,
    /** Why the last question or cancel was refused, shown under the input. */
    refusal: null,
    /**
     * When a read ends the refusal: null never (typing does), 'idle' once nothing is pending, 'pending' once a question
     * was seen pending and then ended, 'next-read' as 'idle' but not the read that follows at once.
     */
    refusalEnds: null,
    /** A question sent and not answered for, `{ question, after, at }`, until a read says whether it was taken. */
    unsure: null,
    /** The turn whose Cancel was pressed. */
    cancelling: null,
    pollError: null,
    earlierBusy: false,
    /** Turns whose end has not been said yet. */
    awaiting: [],
  }
}

/** A list reply as the page may use it; null for anything else. */
export function readAskReply(body) {
  if (typeof body !== 'object' || body === null || !Array.isArray(body.turns)) return null
  const turns = body.turns.filter(
    (t) =>
      typeof t === 'object' &&
      t !== null &&
      Number.isSafeInteger(t.id) &&
      TURN_STATES.includes(t.state) &&
      typeof t.question === 'string',
  )
  return {
    turns,
    running: body.running === true,
    more: body.truncated === true,
    before: Number.isSafeInteger(body.before) ? body.before : (turns[0]?.id ?? null),
  }
}

const byId = (old, fresh) =>
  [...new Map([...old, ...fresh].map((t) => [t.id, t])).values()].sort((a, b) => a.id - b.id)

/** What ended since the page last looked, in the words to announce, each once. */
export function announcements(state, turns, now = Date.now()) {
  const watched = new Set([...state.awaiting, ...state.turns.filter(isPending).map((t) => t.id)])
  const say = []
  const awaiting = []
  for (const turn of turns) {
    if (!watched.has(turn.id)) continue
    if (isPending(turn)) awaiting.push(turn.id)
    else if (turn.state === 'answered') say.push(`PRowlet answered: ${turn.answer ?? ''}`)
    else if (turn.state === 'failed') say.push(failureWords(turn, now))
    else say.push('The question was cancelled.')
  }
  // a turn this page sent and has not read yet is still to be said
  for (const id of state.awaiting) if (!turns.some((t) => t.id === id)) awaiting.push(id)
  return { say, awaiting }
}

/**
 * The state after a reply. `earlier` is the page before the oldest shown; otherwise it is the newest page, which keeps
 * the older questions already shown unless more arrived than one page holds.
 */
export function mergeTurns(state, reply, { earlier = false } = {}) {
  if (earlier) {
    return {
      ...state,
      turns: byId(state.turns, reply.turns),
      before: reply.before,
      more: reply.more,
      earlierBusy: false,
    }
  }
  const newestHeld = state.turns.at(-1)?.id ?? null
  const gap = reply.more && newestHeld !== null && (reply.turns[0]?.id ?? 0) > newestHeld
  const oldestHeld = state.turns[0]?.id ?? null
  const holdsOlder = !gap && oldestHeld !== null && oldestHeld < (reply.turns[0]?.id ?? 0)
  const turns = gap ? reply.turns : byId(state.turns, reply.turns)
  return {
    ...state,
    ...refusalAfterRead(state, reply.running || turns.some(isPending)),
    turns,
    loaded: true,
    pollError: null,
    running: reply.running,
    before: holdsOlder ? state.before : reply.before,
    more: holdsOlder ? state.more : reply.more,
    awaiting: announcements(state, turns).awaiting,
  }
}

function refusalAfterRead(state, pending) {
  const { refusal, refusalEnds } = state
  if (refusal === null || refusalEnds === null) return {}
  if (refusalEnds === 'next-read' || pending) return { refusalEnds: 'idle' }
  return refusalEnds === 'idle' ? { refusal: null, refusalEnds: null } : {}
}

/** Whether the typed question may be sent now. */
export function canSend(state) {
  const text = state.draft.trim()
  return (
    text !== '' &&
    charCount(state.draft) <= ASK_MAX_CHARS &&
    !state.sending &&
    !state.running &&
    pendingTurn(state) === null
  )
}

/** The question was taken: the box is cleared only of what was sent, never of text typed meanwhile. */
export function askSent(state, sent, turn) {
  return {
    ...state,
    sending: false,
    running: true,
    refusal: null,
    draft: state.draft === sent ? '' : state.draft,
    awaiting: Number.isSafeInteger(turn) ? [...state.awaiting, turn] : state.awaiting,
  }
}

export const askRefused = (state, say, ends = null) => ({
  ...state,
  sending: false,
  refusal: say,
  refusalEnds: ends,
})

const KEPT = ' Your question is still in the box.'
const NOT_SENT = `PRowlet did not answer, and your question was not sent. Try again.${KEPT}`
export const MAY_BE_TAKEN = `PRowlet did not answer, so your question may have been taken. Look for it above before you send it again.${KEPT}`

/** A question as the service stores it: hidden characters and carriage returns gone, a secret replaced. */
const stored = (text) => text.replace(/[\r\p{Cf}]/gu, '').trim()

/**
 * Settles a send that got no answer, from a read made since: a turn newer than the ones shown then, carrying the
 * question, means it was taken. One read without it does not prove the opposite, since a slow service may store it a
 * moment later: the send stays unsettled, and a later read, or the next send, settles it.
 */
export function settleSend(state, reply) {
  if (state.unsure === null) return state
  const { question, after, at } = state.unsure
  const newer = (turn) =>
    after === null ? Date.parse(turn.asked_at) >= at - 5000 : turn.id > after
  const taken = reply.turns.find(
    (turn) =>
      newer(turn) &&
      (stored(turn.question) === stored(question) ||
        (turn.asked_from === 'window' && turn.question.includes('REDACTED-'))),
  )
  if (taken !== undefined) return { ...askSent(state, question, taken.id), unsure: null }
  // words the owner has typed past are not put back, and another refusal is not replaced
  if (!state.sending && ![NOT_SENT, MAY_BE_TAKEN].includes(state.refusal)) return state
  return askRefused(state, NOT_SENT)
}

/**
 * "Ask again" and a starter put a question in the box; text already typed is kept above it, and a question already
 * there on lines of its own is not added twice.
 */
export function askAgainDraft(draft, question) {
  if (draft.trim() === '') return question
  return `\n${draft}\n`.includes(`\n${question}\n`) ? draft : `${draft}\n${question}`
}

/**
 * What a page hands of a conversation to the page that replaces it: the question typed and not sent, and the word on a
 * send that got no answer. Null when there is neither.
 */
export function leaveAsk({ draft, refusal, refusalEnds, unsure }) {
  return draft.trim() === '' && unsure === null ? null : { draft, refusal, refusalEnds, unsure }
}

/** A conversation as the page before left it (`leaveAsk`); a part of another shape is as in a new one. */
export function takeAsk(left) {
  const { draft, refusal, refusalEnds, unsure } = left
  const said = typeof refusal === 'string'
  const lost =
    typeof unsure?.question === 'string' &&
    typeof unsure.at === 'number' &&
    (unsure.after === null || typeof unsure.after === 'number')
  return {
    ...newAskState(),
    draft: typeof draft === 'string' ? draft : '',
    refusal: said ? refusal : null,
    refusalEnds: said && typeof refusalEnds === 'string' ? refusalEnds : null,
    unsure: lost ? unsure : null,
  }
}

const PLAIN = 200

/** A reply's `error` as a sentence: a capital first and a full stop. */
const sentence = (error) => {
  const text = error.slice(0, PLAIN)
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}${/[.!?]$/.test(text) ? '' : '.'}`
}

/** A refusal of the question, in words a person can act on. `status` 0 is no answer at all. */
export function askRefusal(status, body) {
  const error = typeof body?.error === 'string' ? body.error : ''
  if (status === 403) return { signedOut: true, say: null }
  if (status === 0) return { signedOut: false, say: NOT_SENT }
  const kept = KEPT
  if (status === 409)
    return {
      signedOut: false,
      // one for each pull request and one for each window, so it may be about another pull request
      say: `A question is already being answered: one about this pull request, or one you asked in this window about another. Send yours when it ends.${kept}`,
    }
  if (status === 429)
    return {
      signedOut: false,
      say: `${sentence(error === '' ? 'the daily question limit is reached' : error)} Ask again tomorrow, or raise asks_per_day in config.toml.${kept}`,
    }
  if (status === 422 && error.includes('allow-list'))
    return {
      signedOut: false,
      say: `This repository is not on PRowlet's allow-list, so it cannot answer about it.${kept}`,
    }
  if (status === 422)
    return {
      signedOut: false,
      say: `PRowlet has not reviewed this pull request yet. Ask for a review first.${kept}`,
    }
  if (status === 404)
    return {
      signedOut: false,
      say: `PRowlet does not know this pull request, so it cannot take a question about it.${kept}`,
    }
  if (status === 413 || status === 400)
    return {
      signedOut: false,
      say: `PRowlet could not take that question. Make it shorter, or write it in plain text.${kept}`,
    }
  return {
    signedOut: false,
    say: `PRowlet could not take the question. Try again.${kept}`,
  }
}

/** What to say of a cancel; null when it worked. */
export function cancelRefusal(status) {
  if (status === 200) return { signedOut: false, say: null }
  if (status === 403) return { signedOut: true, say: null }
  if (status === 404)
    return { signedOut: false, say: 'There is nothing to cancel: that question has already ended.' }
  return { signedOut: false, say: 'PRowlet could not cancel the question. Try again.' }
}

// ---------------------------------------------------------------------------------------------
// sources

/** A file at a commit on GitHub, built from checked parts; null for anything else. */
export function githubFileUrl(repo, sha, path, line) {
  if (githubUrl(repo, 1) === null || !HEX.test(sha ?? '') || typeof path !== 'string') return null
  const parts = path.split('/')
  if (parts.some((part) => part === '' || part === '.' || part === '..')) return null
  let encoded
  try {
    encoded = parts.map(encodeURIComponent).join('/')
  } catch {
    return null
  }
  const at = Number.isSafeInteger(line) && line > 0 ? `#L${line}` : ''
  return `https://github.com/${repo}/blob/${sha}/${encoded}${at}`
}

const COMMENT_FRAGMENT = /^#(issuecomment-|discussion_r|pullrequestreview-)[1-9][0-9]{0,19}$/

/** The stored address of a comment or review, only when it is one on this very pull request; null otherwise. */
export function githubCommentUrl(repo, number, url) {
  const pull = githubUrl(repo, number)
  if (pull === null || typeof url !== 'string') return null
  const fragment = url.slice(pull.length)
  return url.slice(0, pull.length).toLowerCase() === pull.toLowerCase() &&
    COMMENT_FRAGMENT.test(fragment)
    ? `${pull}${fragment}`
    : null
}

const COMMENT_WORDS = {
  'issuecomment-': 'A comment',
  discussion_r: 'A line comment',
  'pullrequestreview-': 'A review',
}

/** What a source says and where it goes: `href` opens GitHub, `detail` goes to the Review tab, neither is plain text. */
export function sourceView(repo, number, turn, source) {
  if (source.kind === 'file' && typeof source.path === 'string') {
    const line = Number.isSafeInteger(source.line) ? `:${source.line}` : ''
    return {
      words: `${source.path}${line}`,
      href: githubFileUrl(repo, turn.head_sha, source.path, source.line),
    }
  }
  if (source.kind === 'finding') {
    const where = typeof source.file === 'string' ? ` in ${source.file}` : ''
    const name = source.numbered === true ? `Finding ${source.id}` : 'A finding'
    return { words: `${name}${where}`, detail: true }
  }
  if (source.kind === 'comment') {
    const href = githubCommentUrl(repo, number, source.url)
    const kind =
      href === null ? undefined : COMMENT_FRAGMENT.exec(href.slice(href.indexOf('#')))?.[1]
    return { words: COMMENT_WORDS[kind] ?? 'A comment', href }
  }
  if (source.kind === 'review') {
    const href = githubCommentUrl(repo, number, source.url)
    return href === null
      ? { words: "PRowlet's review", detail: true }
      : { words: "PRowlet's review", href }
  }
  if (source.kind === 'check') return { words: "GitHub's checks" }
  return null
}

/** A title as two places write it: GitHub's escaping and the case do not tell two findings apart. */
const plainTitle = (title) =>
  String(title ?? '')
    .replace(/\\(?=[\p{P}\p{S}])/gu, '')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')
    .trim()
    .toLowerCase()

/**
 * Which of the Review tab's cards (`{ id, title, where }`) a finding source means: the one with its title, else the one
 * with its number, else the first in its file; -1 when none is.
 */
export function findingCardIndex(cards, source) {
  const title = plainTitle(source.title)
  const inFile = (card) =>
    typeof source.file === 'string' && String(card.where ?? '').startsWith(source.file)
  const titled = cards.findIndex((c) => title !== '' && plainTitle(c.title) === title)
  if (titled >= 0) return titled
  const numbered = cards.findIndex((c) => source.numbered === true && c.id === source.id)
  return numbered >= 0 ? numbered : cards.findIndex(inFile)
}

// ---------------------------------------------------------------------------------------------
// drawing

/** The same sentences the command prints under an answer (`askNotes.ts`); a kind this page does not know says nothing. */
export function noteWords(note) {
  if (note?.kind === 'sources_dropped' && Number.isSafeInteger(note.count) && note.count > 0)
    return note.count === 1
      ? '1 source could not be checked and is not shown.'
      : `${note.count} sources could not be checked and are not shown.`
  if (note?.kind === 'no_source') return 'No source was given for this answer.'
  if (note?.kind === 'answer_cut') return 'The answer was cut at 20,000 characters.'
  if (note?.kind === 'left_out')
    return 'Part of the pull request was left out or could not be read, so the answer may be incomplete.'
  return null
}

const seconds = (n) => {
  const whole = Math.max(0, Math.floor(n))
  return whole < 60 ? `${whole} s` : `${Math.floor(whole / 60)} min ${whole % 60} s`
}

/** "$0.12 · 6 s"; a run that reported no cost says so rather than showing zero. */
export function spentWords(turn) {
  const cost = typeof turn.cost_usd === 'number' ? dollars(turn.cost_usd) : 'cost not reported'
  return typeof turn.seconds === 'number' ? `${cost} · ${seconds(turn.seconds)}` : cost
}

/** The one quiet line before asking: what it spends and what it reads. */
export function costLine(turns) {
  const reads = 'Uses your Claude seat and reads the review, the changed files and the comments'
  const last = turns.findLast((t) => typeof t.cost_usd === 'number')
  return last === undefined
    ? `${reads}.`
    : `${reads}; the last answer cost ${dollars(last.cost_usd)}.`
}

const STAGE_WORDS = {
  gathering: 'Reading the pull request and its review',
  reading: 'Claude is reading',
  writing: 'Checking the answer',
}

export const stageWords = (turn) =>
  turn.state === 'asked' ? 'Waiting for PRowlet to start' : (STAGE_WORDS[turn.stage] ?? 'Answering')

const DOORS = { terminal: 'asked in the terminal', command: 'asked with prowlet ask' }

/** What the pull request's own record says about asking now. */
export function askNotices(doc) {
  const lines = []
  const ended = doc.story?.ended ?? null
  if (ended !== null)
    lines.push(`This pull request is ${ended === 'merged' ? 'merged' : 'closed'}.`)
  const reviewed = doc.detail?.headSha
  const head = doc.story?.head
  if (
    typeof reviewed === 'string' &&
    typeof head === 'string' &&
    head.toLowerCase() !== reviewed.toLowerCase()
  )
    lines.push(
      `There are new commits since PRowlet's review: answers are about commit ${reviewed.slice(0, 7)}.`,
    )
  return lines
}

const askButton = (verb, key, words, extra = '') =>
  h(
    'button',
    { type: 'button', class: 'btn small', 'data-ask': verb, 'data-key': key },
    words,
    extra === '' ? null : h('span', { class: 'sr' }, extra),
  )

function sourcesLine(doc, turn) {
  const sources = Array.isArray(turn.sources) ? turn.sources : []
  const items = sources.flatMap((source, i) => {
    const view = sourceView(doc.repo, doc.number, turn, source ?? {})
    if (view === null) return []
    const key = `ask-src-${turn.id}-${i}`
    if (view.detail === true) return [askButton(`source:${turn.id}:${i}`, key, view.words)]
    return [
      view.href === null || view.href === undefined
        ? h('span', { class: 'ask-src' }, view.words)
        : h(
            'a',
            { class: 'ask-src', href: view.href, target: '_blank', 'data-key': key },
            view.words,
            h('span', { class: 'sr' }, ' (opens GitHub in a new window)'),
          ),
    ]
  })
  return items.length === 0
    ? null
    : h('p', { class: 'ask-sources' }, h('span', {}, 'Sources'), items)
}

/**
 * The stage of a pending question and its counter. Once nothing newer can be read (PRowlet out of reach or stopped, or
 * the conversation unread) it is said as the past, with no counter, and Cancel goes where it could reach nothing.
 */
function stageLine(turn, now, unread, cancelling) {
  const words = stageWords(turn)
  const under = runningWords(words)
  const said = under === words && unread ? `${words} when last read` : under
  const asked = Date.parse(turn.asked_at)
  const counter =
    said === words && !Number.isNaN(asked) ? ` · ${seconds((now - asked) / 1000)}` : ''
  return h(
    'p',
    { class: 'ask-stage' },
    h('span', {}, `${said}${counter}`),
    under === words && !isConnectionLost() ? cancelButton(turn, cancelling) : null,
  )
}

const cancelButton = (turn, cancelling) =>
  h(
    'button',
    {
      type: 'button',
      class: 'btn small',
      'data-ask': `cancel:${turn.id}`,
      'data-key': 'ask-cancel',
      'aria-disabled': cancelling ? 'true' : 'false',
    },
    cancelling ? 'Cancelling...' : 'Cancel',
    h('span', { class: 'sr' }, ' this question'),
  )

/**
 * Why a question failed. A usage limit's time is said the window's way, from the instant the turn kept: the reply's own
 * sentence has the form the command prints.
 */
function failureWords(turn, now) {
  const note = Array.isArray(turn.notes)
    ? turn.notes.find((n) => n?.kind === 'limit_lifts')
    : undefined
  const lifts = turn.failure === 'usage_limit' ? absoluteDate(note?.lifts_at) : ''
  if (lifts === '') return turn.failure_sentence ?? 'PRowlet could not answer.'
  const today = lifts === absoluteDate(new Date(now).toISOString())
  const when = today ? clockTime(Date.parse(note.lifts_at)) : absoluteTime(note.lifts_at)
  return `Claude's usage limit is reached; try again after ${when}.`
}

function turnBody(doc, turn, now, unread, cancelling) {
  const answer = typeof turn.answer === 'string' && turn.answer !== '' ? turn.answer : null
  const spent = h('p', { class: 'ask-meta' }, spentWords(turn))
  const again = () => askButton(`again:${turn.id}`, `ask-again-${turn.id}`, 'Ask again')
  if (isPending(turn)) return [stageLine(turn, now, unread, cancelling)]
  if (turn.state === 'failed')
    return [
      h('p', { class: 'ask-end' }, failureWords(turn, now), ' ', again()),
      typeof turn.cost_usd === 'number' ? spent : null,
    ]
  if (turn.state === 'cancelled')
    return [
      h('p', { class: 'ask-end' }, 'Cancelled.', ' ', again()),
      typeof turn.cost_usd === 'number' ? spent : null,
    ]
  const notes = (Array.isArray(turn.notes) ? turn.notes : []).map(noteWords).filter(Boolean)
  return [
    h(
      'div',
      { class: 'ask-answer' },
      owl('idle', { size: 'small' }),
      h('p', { class: 'ask-a' }, answer ?? 'The answer is empty.'),
    ),
    notes.map((words) => h('p', { class: 'ask-note' }, words)),
    sourcesLine(doc, turn),
    spent,
  ]
}

/** The transcript's rows, oldest first, each with a stable key: the earlier button, day dividers and questions. */
export function askRows(doc, now, state) {
  if (!state.loaded)
    return state.pollError === null
      ? [h('p', { class: 'quiet', 'data-key': 'ask-loading' }, 'Reading the conversation.')]
      : []
  const rows = []
  if (state.more && state.turns.length > 0)
    rows.push(
      h(
        'div',
        { class: 'ask-earlier', 'data-key': 'ask-earlier-row' },
        askButton('earlier', 'ask-earlier', 'Show earlier questions'),
      ),
    )
  const today = absoluteDate(new Date(now).toISOString())
  let day = null
  for (const turn of state.turns) {
    const date = absoluteDate(turn.asked_at)
    if (date !== '' && date !== day) {
      day = date
      rows.push(
        h(
          'p',
          { class: 'ask-day', 'data-key': `ask-day-${turn.id}` },
          date === today ? 'Today' : date,
        ),
      )
    }
    const door = DOORS[turn.asked_from]
    const other =
      typeof turn.head_sha === 'string' &&
      typeof doc.detail?.headSha === 'string' &&
      turn.head_sha !== doc.detail.headSha
        ? `about commit ${turn.head_sha.slice(0, 7)}`
        : null
    const about = [door, other].filter(Boolean).join(', ')
    rows.push(
      h(
        'div',
        // focusable, so the keyboard can be put on a question just loaded
        { class: 'ask-turn', tabindex: '-1', 'data-key': `ask-turn-${turn.id}` },
        h(
          'p',
          { class: 'ask-q' },
          h('span', { class: 'sr' }, 'Question: '),
          turn.question,
          about === '' ? null : h('span', { class: 'ask-door' }, ` (${about})`),
        ),
        turnBody(doc, turn, now, state.pollError !== null, state.cancelling === turn.id),
      ),
    )
  }
  return rows
}

/** What the box says once the typed question is too long; null while it fits. */
export function overWords(draft) {
  const over = charCount(draft) - ASK_MAX_CHARS
  return over > 0 ? `The question is ${over} characters over the limit of ${ASK_MAX_CHARS}.` : null
}

/**
 * The lines under the input: a failed read and a refusal, then the length and what asking costs. The first two are new
 * nodes in a live region, so each is read out once; the length changes with every key, so the page says it once itself.
 */
export function askStatus(state) {
  const over = overWords(state.draft)
  return [
    h(
      'div',
      { class: 'ask-problems', 'aria-live': 'polite', 'data-key': 'ask-problems' },
      state.pollError === null
        ? null
        : h(
            'p',
            { class: 'ask-problem', 'data-key': 'ask-unread' },
            `${state.pollError} `,
            askButton('retry', 'ask-retry', 'Retry'),
          ),
      state.refusal === null
        ? null
        : h('p', { class: 'ask-problem', 'data-key': 'ask-refusal' }, state.refusal),
    ),
    over === null ? null : h('p', { class: 'ask-problem', 'data-key': 'ask-over' }, over),
    h('p', { class: 'ask-cost', 'data-key': 'ask-cost' }, costLine(state.turns)),
  ].filter(Boolean)
}

export function askStarters(state) {
  return state.loaded && state.turns.length === 0
    ? [
        h('p', { class: 'quiet' }, 'No questions yet. Start with one of these, then send it.'),
        ...STARTERS.map((words, i) => askButton(`starter:${i}`, `ask-starter-${i}`, words)),
      ]
    : []
}

/**
 * The tab's content. Without a review there is nothing to answer from: it says so, offers one, and has no input.
 */
export function askPanel(doc, now, state = newAskState()) {
  const reviewed = (doc.detail ?? null) !== null
  const notes = askNotices(doc).map((words) => h('p', { class: 'ask-notice' }, words))
  const log = h(
    'div',
    {
      class: 'ask-log',
      role: 'log',
      // the page announces a finished answer itself, once; a poll's redraw stays quiet
      'aria-live': 'off',
      'aria-label': 'Questions and answers',
      // it grows with the page, so it is no tab stop; it can still be given focus when a control in it goes away
      tabindex: '-1',
      'data-key': 'ask-log',
    },
    askRows(doc, now, state),
  )
  if (!reviewed) {
    const canReview = doc.story?.canReview !== false && githubUrl(doc.repo, doc.number) !== null
    return h(
      'section',
      { class: 'card ask', 'aria-label': 'Ask' },
      h(
        'p',
        { class: 'panel-text' },
        'PRowlet has not reviewed this pull request yet. A review must exist before you can ask about it. ',
        canReview
          ? actionButton('review-again', 'ask-review', { repo: doc.repo, number: doc.number })
          : null,
      ),
      notes,
      state.turns.length === 0 ? null : log,
    )
  }
  return h(
    'section',
    { class: 'card ask', 'aria-label': 'Ask' },
    h('div', { class: 'ask-notes' }, notes),
    log,
    h('div', { class: 'ask-starters' }, askStarters(state)),
    // the writing field and what is said about it stay together at the foot of the page
    h(
      'div',
      { class: 'ask-foot' },
      h(
        'div',
        { class: 'ask-box' },
        h(
          'textarea',
          {
            id: 'ask-input',
            rows: '1',
            'data-key': 'ask-input',
            'aria-label': ASK_PLACEHOLDER,
            placeholder: ASK_PLACEHOLDER,
          },
          state.draft,
        ),
        h(
          'button',
          {
            type: 'button',
            class: 'btn small pri ask-send',
            title: 'Send',
            'data-ask': 'send',
            'data-key': 'ask-send',
            'aria-disabled': canSend(state) ? 'false' : 'true',
          },
          h('span', { class: 'arrow', 'aria-hidden': 'true' }, '↑'),
          h('span', { class: 'sr' }, 'Send'),
        ),
      ),
      h('div', { class: 'ask-status' }, askStatus(state)),
    ),
  )
}

/** The findings that stood, as short lines: the worst first, as the review lists them. */
function aboutCard(doc) {
  const kept = (doc.detail?.findings ?? []).filter(
    (f) => f.kept !== false && !['folded', 'dismissed', 'set-aside'].includes(f.posted),
  )
  return card(
    { id: 'ask-about-h', title: 'What it is about' },
    kept.length === 0
      ? h('p', { class: 'panel-text quiet' }, 'No finding stood after the verifier.')
      : h(
          'ul',
          { class: 'about-list' },
          kept
            .slice(0, ABOUT_SHOWN)
            .map((f) =>
              h(
                'li',
                { class: `sev-${f.postedSeverity ?? f.severity}` },
                h('span', {}, f.title),
                typeof f.file === 'string' && f.file !== ''
                  ? h('code', {}, Number.isInteger(f.line) ? `${f.file}:${f.line}` : f.file)
                  : null,
              ),
            ),
        ),
    kept.length > ABOUT_SHOWN
      ? h(
          'p',
          { class: 'panel-text quiet' },
          `${kept.length - ABOUT_SHOWN} more on the Review tab.`,
        )
      : null,
  )
}

/** What each answered question on the page cost, as bars against the dearest; null when none has a cost. */
function costCard(turns) {
  const paid = turns.filter((t) => typeof t.cost_usd === 'number').slice(-COSTS_SHOWN)
  if (paid.length === 0) return null
  const most = Math.max(...paid.map((t) => t.cost_usd))
  return card(
    { id: 'ask-cost-h', title: 'What questions cost' },
    h(
      'ul',
      { class: 'cost-list' },
      paid.map((t) =>
        h(
          'li',
          {},
          h('span', { class: 'cut' }, t.question),
          valueBar(t.cost_usd, most, 'grey'),
          h('b', {}, dollars(t.cost_usd)),
        ),
      ),
    ),
  )
}

/** Beside the conversation: the findings it can speak of and what the questions shown here cost. Null before a review. */
export function askSide(doc, state = newAskState()) {
  if ((doc.detail ?? null) === null) return null
  return h('div', { class: 'ask-side' }, aboutCard(doc), costCard(state.turns))
}
