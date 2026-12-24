// The key reducer: every key on every screen, and what a refresh does to the selection.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  entriesOf,
  findingEntries,
  initialState,
  reduce,
  selectedRow,
  withData,
} from '../../src/core/tui-state.js'
import type { Snapshot, Step, UiState } from '../../src/core/tui-state.js'
import {
  FINDINGS,
  NEEDS_FIRST,
  NEEDS_SECOND,
  RECENT_FIRST,
  RECENT_SECOND,
  health,
  item,
  snapshot,
  snapshotWithFindings,
} from '../tuiFixtures.js'

const press = (state: UiState, ...keys: string[]): Step => {
  let step: Step = { state }
  for (const key of keys) step = reduce(step.state, key)
  return step
}
const at = (...keys: string[]): UiState => press(initialState(snapshot()), ...keys).state

describe('posting a draft', () => {
  const DRAFT = { head: 'c'.repeat(40), reviewId: 5150 }
  const first = `${NEEDS_FIRST.repo}#${NEEDS_FIRST.number}`
  const withDraft = initialState(snapshot({ drafts: { [first]: DRAFT } }))

  it('P asks first, y posts the draft the question named, n and Esc post nothing', () => {
    const asked = reduce(withDraft, 'P')
    assert.equal(asked.action, undefined)
    assert.deepEqual(asked.state.confirm, { action: 'post-draft', item: NEEDS_FIRST, draft: DRAFT })
    const yes = reduce(asked.state, 'y')
    assert.deepEqual(yes.action, { kind: 'post-draft', item: NEEDS_FIRST, draft: DRAFT })
    assert.equal(yes.state.confirm, null)
    for (const no of ['n', 'escape']) {
      const step = reduce(asked.state, no)
      assert.equal(step.action, undefined)
      assert.equal(step.state.notice, 'cancelled')
    }
    for (const other of ['P', 'enter', 'p', 'Y']) {
      const step = reduce(asked.state, other)
      assert.equal(step.action, undefined, other)
      assert.notEqual(step.state.confirm, null, other)
    }
  })

  it('a refresh with another draft leaves the open question as it was asked', () => {
    const asked = reduce(withDraft, 'P').state
    const later = withData(asked, snapshot({ drafts: { [first]: { ...DRAFT, reviewId: 5151 } } }))
    const { action } = reduce(later, 'y')
    assert.ok(action?.kind === 'post-draft')
    assert.deepEqual(action.draft, DRAFT)
  })

  it('says so where there is no draft, and on a group header', () => {
    const none = reduce(initialState(snapshot()), 'P')
    assert.equal(none.state.confirm, null)
    assert.equal(none.state.notice, 'there is no PRowlet draft waiting on this item')
    const header = press(withDraft, 'up', 'P')
    assert.equal(header.state.confirm, null)
    assert.equal(header.state.notice, 'choose a pull request first')
  })

  it('p still pauses: the two keys are not the same', () => {
    assert.equal(reduce(withDraft, 'p').action?.kind, 'pause')
  })
})

describe('moving', () => {
  it('moves the selection with arrows and j/k, and stops at both ends', () => {
    assert.equal(selectedRow(at())?.item.id, 42)
    assert.equal(selectedRow(at('down'))?.item.id, 43)
    assert.equal(selectedRow(at('j', 'j'))?.item.id, 40)
    assert.equal(selectedRow(at('down', 'down', 'down', 'down', 'down', 'down'))?.item.id, 39)
    assert.equal(selectedRow(at('up')), undefined, 'the group header is above the first item')
    assert.equal(at('up').cursor, 0)
    assert.equal(selectedRow(at('j', 'k'))?.item.id, 42)
  })

  it('pages the selection', () => {
    assert.equal(selectedRow(at('pagedown'))?.item.id, 39)
    assert.equal(at('pagedown', 'pageup').cursor, 0)
  })

  it('has nothing to select on an empty inbox, and Enter does nothing there', () => {
    const empty = initialState(snapshot({ needsYou: [], recent: [] }))
    assert.equal(selectedRow(empty), undefined)
    assert.equal(reduce(empty, 'enter').state.screen, 'inbox')
    assert.equal(reduce(empty, 'down').state.cursor, 0)
  })
})

