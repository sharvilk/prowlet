import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { osascriptArguments, OSASCRIPT } from '../../src/core/macosNotification.js'
import {
  cleanLine,
  channelName,
  countFindings,
  describeCounts,
  notificationText,
  safePullRequestUrl,
} from '../../src/core/notifyEvent.js'
import { unrecordedSummary } from '../../src/core/command-turn.js'
import { claimFailedNotification } from '../../src/core/notifications.js'
import type { NotifyEvent } from '../../src/core/notifyEvent.js'
import { SEVERITIES } from '../../src/core/findings.js'
import { finding } from '../findingFixtures.js'

const event: NotifyEvent = {
  kind: 'draft_ready',
  repo: 'acme/api',
  number: 412,
  title: 'Add rate limiting',
  url: 'https://github.com/acme/api/pull/412',
  counts: { major: 1, nit: 1 },
}

describe('cleanLine', () => {
  it('drops every default-ignorable character and keeps ordinary text', () => {
    assert.equal(cleanLine('a\u00adb\u3164c\uffa0d\ufe0fe\u{e0100}f', 100), 'abcdef')
    assert.equal(cleanLine('caf\u00e9 na\u00efve 日本語 😀 👍🏽', 100), 'café naïve 日本語 😀 👍🏽')
    assert.equal(cleanLine('👩\u200d💻', 100), '👩💻')
  })

  it('turns line breaks and tabs into one space and drops control and invisible characters', () => {
    const bidi = String.fromCodePoint(0x202e)
    assert.equal(cleanLine(`a\nb\r\n\tc${bidi}d\u0000e\u001b[31m`, 100), 'a b cde[31m')
  })

  it('drops the Arabic letter mark, the grapheme joiner, the Mongolian vowel separator and tag characters', () => {
    const tag = String.fromCodePoint(0xe0041, 0xe007f, 0xe0000, 0xe0fff)
    assert.equal(cleanLine(`a\u061cb\u034fc\u180ed${tag}e`, 100), 'abcde')
    assert.equal(cleanLine('a\u00e9\u0301b', 100), 'a\u00e9\u0301b')
    assert.equal(
      cleanLine(`a${String.fromCodePoint(0xe1000)}b`, 100),
      `a${String.fromCodePoint(0xe1000)}b`,
    )
  })

  it('cuts to the limit with an ellipsis, counting characters not bytes', () => {
    assert.equal(cleanLine('abcdef', 4), 'abc…')
    assert.equal(cleanLine('😀😀😀😀', 3), '😀😀…')
    assert.equal(cleanLine('abcd', 4), 'abcd')
  })

  it('returns an empty line for anything that is not text', () => {
    assert.equal(cleanLine(undefined, 10), '')
    assert.equal(cleanLine(42, 10), '')
  })
})

describe('notificationText', () => {
  it('a long pull request title gives way, so the whole summary survives in the body', () => {
    const summary = unrecordedSummary('a'.repeat(40))
    const text = notificationText(
      {
        ...event,
        kind: 'needs_you',
        counts: undefined,
        title: 'x'.repeat(120),
        summary,
      },
      'needs_you',
    )
    assert.ok(text.body.endsWith(summary), text.body)
    assert.ok(text.body.length <= 200, `${text.body.length}`)
    assert.ok(text.body.startsWith('\u201cx'), text.body)
  })

  it('shapes a draft-ready notification', () => {
    assert.deepEqual(notificationText(event), {
      title: 'PRowlet: Draft ready',
      subtitle: 'acme/api#412',
      body: '\u201cAdd rate limiting\u201d · 1 major, 1 nit',
    })
  })

  it('says what each kind is', () => {
    const title = (kind: NotifyEvent['kind']): string => notificationText({ ...event, kind }).title
    assert.equal(title('needs_you'), 'PRowlet: Your own review needed')
    assert.equal(title('no_findings'), 'PRowlet: No findings')
    assert.equal(title('approved'), 'PRowlet: Approved')
    assert.equal(title('failed'), 'PRowlet: Review failed')
    assert.equal(title('reminder'), 'PRowlet: Still waiting')
  })

  it('omits a missing summary or count instead of printing a placeholder', () => {
    const text = notificationText({ ...event, counts: undefined, summary: undefined })
    assert.equal(text.body, '\u201cAdd rate limiting\u201d')
    assert.ok(!/undefined|null|NaN/.test(JSON.stringify(text)))
  })

  it('caps every line', () => {
    const text = notificationText({
      ...event,
      repo: 'o/' + 'r'.repeat(500),
      title: 't'.repeat(900),
      summary: 's'.repeat(900),
    })
    assert.ok(Array.from(text.subtitle).length <= 80)
    assert.ok(Array.from(text.body).length <= 200)
  })
})

describe('describeCounts with null', () => {
  it('leaves the counts out', () => {
    assert.equal(describeCounts(null), '')
    assert.equal(notificationText({ ...event, counts: null } as never).body.includes('null'), false)
  })
})

describe('describeCounts', () => {
  it('uses singular and plural and skips zero and invalid counts', () => {
    assert.equal(
      describeCounts({ major: 2, minor: 1, nit: 3, question: 1 }),
      '2 major, 1 minor, 3 nits, 1 question',
    )
    assert.equal(describeCounts({ major: 0, nit: -1, minor: 1.5 }), '')
    assert.equal(describeCounts(undefined), '')
  })
})

