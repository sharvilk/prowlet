// Which notices of your own pull request wait on you, what each dialog says a review of it does on GitHub, and the
// short tag of its row.

import assert from 'node:assert/strict'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'

import { OWN_IDLE_SUMMARIES } from '../../src/core/ownWords.js'
import { OWN_WAITS_WORDS } from '../../src/core/stateWords.js'
import { inboxDocument, readInbox } from '../../src/core/views.js'
import { openWatchStore } from '../../src/ports/watch-store.js'
import { OWNER } from '../fixtures/github.js'

const WINDOW = join(import.meta.dirname, '..', '..', '..', 'src', 'window')
// the window's files are plain JavaScript with no types
/* eslint-disable @typescript-eslint/no-explicit-any */
const load = (name: string): Promise<any> => import(pathToFileURL(join(WINDOW, name)).href)

describe('a notice that only says nothing was posted', () => {
  it('is not waiting, not reminded and not counted as left to you', async () => {
    const store = await openWatchStore(':memory:')
    try {
      store.patchState({ login: OWNER, teamIds: [] })
      const notice = (number: number, summary: string): void => {
        const id = store.raiseNotification({
          kind: 'needs_you',
          jobId: null,
          repo: 'acme/api',
          number,
          headSha: 'a'.repeat(40),
          title: `change ${number}`,
          summary,
          counts: null,
          reviewId: null,
          condition: null,
          episode: null,
          dry: false,
          createdAt: 1000,
        })
        assert.ok(id !== null)
        store.markSent(id, 1000)
      }
      OWN_IDLE_SUMMARIES.forEach((said, i) => notice(100 + i, said))
      notice(1, 'Fix before merging: 1 finding.')
      const inbox = readInbox(store, { held: false }, 'UTC', 2000)
      assert.deepEqual(
        inbox.needsYou.map((i) => i.number),
        [1],
      )
      assert.equal(inbox.home.endedToday.yourCall, 1)
      assert.equal(inbox.home.doneToday.yourCall, 1)
      assert.deepEqual(
        store.listWaiting(2000).map((n) => n.number),
        [1],
      )
      assert.ok(inboxDocument(inbox))
    } finally {
      store.close()
    }
  })
})

describe('the dialogs say what a review of your own does on GitHub', () => {
  const action = { repo: 'acme/api', number: 7, id: 'F1', head: 'a'.repeat(40), ref: 'r' }
  const doc = (mode?: string) => ({
    repo: 'acme/api',
    number: 7,
    ...(mode === undefined ? {} : { own: mode }),
    story: { sameStop: null },
    findings: { holding: [], gone: [] },
    detail: null,
  })
  const text = async (kind: string, on: unknown, over: object = {}): Promise<string> =>
    (await load('render.js')).confirmView({ ...action, kind, ...over }, on, 0).text as string

  it('review again: a Comment under "post", nothing under "private", neutral where unknown', async () => {
    assert.match(
      await text('review-again', doc('post')),
      /review of the latest commit and posts it as a Comment\. At an unchanged commit/,
    )
    assert.match(
      await text('review-again', doc('private')),
      /review of the latest commit\. Nothing goes to GitHub\./,
    )
    assert.equal(
      await text('review-again', null),
      "Review acme/api#7 again? It costs one review of the latest commit, and what it finds goes where that repository's settings say.",
    )
    assert.equal(
      await text('review-again', null, { own: 'post' }),
      'Review acme/api#7 again? It costs one review of the latest commit and posts it as a Comment.',
    )
    assert.equal(
      await text('review-again', null, { own: 'private' }),
      'Review acme/api#7 again? It costs one review of the latest commit. Nothing goes to GitHub.',
    )
  })

  for (const mode of ['post', 'private']) {
    it(`dismissing and undoing under "${mode}" speak of no queued review`, async () => {
      const render = await load('render.js')
      const dialog = (kind: string) => render.confirmView({ ...action, kind }, doc(mode), 0)
      const dismiss = dialog('dismiss-finding')
      assert.match(dismiss.text, /The next review leaves it out\. Nothing changes on GitHub\.$/)
      const undo = dialog('undismiss-finding')
      assert.match(undo.text, /The next review can list it again\. Nothing changes on GitHub\.$/)
      assert.doesNotMatch(JSON.stringify([dismiss, undo]), /queue|costs/i)
    })
  }

  it('the row’s button carries it to the dialog', async () => {
    const render = await load('render.js')
    const data = { action: 'review-again', repo: 'acme/api', number: '7', own: 'post' }
    assert.equal(render.parseAction(data).own, 'post')
    assert.equal(render.parseAction({ ...data, own: 'anything' }).own, undefined)
    const [button] = render.pullActions(
      'acme/api',
      7,
      { review: 'r', dismiss: 'd' },
      { dismiss: false, own: 'private' },
    )
    assert.equal(button.attrs['data-own'], 'private')
    // and it is still there on the element the page builds, which keeps only the attributes it knows
    const kept = new Map<string, string>()
    const doc = {
      createTextNode: (text: string) => text,
      createElement: () => ({
        setAttribute: (name: string, value: string) => kept.set(name, value),
        appendChild: () => undefined,
      }),
    }
    render.toDom(doc, button)
    assert.equal(kept.get('data-own'), 'private')
  })

  it('the window and the engine word the wait alike', async () => {
    assert.equal((await load('render.js')).OWN_WAITS_WORDS, OWN_WAITS_WORDS)
  })
})

describe('the narrow and the short', () => {
  it('a row’s tag is short, green only when nothing was found', async () => {
    const source = await load('home.js')
    const tag = (why: string | null) => source.ownTag({ kind: 'no_findings', why })
    assert.equal(tag('No findings').children[0], 'Not posted · no findings')
    assert.match(tag('No findings').attrs.class, /t-ok/)
    assert.equal(tag('1 finding').children[0], 'Not posted · 1 finding')
    assert.match(tag('1 finding').attrs.class, /t-neu/)
  })
})