describe('screens', () => {
  it('Enter opens the detail of the selected item and Esc or Backspace goes back', () => {
    const detail = at('j', 'enter')
    assert.equal(detail.screen, 'detail')
    assert.equal(selectedRow(detail)?.item.id, 43)
    assert.equal(reduce(detail, 'escape').state.screen, 'inbox')
    assert.equal(reduce(detail, 'backspace').state.screen, 'inbox')
  })

  it('scrolls the detail screen instead of moving the selection', () => {
    const detail = at('enter')
    const down = reduce(detail, 'j').state
    assert.equal(down.scroll, 1)
    assert.equal(down.cursor, 1)
    assert.equal(reduce(down, 'k').state.scroll, 0)
    assert.equal(reduce(detail, 'up').state.scroll, 0)
  })

  it('a opens the activity screen, which scrolls and goes back', () => {
    const activity = at('a')
    assert.equal(activity.screen, 'activity')
    assert.equal(reduce(activity, 'j').state.scroll, 1)
    assert.equal(reduce(reduce(activity, 'j').state, 'j').state.scroll, 2)
    assert.equal(reduce(reduce(activity, 'j').state, 'down').state.scroll, 2)
    assert.equal(reduce(activity, 'escape').state.screen, 'inbox')
  })

  it('? shows the help from any screen and Esc or ? returns to where it came from', () => {
    for (const keys of [[], ['enter'], ['a']] as string[][]) {
      const before = at(...keys)
      const help = reduce(before, '?').state
      assert.equal(help.screen, 'help')
      assert.equal(reduce(help, 'escape').state.screen, before.screen)
      assert.equal(reduce(help, 'backspace').state.screen, before.screen)
      assert.equal(reduce(help, '?').state.screen, before.screen)
    }
  })

  it('page down and page up scroll the help screen by ten', () => {
    const help = at('?')
    const down = reduce(help, 'pagedown').state
    assert.equal(down.scroll, 10)
    assert.equal(reduce(down, 'pageup').state.scroll, 0)
  })

  it('ignores the item keys on the help screen', () => {
    const help = at('?')
    for (const key of ['d', 'R', 'c', 'enter', 'a']) {
      const step = reduce(help, key)
      assert.equal(step.action, undefined, key)
      assert.equal(step.state.screen, 'help', key)
    }
  })

  it('scrolls the help screen', () => {
    const help = at('?')
    assert.equal(reduce(help, 'j').state.scroll, 1)
    assert.equal(reduce(reduce(help, 'down').state, 'up').state.scroll, 0)
    assert.equal(reduce(help, 'k').state.scroll, 0)
  })

  it('Esc on the inbox does nothing', () => {
    assert.equal(reduce(at(), 'escape').state.screen, 'inbox')
  })
})

describe('quitting and refreshing', () => {
  it('q quits with 0 and Ctrl-C with 130, from any screen', () => {
    for (const keys of [[], ['enter'], ['a'], ['?']] as string[][]) {
      assert.deepEqual(reduce(at(...keys), 'q').action, { kind: 'quit', code: 0 })
      assert.deepEqual(reduce(at(...keys), 'ctrl-c').action, { kind: 'quit', code: 130 })
    }
  })

  it('Ctrl-C quits even while a question waits for y or n', () => {
    const asking = at('d')
    assert.notEqual(asking.confirm, null)
    assert.deepEqual(reduce(asking, 'ctrl-c').action, { kind: 'quit', code: 130 })
  })

  it('r asks for a refresh', () => {
    assert.deepEqual(reduce(at(), 'r').action, { kind: 'refresh' })
    assert.deepEqual(reduce(at('a'), 'r').action, { kind: 'refresh' })
  })
})

