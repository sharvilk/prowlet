// The living owl: which of its ten states is shown, the words for each, and its drawing with the ring round it. The
// movement is owl.css. The state follows the same order as the menu bar's icon (`iconFor` in core/menubar-model.ts),
// so the window and the menu bar never give two answers.
import { h } from './render.js'

/** In the order they are explained: the word beside the owl, and what it means. */
export const OWL_STATES = {
  idle: ['Watching', 'All is well. PRowlet looks for pull requests that ask for you.'],
  needs: ['Needs you', 'Pull requests wait for you.'],
  reviewing: ['Reviewing', 'PRowlet is reading a pull request.'],
  'needs-reviewing': ['Needs you, reviewing', 'Something waits for you, and a review runs.'],
  waiting: ['Waits for Claude', 'Your Claude limit is reached. It goes on by itself.'],
  retrying: ['Trying again', 'GitHub or Claude does not answer. It keeps trying.'],
  quiet: ['Quiet hours', 'Your quiet hours. Reviews start again when they end.'],
  approved: ['Just approved', 'PRowlet approved a pull request a moment ago.'],
  paused: ['Paused', 'You paused it. Nothing runs until you resume.'],
  problem: ['Problem', 'Only you can fix this. Open Activity to see what.'],
}

export const APPROVED_SHOWN_MS = 60_000

/** The GitHub failures that only the owner can end; any other one is tried again. */
export const OWNER_FAILURES = [
  'token_unavailable',
  'account_unavailable',
  'auth',
  'account_mismatch',
]

function conditionOf(health) {
  if (!health.service.running || health.adminSwitchedOff || health.breaker !== null)
    return 'problem'
  const failure = health.lastFailure ?? null
  if (failure !== null && OWNER_FAILURES.includes(failure.kind)) return 'problem'
  if (health.paused !== null) return 'paused'
  if (health.usageLimit !== null) return 'waiting'
  const held = (health.throttle ?? null) !== null || (health.reserve ?? null) !== null
  return failure !== null || held ? 'retrying' : null
}

/** True while an approval that still stands, given under a minute before the answer was made, is among the recent items. */
function justApproved(inbox) {
  const now = Date.parse(inbox.generatedAt)
  return (inbox.recent ?? []).some((item) => {
    // only an approval that still stands carries `approvedAt`; `at` is when its notification went out
    const age = now - new Date(item.approvedAt ?? NaN).getTime()
    return age >= 0 && age < APPROVED_SHOWN_MS
  })
}

/** The owl's state for one inbox reply; `unknown` before the first one and after a failed read. */
export function owlState(inbox) {
  if (inbox === null) return 'unknown'
  const { health } = inbox
  const condition = conditionOf(health)
  if (condition === 'problem' || condition === 'paused' || condition === 'waiting') return condition
  const reviewing = health.queue.reviewing > 0
  const needs = Math.max(inbox.counts?.needsYou ?? 0, inbox.needsYou.length)
  if (needs > 0) return reviewing ? 'needs-reviewing' : 'needs'
  if (justApproved(inbox)) return 'approved'
  if (reviewing) return 'reviewing'
  if (condition === 'retrying') return 'retrying'
  return (health.quietHours ?? null) !== null ? 'quiet' : 'idle'
}

const TICKS = 60
const SIZES = { corner: 48, small: 40, side: 112, empty: 104, review: 150 }

/** The ring: sixty marks, the first `lit` of them in the state's colour. */
function ring(lit) {
  const at = (angle, radius) => [
    (104 + radius * Math.sin(angle)).toFixed(1),
    (104 - radius * Math.cos(angle)).toFixed(1),
  ]
  return Array.from({ length: TICKS }, (_, i) => {
    const angle = ((i + 0.5) * 2 * Math.PI) / TICKS
    const [x1, y1] = at(angle, 83.5)
    const [x2, y2] = at(angle, 100.5)
    return h('line', { class: i < lit ? 'tick lit' : 'tick', x1, y1, x2, y2 })
  })
}

