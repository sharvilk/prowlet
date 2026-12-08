// The window's page functions, run from node: text from outside is only ever text, links are only the ones the page
// builds, words stand for glyphs, and the page's own source holds no way to write markup.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { before, describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'

const FOLDER = join(import.meta.dirname, '..', '..', '..', 'src', 'window')

type Node = { tag: string; attrs: Record<string, unknown>; children: (Node | string)[] }
type Fake = { name: string; attrs: Record<string, string>; kids: (Fake | string)[] }
type Doc = {
  createElement(tag: string): FakeElement
  createTextNode(text: string): string
}
type FakeElement = Fake & {
  setAttribute(name: string, value: string): void
  appendChild(child: Fake | string): void
}
type Render = {
  h(tag: string, attrs: Record<string, unknown> | null, ...children: unknown[]): Node
  toDom(doc: Doc, node: Node | string): Fake | string
  githubUrl(repo: unknown, number: unknown): string | null
  pullHref(repo: unknown, number: unknown): string | null
  durationWords(ms: number): string
  agoWords(iso: unknown, now: number): string
  absoluteTime(iso: unknown, zone?: string): string
  findingWords(counts: unknown): string | null
  homeView(inbox: unknown, now: number): Node[]
  pullView(doc: unknown, now: number): Node[]
  activityView(doc: unknown, now: number): Node[]
  usageView(doc: unknown, now: number): Node[]
  settingsView(doc: unknown): Node[]
  liveSummary(inbox: unknown): string
}

let render: Render
before(async () => {
  render = (await import(pathToFileURL(join(FOLDER, 'render.js')).href)) as Render
})

const doc: Doc = {
  createTextNode: (text) => text,
  createElement: (name) => {
    const element: FakeElement = {
      name,
      attrs: {},
      kids: [],
      setAttribute(attr, value) {
        element.attrs[attr] = value
      },
      appendChild(child) {
        element.kids.push(child)
      },
    }
    return element
  },
}

/** Every element in a built tree, and every text in it. */
function walk(node: Fake | string, elements: Fake[] = [], texts: string[] = []) {
  if (typeof node === 'string') texts.push(node)
  else {
    elements.push(node)
    for (const kid of node.kids) walk(kid, elements, texts)
  }
  return { elements, texts }
}
const build = (nodes: Node[]) => {
  const out = { elements: [] as Fake[], texts: [] as string[] }
  for (const node of nodes) {
    const part = walk(render.toDom(doc, node))
    out.elements.push(...part.elements)
    out.texts.push(...part.texts)
  }
  return out
}

const NOW = Date.parse('2026-12-07T12:00:00.000Z')
const ago = (ms: number): string => new Date(NOW - ms).toISOString()
const HOSTILE = '<img src=x onerror=alert(1)><script>alert(2)</script>"\'&'

const health = {
  service: { running: true, pid: 4 },
  lastCheckAt: ago(40_000),
  paused: null,
  adminSwitchedOff: false,
  breaker: null,
  usageLimit: null,
  throttle: null,
  reserve: null,
  interrupted: false,
  queue: { reviewing: 1, queued: 2, backlog: 0, failed: 0 },
  today: { reviews: 3, attempts: 4, outputTokens: 1200, costUsd: 1.5, partial: false },
}
const item = (over: Record<string, unknown> = {}) => ({
  id: 1,
  kind: 'draft_ready',
  repo: 'acme/api',
  number: 412,
  title: 'Add retry',
  why: 'The change touches the billing code.',
  counts: { major: 1, minor: 1 },
  at: ago(2 * 3_600_000),
  ageMs: 2 * 3_600_000,
  url: 'https://github.com/acme/api/pull/412',
  ...over,
})
const inbox = (over: Record<string, unknown> = {}) => ({
  version: 1,
  generatedAt: ago(0),
  counts: { needsYou: 1, superseded: 0 },
  truncated: false,
  needsYou: [item()],
  recent: [],
  health,
  ...over,
})