describe('dismiss (d)', () => {
  it('asks first, and y runs it for the selected item', () => {
    const asking = reduce(at('j'), 'd')
    assert.equal(asking.action, undefined)
    assert.deepEqual(asking.state.confirm, { action: 'dismiss', item: NEEDS_SECOND })
    const done = reduce(asking.state, 'y')
    assert.deepEqual(done.action, { kind: 'dismiss', item: NEEDS_SECOND })
    assert.equal(done.state.confirm, null)
  })

  it('n and Esc cancel; other keys leave the question open', () => {
    const asking = reduce(at(), 'd').state
    for (const key of ['n', 'escape']) {
      const step = reduce(asking, key)
      assert.equal(step.action, undefined)
      assert.equal(step.state.confirm, null)
      assert.equal(step.state.notice, 'cancelled')
    }
    for (const key of ['j', 'q', 'd', 'enter', 'Y']) {
      const step = reduce(asking, key)
      assert.equal(step.action, undefined, key)
      assert.notEqual(step.state.confirm, null, key)
    }
  })

  it('works from the detail screen too', () => {
    assert.notEqual(reduce(at('enter'), 'd').state.confirm, null)
  })

  it('only dismisses an item that needs you', () => {
    const step = reduce(at('j', 'j'), 'd')
    assert.equal(step.state.confirm, null)
    assert.match(step.state.notice ?? '', /only an item that needs you/)
  })

  it('does not dismiss a notice about PRowlet itself', () => {
    const notice = item({
      id: 50,
      kind: 'needs_you',
      repo: null,
      number: null,
      url: null,
      title: 'Reviews are failing',
    })
    const step = reduce(initialState(snapshot({ needsYou: [notice], recent: [] })), 'd')
    assert.equal(step.state.confirm, null)
    assert.match(step.state.notice ?? '', /about PRowlet itself/)
  })

  it('does nothing on the activity screen', () => {
    assert.equal(reduce(at('a'), 'd').state.confirm, null)
  })
})

describe('item keys on a group header', () => {
  it('say to choose a pull request first, and act on nothing', () => {
    const onHeader = press(initialState(snapshot()), 'k').state
    assert.equal(selectedRow(onHeader), undefined, 'control: the cursor is on the header')
    for (const key of ['d', 'R', 'c', 'o']) {
      const step = reduce(onHeader, key)
      assert.equal(step.action, undefined, key)
      assert.equal(step.state.confirm, null, key)
      assert.equal(step.state.notice, 'choose a pull request first', key)
    }
  })
})

describe('review again (R)', () => {
  it('asks first, and y runs it', () => {
    const asking = reduce(at(), 'R')
    assert.deepEqual(asking.state.confirm, { action: 'review', item: NEEDS_FIRST })
    assert.deepEqual(reduce(asking.state, 'y').action, { kind: 'review', item: NEEDS_FIRST })
    assert.equal(reduce(asking.state, 'n').action, undefined)
  })

  it('works on a recent item', () => {
    const asking = reduce(at('j', 'j'), 'R')
    assert.deepEqual(asking.state.confirm, { action: 'review', item: RECENT_FIRST })
  })

  it('has nothing to review for a notice about PRowlet itself', () => {
    const notice = item({ id: 50, repo: null, number: null, url: null })
    const step = reduce(initialState(snapshot({ needsYou: [notice], recent: [] })), 'R')
    assert.equal(step.state.confirm, null)
    assert.match(step.state.notice ?? '', /no pull request/)
  })
})