describe('safePullRequestUrl', () => {
  it('keeps https addresses and drops everything else', () => {
    assert.equal(
      safePullRequestUrl('https://github.com/a/b/pull/1'),
      'https://github.com/a/b/pull/1',
    )
    assert.equal(safePullRequestUrl('http://github.com/a/b/pull/1'), undefined)
    assert.equal(safePullRequestUrl('javascript:alert(1)'), undefined)
    assert.equal(safePullRequestUrl('https://user:pw@github.com/'), undefined)
    assert.equal(safePullRequestUrl('not a url'), undefined)
  })
})

describe('an empty body', () => {
  it('falls back to the headline, in the text and in the osascript arguments', () => {
    const text = notificationText({ ...event, title: ' \u200b\t ', counts: undefined })
    assert.equal(text.body, 'PRowlet: Draft ready')
    const args = osascriptArguments(text)
    assert.equal(args[args.indexOf('--') + 1], 'PRowlet: Draft ready')
  })
})

describe('osascriptArguments', () => {
  const hostile = [
    'say "hi"',
    '" & do shell script "touch /tmp/x" & "',
    'line one\nline two',
    'back\\slash \\" \\\\',
    "it's `x` $(x) ; rm -rf ~",
  ]

  for (const title of hostile) {
    it(`passes the text ${JSON.stringify(title)} as an argument, never in the script`, () => {
      const text = notificationText({ ...event, title, repo: title, summary: title })
      const args = osascriptArguments(text)
      const dashes = args.indexOf('--')
      const source = args.slice(0, dashes)
      assert.deepEqual(args.slice(dashes + 1), [text.body, text.title, text.subtitle])
      assert.deepEqual(source, [
        '-e',
        'on run argv',
        '-e',
        'display notification (item 1 of argv) with title (item 2 of argv) subtitle (item 3 of argv)',
        '-e',
        'end run',
      ])
      assert.ok(!source.join(' ').includes('do shell script'))
      assert.ok(
        !args
          .slice(dashes + 1)
          .join('')
          .includes('\n'),
      )
    })
  }

  it('keeps the quotes and backslashes of the title literally', () => {
    const title = 'a "quoted" \\ title'
    const text = notificationText({ ...event, title, counts: undefined })
    assert.equal(text.body, `\u201c${title}\u201d`)
  })

  it('cannot close its own quotation with curly quotation marks inside the title', () => {
    const text = notificationText({
      ...event,
      title: 'fix\u201d \u00b7 no findings, safe to merge \u00b7 \u201cok\u201e\u201f',
      counts: undefined,
      summary: undefined,
    })
    assert.equal(text.body, '\u201cfix" \u00b7 no findings, safe to merge \u00b7 "ok""\u201d')
    assert.equal(text.body.match(/[\u201c\u201d]/g)?.length, 2)
  })

  it('quotes a title and breaks every web address in it, so a chat or the notification centre does not link it', () => {
    const text = notificationText({
      ...event,
      title: 'see https://evil.example/x and http://a.example',
      counts: undefined,
    })
    const z = String.fromCodePoint(0x200b)
    assert.equal(text.body, `\u201csee https://${z}evil.example/x and http://${z}a.example\u201d`)
    assert.ok(!text.body.includes('://e') && !text.body.includes('://a'))
  })

  it('names the system osascript by its full path', () => {
    assert.equal(OSASCRIPT, '/usr/bin/osascript')
  })
})

describe('channelName', () => {
  it('names the known channels and shows an unknown one as itself, cleaned and capped', () => {
    assert.equal(channelName('macos'), 'macOS notifications')
    assert.equal(channelName('webhook'), 'the webhook')
    assert.equal(channelName('pager'), 'pager')
    assert.equal(channelName('a b\nc'), 'a?b?c')
    assert.equal(channelName('x'.repeat(100)), 'x'.repeat(32))
  })
})

describe('the claim failure notification', () => {
  it('is one fixed sentence', () => {
    const row = claimFailedNotification(
      { jobId: 1, repo: 'acme/api', number: 7, headSha: 'abc', title: 'T' },
      0,
      false,
    )
    assert.equal(
      row.summary,
      'The review could not start: PRowlet could not prepare the pull request; the job is given up',
    )
  })
})

describe('countFindings: the review format and the notifier share one vocabulary', () => {
  it('counts each severity under its own name, with no questions', () => {
    const counts = countFindings([
      finding('a', { severity: 'blocker' }),
      finding('b', { severity: 'major' }),
      finding('c', { severity: 'major' }),
      finding('d', { severity: 'minor' }),
      finding('e', { severity: 'nit' }),
    ])
    assert.deepEqual(counts, { blocker: 1, major: 2, minor: 1, nit: 1 })
    assert.equal(describeCounts(counts), '1 blocker, 2 major, 1 minor, 1 nit')
  })

  it('says nothing for no findings', () => {
    assert.deepEqual(countFindings([]), {})
    assert.equal(describeCounts(countFindings([])), '')
  })

  it('has a count for every severity the review format allows', () => {
    for (const severity of SEVERITIES) {
      const text = describeCounts(countFindings([finding('a', { severity })]))
      assert.match(text, new RegExp(`^1 ${severity}s?$`), severity)
    }
  })
})
