// The repository picker in `prowlet init`: what it reads, how it ranks, and how it falls back.
// GitHub is a scripted fake; nothing real is called.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { REVIEW_REQUESTED_QUERY } from '../../src/core/github-api.js'
import type { HttpResponse } from '../../src/core/watch-ports.js'
import { FakeGithub, json } from '../fake-github.js'
import { searchJson } from '../fixtures/github.js'
import type { HitOptions } from '../fixtures/github.js'
import { CONFIG, rig } from '../setup-rig.js'
import type { Options } from '../setup-rig.js'

const ASKING = 'Recent review requests came from:'
const PLAIN = 'Repositories to review (comma-separated owner/name, owner/* or links): '
const WITH_ENTER =
  'Repositories to review (comma-separated owner/name, owner/* or links; Enter = all of these): '
const UNREADABLE = 'Could not read recent review requests; type the list.'

const hits = (repo: string, count: number, first = 1): HitOptions[] =>
  Array.from({ length: count }, (_, i) => ({ repo, number: first + i }))

/** A rig at a terminal whose GitHub answers the two searches. */
async function pickerRig(
  now: HitOptions[],
  reviewed: HitOptions[],
  options: Options = {},
  slow = false,
) {
  const github = new FakeGithub()
  github.on('/search/issues', (path) =>
    json(
      200,
      searchJson(decodeURIComponent(path).includes('review-requested:@me') ? now : reviewed),
    ),
  )
  return withGithub(github, options, slow)
}

async function withGithub(github: FakeGithub, options: Options = {}, slow = false) {
  const r = await rig({ interactive: true, passOnSleep: 1, ...options })
  r.ports.app.github = () => github
  if (slow) {
    // The read never answers; the deadline passes at once.
    github.on(
      '/search/issues',
      () => new Promise<HttpResponse>(() => undefined) as unknown as HttpResponse,
    )
    r.ports.deadlines = { sleep: () => Promise.resolve() }
  }
  return { ...r, github }
}

describe('init picker: which account it reads as', () => {
  it('pins the account init is about to pin before the first GitHub read', async () => {
    const github = new FakeGithub()
    github.on('/search/issues', () => json(200, searchJson(hits('acme/api', 1))))
    const r = await rig({ interactive: true, passOnSleep: 1, answers: ['octo/app', '', 'n', 'n'] })
    const events: string[] = []
    r.ports.app.pinAccount = (login) => void events.push(`pin:${login}`)
    r.ports.app.github = () => {
      events.push('github')
      return github
    }
    const { code, out } = await r.prowlet('init')
    assert.equal(code, 0, out)
    assert.ok(out.includes(ASKING))
    assert.deepEqual(events.slice(0, 2), ['pin:octo-cat', 'github'])
  })
})

describe('init picker: what it shows', () => {
  it('ranks by count across both searches, most first, then by name; counts ignore case', async () => {
    const r = await pickerRig(
      [
        ...hits('Zed/Z', 2),
        ...hits('Acme/Web', 2, 10),
        ...hits('beta/b', 1),
        ...hits('acme/api', 1),
      ],
      [
        ...hits('zed/z', 2, 20),
        ...hits('acme/web', 1, 50),
        ...hits('BETA/B', 1, 60),
        ...hits('acme/cli', 1),
      ],
      { answers: ['octo/app', '', 'n', 'n'] },
    )
    const { code, out } = await r.prowlet('init')
    assert.equal(code, 0, out)
    const list = out.slice(out.indexOf(ASKING)).split('\n').slice(0, 6)
    assert.deepEqual(list, [
      ASKING,
      '  1. zed/z (4)',
      '  2. acme/web (3)',
      '  3. beta/b (2)',
      '  4. acme/api (1)',
      '  5. acme/cli (1)',
    ])
  })

  it('counts a pull request once when both searches return it', async () => {
    const r = await pickerRig(hits('A/B', 1), hits('a/b', 1), { answers: ['', '', 'n', 'n'] })
    const { code, out } = await r.prowlet('init')
    assert.equal(code, 0, out)
    assert.ok(out.includes('  1. a/b (1)\n'), out)
  })

  it('lists at most ten repositories and changes the question', async () => {
    const many = Array.from({ length: 12 }, (_, i) =>
      hits(`acme/r${String(i).padStart(2, '0')}`, 1, i + 1),
    ).flat()
    const r = await pickerRig(many, [], { answers: ['acme/r00', '', 'n', 'n'] })
    const { out } = await r.prowlet('init')
    assert.ok(out.includes('  10. acme/r09 (1)'))
    assert.ok(!out.includes('11. '))
    assert.deepEqual(r.terminal.asked[0], WITH_ENTER)
  })

  it('reads both searches, first page only, the second dated 30 days before the injected clock', async () => {
    const r = await pickerRig(hits('acme/api', 1), [], { answers: ['acme/api', '', 'n', 'n'] })
    await r.prowlet('init')
    const paths = r.github.paths('/search/issues').map(decodeURIComponent)
    assert.equal(paths.length, 2)
    assert.ok(paths.some((p) => p.includes(`q=${REVIEW_REQUESTED_QUERY}&per_page=100&page=1`)))
    // the rig's clock is 2026-11-25T21:00Z
    assert.ok(
      paths.some((p) =>
        p.includes('q=is:pr reviewed-by:@me updated:>=2026-10-26&per_page=100&page=1'),
      ),
    )
  })
})