describe('pause (p)', () => {
  it('pauses when running and resumes when paused', () => {
    assert.deepEqual(reduce(at(), 'p').action, { kind: 'pause' })
    const paused = initialState(snapshot({ health: health({ paused: { by: 'you', since: 1 } }) }))
    assert.deepEqual(reduce(paused, 'p').action, { kind: 'resume' })
    const byProwlet = initialState(
      snapshot({ health: health({ paused: { by: 'prowlet', since: 1 } }) }),
    )
    assert.deepEqual(reduce(byProwlet, 'p').action, { kind: 'resume' })
  })
})

describe('link keys (c and o)', () => {
  it('c copies the selected link', () => {
    assert.deepEqual(reduce(at('j'), 'c').action, {
      kind: 'copy',
      url: 'https://github.com/acme/api/pull/9',
    })
    assert.deepEqual(reduce(at('enter'), 'c').action, {
      kind: 'copy',
      url: 'https://github.com/acme/api/pull/412',
    })
  })

  it('o asks to open the link', () => {
    const step = reduce(at(), 'o')
    assert.deepEqual(step.action, {
      kind: 'open',
      url: 'https://github.com/acme/api/pull/412',
    })
  })

  it('says so when the item has no link', () => {
    const notice = item({ id: 50, repo: null, number: null, url: null })
    const state = initialState(snapshot({ needsYou: [notice], recent: [] }))
    for (const key of ['c', 'o']) {
      const step = reduce(state, key)
      assert.equal(step.action, undefined)
      assert.match(step.state.notice ?? '', /no link/)
    }
  })
})

describe('unknown keys and notices', () => {
  it('ignore an unknown key and clear the previous notice', () => {
    const bare = item({ id: 50, repo: null, number: null, url: null })
    const noticed = reduce(initialState(snapshot({ needsYou: [bare], recent: [] })), 'o').state
    assert.match(noticed.notice ?? '', /no link/)
    const step = reduce(noticed, 'x')
    assert.equal(step.action, undefined)
    assert.equal(step.state.notice, null)
    assert.equal(step.state.cursor, 1)
  })
})