describe('outside text is text', () => {
  it('shows a hostile title, reason and repository name as text nodes, never as elements', () => {
    const view = render.homeView(
      inbox({
        needsYou: [item({ title: HOSTILE, why: HOSTILE, repo: HOSTILE, number: 5, url: null })],
        recent: [item({ id: 2, kind: 'approved', title: HOSTILE, repo: `x/${HOSTILE}` })],
      }),
      NOW,
    )
    const { elements, texts } = build(view)
    assert.ok(texts.includes(HOSTILE), 'the title is a text node')
    assert.equal(
      elements.some((e) => ['img', 'script', 'iframe', 'style'].includes(e.name)),
      false,
    )
    assert.equal(
      elements.some((e) => Object.keys(e.attrs).some((a) => a.startsWith('on') || a === 'style')),
      false,
    )
    for (const e of elements) {
      if (e.attrs['href'] !== undefined) {
        assert.match(e.attrs['href'], /^(#\/|https:\/\/github\.com\/)/)
      }
    }
  })

  it('shows hostile pull, activity, usage and settings fields as text too', () => {
    const pull = render.pullView(
      {
        repo: 'acme/api',
        number: 1,
        url: null,
        title: HOSTILE,
        jobs: [{ id: 1, state: 'done', headSha: HOSTILE, at: ago(1000) }],
        outcomes: [{ kind: 'draft', headSha: HOSTILE, at: ago(1000) }],
        notifications: [{ ...item({ why: HOSTILE }), waiting: true }],
        activity: [
          { id: 1, at: ago(1000), repo: 'acme/api', number: 1, headSha: null, detail: HOSTILE },
        ],
        truncated: false,
      },
      NOW,
    )
    const activity = render.activityView(
      {
        activity: [
          { id: 1, at: ago(1000), repo: HOSTILE, number: 1, headSha: null, detail: HOSTILE },
        ],
      },
      NOW,
    )
    const usage = render.usageView(
      {
        windowDays: 30,
        totals: { today: t(), last7Days: t(), last30Days: t() },
        attempts: [
          { at: ago(1000), repo: HOSTILE, number: 2, attempt: 1, outcome: 'done', totals: t() },
        ],
      },
      NOW,
    )
    const settings = render.settingsView({
      account: HOSTILE,
      watch: {
        allow: 'list',
        safetyNetMinutes: 5,
        repos: [{ pattern: HOSTILE, teams: null, approve: true, publish: 'draft' }],
        skipLabels: [HOSTILE],
        skipAuthors: [HOSTILE],
      },
      schedule: {
        timeZone: HOSTILE,
        dailyCap: null,
        quietHours: null,
        waitForInteractive: false,
        whenInteractiveUnknown: 'run',
        reviewBudgetUsd: null,
        reviewModel: HOSTILE,
      },
      notify: { macos: true, webhook: false },
      clonesMaxGib: null,
      windowPort: 47615,
      other: [HOSTILE],
    })
    for (const view of [pull, activity, usage, settings]) {
      const { elements, texts } = build(view)
      assert.ok(
        texts.some((x) => x.includes('<img')),
        'the hostile text is on the page as text',
      )
      assert.equal(
        elements.some((e) => ['img', 'script', 'iframe'].includes(e.name)),
        false,
      )
    }
  })

  it('drops an attribute that is not on the fixed list, a link that is not ours, and an unknown target', () => {
    const node = render.h('a', {
      href: 'javascript:alert(1)',
      onclick: 'alert(1)',
      style: 'color:red',
      target: '_top',
      class: 'ok',
    })
    const element = render.toDom(doc, node) as Fake
    assert.deepEqual(element.attrs, { class: 'ok' })
    for (const href of [
      'https://evil.example/',
      'http://github.com/a/b/pull/1',
      '//evil',
      'data:text/html,x',
      'https://github.com/a/b/issues/1',
      'https://github.com/a/b/pull/0',
    ]) {
      const dropped = render.toDom(doc, render.h('a', { href })) as Fake
      assert.equal(dropped.attrs['href'], undefined, href)
    }
    for (const href of ['#/', '#/pull/acme/api/7', 'https://github.com/acme/api/pull/7']) {
      const kept = render.toDom(doc, render.h('a', { href })) as Fake
      assert.equal(kept.attrs['href'], href)
    }
  })

  it('opens GitHub in a new window without giving the opener or the referrer', () => {
    const element = render.toDom(
      doc,
      render.h('a', { href: 'https://github.com/acme/api/pull/7', target: '_blank' }),
    ) as Fake
    assert.equal(element.attrs['target'], '_blank')
    assert.equal(element.attrs['rel'], 'noopener noreferrer')
  })

  it('has no way in its own source to write markup, run text or load another origin', () => {
    for (const name of ['render.js', 'app.js']) {
      const code = readFileSync(join(FOLDER, name), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '')
      for (const banned of [
        /innerHTML/,
        /outerHTML/,
        /insertAdjacentHTML/,
        /document\.write/,
        /\beval\s*\(/,
        /new Function/,
        /setAttribute\(\s*['"]on/,
        /createContextualFragment/,
        /DOMParser/,
        /XMLHttpRequest/,
        /\bimport\s*\(/,
        /https?:\/\/(?!github\.com)/,
      ]) {
        assert.equal(banned.test(code), false, `${name} holds ${String(banned)}`)
      }
    }
  })
})

const t = () => ({ attempts: 1, passes: 1, outputTokens: 10, costUsd: 0.1 })

describe('links', () => {
  it('builds the GitHub address from a plain repository and a positive number only', () => {
    assert.equal(render.githubUrl('acme/api', 412), 'https://github.com/acme/api/pull/412')
    for (const [repo, n] of [
      ['acme', 1],
      ['a/b/c', 1],
      ['../x', 1],
      ['a/..', 1],
      ['a b/c', 1],
      ['a/b', 0],
      ['a/b', -1],
      ['a/b', 1.5],
      ['a/b', '1'],
      [null, 1],
      ['a/b#x', 1],
      ['a/b?x=1', 1],
    ] as [unknown, unknown][]) {
      assert.equal(render.githubUrl(repo, n), null, `${String(repo)} ${String(n)}`)
    }
    assert.equal(render.pullHref('acme/api', 7), '#/pull/acme/api/7')
    assert.equal(render.pullHref('x', 7), null)
  })

  it('never uses the url a response carries: a changed one changes nothing', () => {
    const view = render.homeView(inbox({ needsYou: [item({ url: 'https://evil.example/' })] }), NOW)
    const { elements } = build(view)
    const hrefs = elements.map((e) => e.attrs['href']).filter((x) => x !== undefined)
    assert.ok(hrefs.includes('https://github.com/acme/api/pull/412'))
    assert.equal(
      hrefs.some((x) => x?.includes('evil')),
      false,
    )
  })

  it('gives a notice about PRowlet itself no links', () => {
    const view = render.homeView(
      inbox({
        needsYou: [item({ repo: null, number: null, url: null, title: 'PRowlet needs attention' })],
      }),
      NOW,
    )
    const { elements } = build(view)
    assert.equal(elements.filter((e) => e.name === 'a').length, 0)
  })
})

describe('words, not glyphs', () => {
  it('spells out kinds, findings and times', () => {
    const { texts } = build(
      render.homeView(
        inbox({
          recent: [
            item({ id: 2, kind: 'approved', counts: null }),
            item({ id: 3, kind: 'failed' }),
            item({ id: 4, kind: 'no_findings' }),
            item({ id: 5, kind: 'posted' }),
          ],
        }),
        NOW,
      ),
    )
    const all = texts.join('|')
    assert.match(all, /Draft ready · 2 findings \(1 major, 1 minor\)/)
    for (const word of [
      'Approved',
      'Review failed',
      'No findings',
      'Comment posted',
      'Waiting ',
      '2 hours ago',
    ]) {
      assert.ok(all.includes(word), word)
    }
    assert.equal(/[✓✔✗✕●○▲]/.test(all), false)
  })

  it('writes durations and times in words', () => {
    assert.equal(render.durationWords(0), 'less than a minute')
    assert.equal(render.durationWords(60_000), '1 minute')
    assert.equal(render.durationWords(59 * 60_000), '59 minutes')
    assert.equal(render.durationWords(3_600_000), '1 hour')
    assert.equal(render.durationWords(49 * 3_600_000), '2 days')
    assert.equal(render.agoWords(ago(10_000), NOW), 'just now')
    assert.equal(render.agoWords(ago(5 * 60_000), NOW), '5 minutes ago')
    assert.equal(render.agoWords('yesterday', NOW), '')
    assert.equal(render.agoWords(5, NOW), '')
    assert.equal(render.absoluteTime('2026-12-07T15:04:00.000Z', 'UTC'), 'Dec 7, 2026, 3:04 PM')
  })

  it('puts the exact time on each time element for programs, and the date beside the words in lists', () => {
    const { elements, texts } = build(
      render.activityView(
        {
          activity: [
            {
              id: 1,
              at: ago(3 * 3_600_000),
              repo: 'acme/api',
              number: 1,
              headSha: null,
              detail: 'Reviewed.',
            },
          ],
        },
        NOW,
      ),
    )
    const time = elements.find((e) => e.name === 'time')
    assert.equal(time?.attrs['datetime'], ago(3 * 3_600_000))
    assert.ok(texts.some((x) => x.startsWith('3 hours ago (')))
  })

  it('says what the findings are only for a draft, and nothing for a draft without any', () => {
    assert.equal(render.findingWords({}), null)
    assert.equal(render.findingWords(null), null)
    assert.equal(render.findingWords({ question: 1 }), '1 finding (1 question)')
  })
})

describe('the screens', () => {
  it('Home: a status strip, the waiting cards and the recent list, with headings', () => {
    const { elements, texts } = build(render.homeView(inbox(), NOW))
    assert.deepEqual(
      elements.filter((e) => e.name === 'h1' || e.name === 'h2').map((e) => e.kids[0]),
      ['Home', 'Needs you (1)', 'Recent'],
    )
    const all = texts.join('|')
    assert.ok(all.includes('Running'))
    assert.ok(all.includes('1 reviewing, 2 queued, 0 in the backlog, 0 failed'))
    assert.ok(all.includes('Today: 3 reviews, about $1.50 at API prices'))
    assert.ok(all.includes('The change touches the billing code.'))
    assert.ok(all.includes('Nothing finished in the last 24 hours.'))
    const section = elements.filter((e) => e.name === 'section')
    assert.ok(
      section.every(
        (e) => e.attrs['aria-labelledby'] !== undefined || e.attrs['aria-label'] !== undefined,
      ),
    )
  })

  it('Home: says plainly when PRowlet is stopped or paused, and what holds reviewing back', () => {
    const stopped = build(
      render.homeView(
        inbox({ needsYou: [], health: { ...health, service: { running: false, pid: null } } }),
        NOW,
      ),
    ).texts.join('|')
    assert.match(stopped, /Stopped/)
    assert.match(stopped, /isn't running/)
    assert.match(stopped, /Nothing needs you right now\./)
    const paused = build(
      render.homeView(
        inbox({
          health: { ...health, paused: { by: 'you', since: null }, adminSwitchedOff: true },
        }),
        NOW,
      ),
    ).texts.join('|')
    assert.match(paused, /Paused/)
    assert.match(paused, /You paused reviewing\./)
    assert.match(paused, /administrator switched Claude off/)
  })

  it('Pull request: the reason, the reviews, what PRowlet did and the history', () => {
    const { texts, elements } = build(
      render.pullView(
        {
          repo: 'acme/api',
          number: 412,
          url: null,
          title: 'Add retry',
          jobs: [{ id: 1, state: 'done', headSha: 'abcdef0123456789', at: ago(3_600_000) }],
          outcomes: [{ kind: 'draft', headSha: 'abcdef0123456789', at: ago(3_500_000) }],
          notifications: [{ ...item(), waiting: true }],
          activity: [
            {
              id: 1,
              at: ago(3_400_000),
              repo: 'acme/api',
              number: 412,
              headSha: null,
              detail: 'Left a draft.',
            },
          ],
          truncated: true,
        },
        NOW,
      ),
    )
    const all = texts.join('|')
    for (const part of [
      'acme/api #412',
      'Why it needs you',
      'The change touches the billing code.',
      'Finished · commit abcdef0',
      'Left a private draft',
      'Left a draft.',
      'Older records are not shown.',
    ]) {
      assert.ok(all.includes(part), part)
    }
    assert.ok(elements.some((e) => e.attrs['href'] === '#/'))
  })

  it('Pull request: says so when PRowlet has no record of it', () => {
    const all = build(
      render.pullView(
        {
          repo: 'acme/api',
          number: 9,
          url: null,
          title: null,
          jobs: [],
          outcomes: [],
          notifications: [],
          activity: [],
          truncated: false,
        },
        NOW,
      ),
    ).texts.join('|')
    assert.ok(all.includes('PRowlet has no record of this pull request.'))
  })

  it('Usage: totals and attempts as tables with header cells, figures not reported said so', () => {
    const { elements, texts } = build(
      render.usageView(
        {
          windowDays: 30,
          totals: {
            today: { ...t(), outputTokens: null, costUsd: null },
            last7Days: t(),
            last30Days: t(),
          },
          attempts: [
            {
              at: ago(1000),
              repo: 'acme/api',
              number: 2,
              attempt: 1,
              outcome: 'failed',
              totals: t(),
            },
          ],
        },
        NOW,
      ),
    )
    assert.equal(elements.filter((e) => e.name === 'table').length, 2)
    assert.ok(elements.some((e) => e.name === 'th' && e.attrs['scope'] === 'col'))
    const all = texts.join('|')
    assert.ok(all.includes('not reported'))
    assert.ok(all.includes('Failed'))
    assert.ok(all.includes('Last 30 days'))
  })

  it('Settings: read only, says to change them in the terminal, and has no control', () => {
    const { elements, texts } = build(
      render.settingsView({
        account: 'octo-owner',
        watch: {
          allow: 'list',
          safetyNetMinutes: 5,
          repos: [{ pattern: 'acme/*', teams: null, approve: true, publish: 'draft' }],
          skipLabels: [],
          skipAuthors: [],
        },
        schedule: {
          timeZone: 'UTC',
          dailyCap: 10,
          quietHours: '22:00 to 07:00',
          waitForInteractive: true,
          whenInteractiveUnknown: 'wait',
          reviewBudgetUsd: 2,
          reviewModel: null,
        },
        notify: { macos: true, webhook: true },
        clonesMaxGib: 5,
        windowPort: 47615,
        other: ['limits.x = 3'],
      }),
    )
    const all = texts.join('|')
    assert.ok(all.includes('Change settings in the terminal.'))
    for (const part of [
      'octo-owner',
      'acme/*',
      'publish draft, approve on',
      '22:00 to 07:00',
      'Webhook',
      'Set',
      '5 GiB',
    ]) {
      assert.ok(all.includes(part), part)
    }
    assert.equal(
      elements.some((e) => ['button', 'input', 'select', 'textarea', 'form'].includes(e.name)),
      false,
    )
  })

  it('the live line says how many need you', () => {
    assert.equal(render.liveSummary(inbox({ needsYou: [] })), 'Nothing needs you.')
    assert.equal(render.liveSummary(inbox()), '1 pull request needs you.')
    assert.equal(
      render.liveSummary(inbox({ needsYou: [item(), item({ id: 2 })] })),
      '2 pull requests need you.',
    )
  })
})

describe('the page file', () => {
  const html = readFileSync(join(FOLDER, 'index.html'), 'utf8')

  it('is one module script from this origin, one stylesheet, a live region, a skip link and landmarks', () => {
    assert.equal((html.match(/<script/g) ?? []).length, 1)
    assert.match(html, /<script type="module" src="\/app\.js"><\/script>/)
    assert.match(html, /<html lang="en">/)
    assert.match(html, /role="status" aria-live="polite"/)
    assert.match(html, /<a class="skip" href="#screen">/)
    for (const tag of ['header', 'nav', 'main']) assert.ok(html.includes(`<${tag}`), tag)
    assert.equal(/\son[a-z]+=|\sstyle=|<style|<iframe|<form/.test(html), false)
  })

  it('asks for nothing outside this origin, in the page or its stylesheet and scripts', () => {
    for (const name of ['index.html', 'window.css', 'app.js', 'render.js', 'favicon.svg']) {
      const text = readFileSync(join(FOLDER, name), 'utf8').replace(
        /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g,
        '',
      )
      assert.equal(
        /https?:\/\/(?!github\.com\/)|@import|url\(\s*['"]?(?!#)/.test(text),
        false,
        name,
      )
    }
  })

  it('stops the cursor blink when the system asks for less motion', () => {
    const css = readFileSync(join(FOLDER, 'window.css'), 'utf8')
    const blink = css.indexOf('animation: blink')
    assert.ok(blink > 0)
    assert.match(
      css.slice(0, blink).split('@media').at(-1) ?? '',
      /prefers-reduced-motion: no-preference/,
    )
    assert.match(css, /@media \(prefers-reduced-motion: reduce\)/)
  })

  it('reads the code from the address, removes it first, and trades it once', () => {
    const app = readFileSync(join(FOLDER, 'app.js'), 'utf8')
    assert.ok(app.indexOf('history.replaceState') < app.indexOf("fetch('/api/session'"))
    assert.match(app, /visibilityState/)
    assert.match(app, /REFRESH_MS = 10000/)
  })
})