describe('init picker: the answer', () => {
  it('Enter takes every listed repository', async () => {
    const r = await pickerRig(hits('Acme/API', 2), hits('acme/web', 1, 9), {
      answers: ['', '', 'n', 'n'],
    })
    const { code, err } = await r.prowlet('init')
    assert.equal(code, 0, err)
    const text = r.files.files.get(CONFIG)?.text ?? ''
    assert.ok(text.includes('[repos."acme/api"]') && text.includes('[repos."acme/web"]'))
  })

  it('only spaces also take every listed repository', async () => {
    const r = await pickerRig(hits('acme/api', 1), [], { answers: ['   ', '', 'n', 'n'] })
    await r.prowlet('init')
    assert.ok((r.files.files.get(CONFIG)?.text ?? '').includes('[repos."acme/api"]'))
  })

  it('a typed list replaces them', async () => {
    const r = await pickerRig(hits('acme/api', 1), [], { answers: ['other/*', '', 'n', 'n'] })
    await r.prowlet('init')
    const text = r.files.files.get(CONFIG)?.text ?? ''
    assert.ok(text.includes('[repos."other/*"]'))
    assert.ok(!text.includes('acme/api'))
  })

  it('a malformed typed list fails as it does without the picker', async () => {
    const r = await pickerRig(hits('acme/api', 1), [], { answers: ['not a repo'] })
    const { code, err } = await r.prowlet('init')
    assert.equal(code, 2)
    assert.ok(err.includes('prowlet: --repos must be a comma-separated list'))
    assert.ok(!r.files.files.has(CONFIG))
  })
})