describe('new data', () => {
  it('keeps the selection on the same item when the list reorders', () => {
    const selected = at('j')
    assert.equal(selectedRow(selected)?.item.id, 43)
    const next = withData(
      selected,
      snapshot({ needsYou: [item({ id: 99, number: 99 }), NEEDS_FIRST, NEEDS_SECOND] }),
    )
    assert.equal(selectedRow(next)?.item.id, 43)
    assert.equal(next.cursor, 2)
  })

  it('opens a group that was not in the previous snapshot and leaves the folded ones folded', () => {
    const folded = press(initialState(snapshot()), 'k', 'enter').state
    assert.deepEqual(folded.open, [])
    const blocker = item({
      id: 90,
      number: 90,
      kind: 'draft_ready',
      why: null,
      counts: { blocker: 1 },
    })
    const next = withData(folded, snapshot({ needsYou: [blocker, NEEDS_FIRST, NEEDS_SECOND] }))
    assert.deepEqual(next.open, ['blockers'])
    assert.equal(
      entriesOf(next.snapshot, next.open).filter(
        (e) => e.kind === 'row' && e.row.section === 'needs',
      ).length,
      1,
      'the new group lists its item, the folded one does not',
    )
  })

  it('forgets a group that vanished, so one that empties and returns comes back open', () => {
    const blocker = item({
      id: 90,
      number: 90,
      kind: 'draft_ready',
      why: null,
      counts: { blocker: 1 },
    })
    const both = snapshot({ needsYou: [blocker, NEEDS_FIRST, NEEDS_SECOND] })
    const open = initialState(both)
    assert.deepEqual(open.open, ['blockers', 'majors'])
    const folded = press(open, 'k', 'enter').state
    assert.deepEqual(folded.open, ['majors'], 'control: the blockers group is folded')
    const gone = withData(folded, snapshot({ needsYou: [NEEDS_FIRST, NEEDS_SECOND] }))
    assert.deepEqual(gone.open, ['majors'])
    const back = withData(gone, both)
    assert.deepEqual(back.open, ['blockers', 'majors'])
  })

  it('clamps the selection when the list shrinks, and closes a detail whose item is gone', () => {
    const detail = at('j', 'enter')
    const next = withData(detail, snapshot({ needsYou: [NEEDS_FIRST], recent: [RECENT_SECOND] }))
    assert.equal(next.screen, 'inbox')
    assert.equal(selectedRow(next)?.item.id, 39)
    assert.match(next.notice ?? '', /no longer on the list/)
  })

  it("keeps a command's answer when its item left the list while the detail was open", () => {
    const answered = {
      ...at('j', 'enter'),
      notice: 'dismissed acme/auth#31 from your inbox on this Mac only',
    }
    const next = withData(
      answered,
      snapshot({ needsYou: [NEEDS_FIRST], recent: [RECENT_SECOND] }),
      true,
    )
    assert.equal(next.screen, 'inbox', 'the detail still closes')
    assert.equal(next.notice, 'dismissed acme/auth#31 from your inbox on this Mac only')
  })

  it('sends Esc from help to the inbox when the detail it was opened over lost its item', () => {
    const help = at('j', 'enter', '?')
    const next = withData(help, snapshot({ needsYou: [NEEDS_FIRST], recent: [RECENT_SECOND] }))
    assert.equal(next.screen, 'help')
    assert.match(next.notice ?? '', /no longer on the list/)
    const back = reduce(next, 'escape').state
    assert.equal(back.screen, 'inbox')
  })

  it('keeps Esc from help on the detail while its item is still there', () => {
    const next = withData(at('j', 'enter', '?'), snapshot({ recent: [RECENT_SECOND] }))
    assert.equal(reduce(next, 'escape').state.screen, 'detail')
  })

  it('closes a question about an item that is gone', () => {
    const asking = reduce(at('j'), 'd').state
    const next = withData(asking, snapshot({ needsYou: [NEEDS_FIRST], recent: [] }))
    assert.equal(next.confirm, null)
  })

  it('leaves an open detail alone while its item is still there', () => {
    const next = withData(at('enter'), snapshot({ recent: [RECENT_SECOND] }))
    assert.equal(next.screen, 'detail')
  })
})