const circle = (cls, cx, r) => h('circle', { class: cls, cx, cy: '13.4', r })
const stroke = (cls, d) => h('path', { class: cls, d })
const eyes = (name, ...children) => h('g', { class: `o-eyes ${name}` }, children)
const SHUT = 'M 3.6 12.6Q7 17.2 10.4 12.6'
const HEAD =
  'M .8 2.2 6.34 5.49A9.2 9.2 0 0 1 8.2 4.95V5.2L12 8.4l3.8-3.2V4.95a9.2 9.2 0 0 1 1.86.54L23.2 2.2V14a9 9.2 0 0 1-9 9.2H9.8A9 9.2 0 0 1 .8 14Z'

/** The face, with every pair of eyes; owl.css shows the pair the state has. */
function face() {
  return [
    h(
      'g',
      { class: 'o-waves' },
      stroke('o-wave', 'M 25.6-.6a3.6 3.6 0 0 1 1.6 3.4'),
      stroke('o-wave w2', 'M 27.2-3.2a6.6 6.6 0 0 1 3 6.6'),
    ),
    h(
      'g',
      { class: 'o-life' },
      h(
        'g',
        { class: 'o-tilt' },
        stroke('o-body', HEAD),
        h(
          'g',
          { class: 'o-blink' },
          eyes(
            'e-open',
            circle('ink', '7', '3.9'),
            circle('ink', '17', '3.9'),
            h(
              'g',
              { class: 'o-look' },
              circle('glint', '7', '1.75'),
              circle('glint', '17', '1.75'),
            ),
          ),
          eyes(
            'e-read',
            stroke('ink', 'M 3.1 12.8H10.9A3.9 3.9 0 0 1 3.1 12.8Z'),
            stroke('ink', 'M 13.1 12.8H20.9A3.9 3.9 0 0 1 13.1 12.8Z'),
            h(
              'g',
              { class: 'o-scan' },
              h('circle', { class: 'glint', cx: '7', cy: '14.7', r: '1.5' }),
              h('circle', { class: 'glint', cx: '17', cy: '14.7', r: '1.5' }),
            ),
          ),
          eyes('e-shut', stroke('lid', SHUT), stroke('lid', 'M 13.6 12.6Q17 17.2 20.4 12.6')),
          eyes(
            'e-one',
            stroke('lid', SHUT),
            h('g', { class: 'o-doze' }, circle('ink', '17', '3.9'), circle('glint', '17', '1.75')),
          ),
          eyes(
            'e-happy',
            stroke('lid', 'M 3.7 15Q7 9.6 10.3 15'),
            stroke('lid', 'M 13.7 15Q17 9.6 20.3 15'),
          ),
          eyes(
            'e-cross',
            stroke('lid', 'M 4.3 10.7 9.7 16.1M 9.7 10.7 4.3 16.1'),
            stroke('lid', 'M 14.3 10.7 19.7 16.1M 19.7 10.7 14.3 16.1'),
          ),
        ),
        stroke('ink', 'M 14.3 17.2 12 21.4 9.7 17.2Z'),
      ),
    ),
    stroke('o-moon', 'M 22.6 5.6A4.2 4.2 0 1 1 18 .2 3.4 3.4 0 0 0 22.6 5.6Z'),
  ]
}

/** How much of the ring is lit with no value given: all of it for what needs attention, else none. */
const FULL = ['needs', 'approved', 'problem']

/**
 * The owl in its ring. `value` is 0 to 1 from a real time (minutes read of an hour, the share of a wait that is left);
 * without one the ring is empty, except where the state itself fills it.
 */
export function owl(state, { size = 'corner', value = null } = {}) {
  // a name that is no state draws the quiet owl: a class no style knows would leave it without eyes
  const named = state === 'unknown' || Object.hasOwn(OWL_STATES, state) ? state : 'idle'
  const shown = named === 'unknown' ? 'idle' : named
  const share = value ?? (FULL.includes(shown) ? 1 : 0)
  const lit = Math.round(Math.max(0, Math.min(1, share)) * TICKS)
  return h(
    'span',
    { class: `owl-stage at-${SIZES[size] ? size : 'corner'} s-${named}`, 'aria-hidden': 'true' },
    h('svg', { class: 'owl-ring', viewBox: '0 0 208 208', focusable: 'false' }, ring(lit)),
    h(
      'svg',
      { class: 'owl-face', viewBox: '0 0 28.4 28.4', focusable: 'false' },
      h('g', { transform: 'translate(2.2 1.5)' }, face()),
    ),
  )
}