describe('init picker: when it cannot read', () => {
  const failures: [string, () => HttpResponse | Promise<never>][] = [
    ['a server error', () => json(500, {})],
    ['a refusal', () => json(403, { message: 'Resource not accessible' })],
    ['a rate limit', () => json(429, {}, { 'retry-after': '30' })],
    ['a network failure', () => Promise.reject(new Error('down'))],
  ]
  for (const [name, reply] of failures) {
    it(`${name}: one line, the question as before, init goes on`, async () => {
      const github = new FakeGithub().on('/search/issues', reply as () => HttpResponse)
      const r = await withGithub(github, { answers: ['octo/app', '', 'n', 'n'] })
      const { code, out, err } = await r.prowlet('init')
      assert.equal(code, 0, err)
      assert.equal(out.split(UNREADABLE).length, 2)
      assert.ok(!out.includes(ASKING))
      assert.equal(r.terminal.asked[0], PLAIN)
      assert.ok((r.files.files.get(CONFIG)?.text ?? '').includes('[repos."octo/app"]'))
    })
  }

  const SEARCH_FAILURES: [string, () => HttpResponse | Promise<never>][] = [
    ['a server error', () => json(500, {})],
    ['a refusal', () => json(422, { message: 'Validation Failed' })],
    ['a network failure', () => Promise.reject(new Error('down'))],
  ]
  for (const [name, reply] of SEARCH_FAILURES) {
    for (const [failing, other] of [
      ['review-requested:@me', 'reviewed-by:@me'],
      ['reviewed-by:@me', 'review-requested:@me'],
    ] as const) {
      it(`${name} on the ${failing} search alone still lists the ${other} repositories`, async () => {
        const github = new FakeGithub().on('/search/issues', (path) =>
          decodeURIComponent(path).includes(failing)
            ? (reply as () => HttpResponse)()
            : json(200, searchJson(hits('acme/api', 2))),
        )
        const r = await withGithub(github, { answers: ['', '', 'n', 'n'] })
        const { code, out, err } = await r.prowlet('init')
        assert.equal(code, 0, err)
        assert.ok(out.includes('  1. acme/api (2)\n'), out)
        assert.ok(!out.includes(UNREADABLE))
        assert.equal(r.terminal.asked[0], WITH_ENTER)
      })
    }
  }

  it('one search failing and the other finding nothing: no list and no line', async () => {
    const github = new FakeGithub().on('/search/issues', (path) =>
      decodeURIComponent(path).includes('reviewed-by:@me')
        ? json(500, {})
        : json(200, searchJson([])),
    )
    const r = await withGithub(github, { answers: ['octo/app', '', 'n', 'n'] })
    const { code, out } = await r.prowlet('init')
    assert.equal(code, 0)
    assert.ok(!out.includes(ASKING) && !out.includes(UNREADABLE))
    assert.equal(r.terminal.asked[0], PLAIN)
  })

  it('a read slower than the limit abandons the GitHub reads', async () => {
    const r = await pickerRig([], [], { answers: ['octo/app', '', 'n', 'n'] }, true)
    await r.prowlet('init')
    const signals = r.github.calls.map((c) => c.options.signal)
    assert.equal(signals.length, 2)
    assert.ok(signals.every((s) => s?.aborted === true))
  })

  it('a finished read stops the 5 second timer', async () => {
    const r = await pickerRig(hits('acme/api', 1), [], { answers: ['acme/api', '', 'n', 'n'] })
    const timers: { ms: number; signal: AbortSignal | undefined }[] = []
    r.ports.deadlines = {
      sleep: (ms, signal) => {
        timers.push({ ms, signal })
        return new Promise<void>(() => undefined)
      },
    }
    await r.prowlet('init')
    const timer = timers.find((t) => t.ms === 5_000)
    assert.ok(timer?.signal, 'the picker started its timer')
    assert.equal(timer.signal.aborted, true)
  })

  it('app.github() throwing: one line, the question as before', async () => {
    const r = await rig({ interactive: true, passOnSleep: 1, answers: ['octo/app', '', 'n', 'n'] })
    r.ports.app.github = () => {
      throw new Error('no login')
    }
    const { code, out, err } = await r.prowlet('init')
    assert.equal(code, 0, err)
    assert.equal(out.split(UNREADABLE).length, 2)
    assert.equal(r.terminal.asked[0], PLAIN)
  })

  it('a read slower than the limit: one line, the question as before', async () => {
    const r = await pickerRig([], [], { answers: ['octo/app', '', 'n', 'n'] }, true)
    const { code, out, err } = await r.prowlet('init')
    assert.equal(code, 0, err)
    assert.ok(out.includes(UNREADABLE))
    assert.equal(r.terminal.asked[0], PLAIN)
  })

  it('no repositories found: no list and no line, the question as before', async () => {
    const r = await pickerRig([], [], { answers: ['octo/app', '', 'n', 'n'] })
    const { code, out } = await r.prowlet('init')
    assert.equal(code, 0)
    assert.ok(!out.includes(ASKING) && !out.includes(UNREADABLE))
    assert.equal(r.terminal.asked[0], PLAIN)
  })

  it('no repositories found: an empty answer is refused as before', async () => {
    const r = await pickerRig([], [], { answers: [''] })
    const { code, err } = await r.prowlet('init')
    assert.equal(code, 2)
    assert.ok(err.includes('init needs the repositories to watch'))
  })
})

describe('init picker: when it does not run', () => {
  const noRead = (r: { github: FakeGithub }): void => assert.deepEqual(r.github.calls, [])

  it('--yes reads nothing', async () => {
    const r = await pickerRig(hits('a/b', 1), [], {}, false)
    await r.prowlet('init', '--yes', '--repos', 'octo/app')
    noRead(r)
  })

  it('--repos reads nothing', async () => {
    const r = await pickerRig(hits('a/b', 1), [], { answers: [''] })
    await r.prowlet('init', '--repos', 'octo/app')
    noRead(r)
  })

  it('a run that is not at a terminal reads nothing', async () => {
    const r = await pickerRig(hits('a/b', 1), [], { interactive: false })
    await r.prowlet('init')
    noRead(r)
  })

  it('an existing config reads nothing', async () => {
    const r = await pickerRig(hits('a/b', 1), [], {
      files: { [CONFIG]: '[repos."octo/app"]\n' },
      answers: ['', 'n'],
    })
    await r.prowlet('init')
    noRead(r)
  })
})