describe('the finding keys of the detail screen', () => {
  const detail = (): UiState => press(initialState(snapshotWithFindings()), 'enter').state

  it('[ and ] choose a finding over the holding ones then the gone dismissals, and stop at both ends', () => {
    assert.equal(detail().findingCursor, 0)
    assert.equal(press(detail(), ']').state.findingCursor, 1)
    assert.equal(press(detail(), ']', ']', ']', ']').state.findingCursor, 2)
    assert.equal(press(detail(), '[').state.findingCursor, 0)
  })

  it('x on a holding finding opens the reason; typing, Backspace and Esc work on it, and no typed key is a command', () => {
    const asking = press(detail(), 'x').state
    assert.deepEqual(asking.reasonInput, {
      repo: 'acme/api',
      number: 412,
      id: 'F1',
      title: 'The loop skips the last row',
      head: FINDINGS.head,
      ref: FINDINGS.holding[0]?.ref,
      siblings: [],
      text: '',
    })
    const typed = press(asking, 'q', 'd', ' ', 'o', 'k', 'x').state
    assert.equal(typed.reasonInput?.text, 'qd okx', 'q, d and x are text, not commands')
    assert.equal(press(typed, 'backspace').state.reasonInput?.text, 'qd ok')
    const cancelled = press(typed, 'escape').state
    assert.equal(cancelled.reasonInput, null)
    assert.equal(cancelled.notice, 'cancelled')
    assert.equal(
      press(typed, 'up', 'pagedown').state.reasonInput?.text,
      'qd okx',
      'named keys are not text',
    )
  })

  it('Enter with no text asks again; with text it asks y/n, and y gives the action with the cleaned reason', () => {
    const asking = press(detail(), 'x').state
    const blank = press(asking, 'enter')
    assert.equal(blank.state.reasonInput?.text, '')
    assert.match(blank.state.notice ?? '', /a reason is needed/)
    const confirmed = press(
      asking,
      ' ',
      'b',
      'y',
      ' ',
      'd',
      'e',
      's',
      'i',
      'g',
      'n',
      ' ',
      'enter',
    ).state
    assert.equal(confirmed.reasonInput, null)
    assert.equal(confirmed.confirm?.action, 'dismiss-finding')
    const yes = reduce(confirmed, 'y')
    assert.deepEqual(yes.action, {
      kind: 'dismiss-finding',
      target: {
        repo: 'acme/api',
        number: 412,
        id: 'F1',
        title: 'The loop skips the last row',
        head: FINDINGS.head,
        ref: FINDINGS.holding[0]?.ref,
        siblings: [],
      },
      reason: 'by design',
    })
    assert.equal(yes.state.confirm, null)
    assert.equal(reduce(confirmed, 'n').action, undefined)
    assert.equal(reduce(confirmed, 'escape').state.notice, 'cancelled')
  })

  it('stops the reason at its cap', () => {
    const asking = press(detail(), 'x').state
    const long = press(asking, ...'a'.repeat(400)).state
    assert.equal([...(long.reasonInput?.text ?? '')].length, 300)
  })

  it('x on a dismissed finding says so and does not ask; u undoes after y/n; u on one that is not dismissed says so', () => {
    const second = press(detail(), ']').state
    assert.match(press(second, 'x').state.notice ?? '', /F2 is already dismissed/)
    assert.equal(press(second, 'x').state.reasonInput, null)
    const undo = press(second, 'u').state
    assert.equal(undo.confirm?.action, 'undismiss-finding')
    assert.deepEqual(reduce(undo, 'y').action, {
      kind: 'undismiss-finding',
      target: {
        repo: 'acme/api',
        number: 412,
        id: 'F2',
        title: 'The retry charges twice',
        head: FINDINGS.head,
        ref: FINDINGS.holding[1]?.ref,
        siblings: [],
      },
    })
    assert.match(press(detail(), 'u').state.notice ?? '', /F1 is not dismissed/)
  })

  it('a dismissal that is gone from the newest review can be undone but not dismissed again', () => {
    const gone = press(detail(), ']', ']').state
    assert.equal(press(gone, 'x').state.reasonInput, null)
    assert.equal(press(gone, 'u').state.confirm?.action, 'undismiss-finding')
  })

  it('does nothing on the inbox and the activity screens, and says so on a pull request with no findings', () => {
    const inbox = initialState(snapshotWithFindings())
    for (const key of ['x', 'u', '[', ']'])
      assert.deepEqual(reduce(inbox, key).state, { ...inbox, notice: null })
    const none = press(initialState(snapshot()), 'enter', 'x').state
    assert.equal(none.reasonInput, null)
    assert.match(none.notice ?? '', /no finding to choose/)
  })

  it('Ctrl-C while a reason is being typed quits with 130, and while a question is open too', () => {
    const asking = press(detail(), 'x', 'a').state
    assert.deepEqual(reduce(asking, 'ctrl-c').action, { kind: 'quit', code: 130 })
    const confirming = press(asking, 'enter').state
    assert.ok(confirming.confirm !== null)
    assert.deepEqual(reduce(confirming, 'ctrl-c').action, { kind: 'quit', code: 130 })
  })

  it('a refresh that moves the record to another head closes the reason and the question: the findings are not the ones the owner saw', () => {
    const moved = (): Snapshot => {
      const next = snapshotWithFindings()
      const view = next.pulls['acme/api#412']
      assert.ok(view?.findings)
      view.findings = { ...view.findings, head: 'f'.repeat(40) }
      return next
    }
    const asking = press(detail(), 'x', 'a').state
    const reasonClosed = withData(asking, moved())
    assert.equal(reasonClosed.reasonInput, null)
    assert.match(reasonClosed.notice ?? '', /the findings changed/)
    const confirming = press(asking, 'enter').state
    const questionClosed = withData(confirming, moved())
    assert.equal(questionClosed.confirm, null)
    const same = withData(confirming, snapshotWithFindings())
    assert.ok(same.confirm !== null, 'the same head keeps the question')
    const typing = withData(asking, snapshotWithFindings())
    assert.ok(typing.reasonInput !== null, 'the same head keeps the reason')
  })

  it('a refresh that removes the item closes the reason and the question; one that shrinks the list keeps the cursor inside it', () => {
    const asking = press(detail(), 'x').state
    const refreshed = withData(asking, snapshot({ needsYou: [], recent: [] }))
    assert.equal(refreshed.reasonInput, null)
    const far = press(detail(), ']', ']').state
    const shrunk = withData(far, snapshot())
    assert.equal(shrunk.findingCursor, 0)
  })
})

describe('the finding keys from a grouped inbox', () => {
  // the second item of the group: the cursor passes the first item to reach it
  const second = (): UiState => {
    const base = snapshotWithFindings('acme/api#9')
    const [first, ...rest] = FINDINGS.holding
    assert.ok(first)
    const findings = { ...FINDINGS, holding: [{ ...first, siblings: ['F2'] }, ...rest] }
    const pull = base.pulls['acme/api#9']
    assert.ok(pull)
    const snap = { ...base, pulls: { ...base.pulls, 'acme/api#9': { ...pull, findings } } }
    return press(initialState(snap), 'down', 'enter').state
  }

  it('dismisses a finding of a pull request opened from a row inside a group, sending its head and ref', () => {
    const opened = second()
    assert.equal(opened.screen, 'detail')
    assert.equal(selectedRow(opened)?.item.id, 43)
    assert.deepEqual(
      findingEntries(opened).map((f) => f.id),
      ['F1', 'F2', 'D1'],
    )
    const asking = press(opened, 'x').state
    assert.equal(asking.reasonInput?.number, 9)
    const confirmed = press(asking, ...'by design'.split(''), 'enter').state
    assert.deepEqual(confirmed.confirm, {
      action: 'dismiss-finding',
      reason: 'by design',
      repo: 'acme/api',
      number: 9,
      id: 'F1',
      title: 'The loop skips the last row',
      head: FINDINGS.head,
      ref: FINDINGS.holding[0]?.ref,
      siblings: ['F2'],
    })
    assert.deepEqual(reduce(confirmed, 'y').action, {
      kind: 'dismiss-finding',
      target: {
        repo: 'acme/api',
        number: 9,
        id: 'F1',
        title: 'The loop skips the last row',
        head: FINDINGS.head,
        ref: FINDINGS.holding[0]?.ref,
        siblings: ['F2'],
      },
      reason: 'by design',
    })
  })

  it('starts at the first finding each time a detail is opened', () => {
    const moved = press(second(), ']', ']').state
    assert.equal(moved.findingCursor, 2)
    const again = press(moved, 'escape', 'k', 'j', 'enter').state
    assert.equal(again.screen, 'detail')
    assert.equal(again.findingCursor, 0)
  })

  it('offers no finding on a group header: it selects no pull request', () => {
    const header = press(initialState(snapshotWithFindings()), 'up').state
    assert.equal(selectedRow(header), undefined)
    assert.deepEqual(findingEntries(header), [])
    for (const key of ['x', 'u', '[', ']']) {
      const step = press(header, key)
      assert.equal(step.state.reasonInput, null)
      assert.equal(step.state.confirm, null)
      assert.equal(step.action, undefined)
      assert.equal(step.state.findingCursor, 0)
    }
    assert.equal(
      press(header, 'enter').state.screen,
      'inbox',
      'Enter on a header folds it, it opens no detail',
    )
  })
})
