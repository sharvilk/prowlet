import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  DEFAULT_WINDOW_PORT,
  describeIssue,
  describeSettings,
  resolveConfig,
  resolveUnpinnedConfig,
} from '../../src/core/config.js'
import {
  DEFAULT_RETRIES,
  DEFAULT_TIMEOUTS,
  RETRY_KEYS,
  TIMEOUT_KEYS,
} from '../../src/core/giveUp.js'
import { LIMITS_UNTIL_SET, LIMIT_KEYS } from '../../src/core/limits.js'
import { DEFAULT_SCHEDULE } from '../../src/core/scheduler.js'
import { DEFAULT_WATCH_CONFIG } from '../../src/core/watch-scope.js'

const LA = 'America/Los_Angeles'

// The example config.toml the product documents, every key it shows.
const EXAMPLE_CONFIG = `[watch]
allow = "list"                       # "list": only the [repos] below; "all": every repository where your review is requested
safety_net_search_minutes = 5        # review-requested:@me, for anything the notifications missed

[schedule]                           # when a review may start (built: the strict reader accepts exactly these)
quiet_hours = "22:00-07:00"
# max_reviews_per_day = 20           # no cap unless set
time_zone = "America/Los_Angeles"
wait_for_interactive = false
interactive_unknown = "run"
# review_budget_usd = 1.5            # no budget unless set
# review_model = "sonnet"            # your default Claude model unless set

[clones]                             # built: PRowlet's own clone store under ~/.prowlet/clones
max_gib = 20                         # a new clone is refused once the store is this big

[notify]
macos = true
webhook = ""                         # on a server: an ntfy, Slack or Discord URL

[repos."octocat/*"]
teams = true                         # also review when one of your teams is asked

[repos."acme/api"]
approve = true                       # this repository may be approved (a switch; no path or size gates)
publish = "post"                     # approving needs the repository to post
accept_stale_approval = true         # approve even where a new push does not dismiss an approval

[skip]
labels = ["no-ai-review"]
authors = ["dependabot[bot]"]

`

/** The text with a pinned account added at the end, unless it has a `[github]` table of its own. */
const pinned = (text: string): string =>
  /^\s*\[github\]|^github\s*=/m.test(text) ? text : `${text}\n[github]\naccount = "octo-owner"\n`

function load(text: string) {
  const r = resolveConfig(pinned(text), LA)
  assert.ok(r.ok, r.ok ? '' : r.issues.map(describeIssue).join('; '))
  return r.config
}
function problems(text: string): string[] {
  const r = resolveConfig(pinned(text), LA)
  assert.ok(!r.ok, 'expected the configuration to be refused')
  return r.issues.map(describeIssue)
}

describe('the configuration file', () => {
  it('gives the defaults for an empty file: nothing watched, notifications off', () => {
    const config = load('')
    assert.deepEqual(config.watch, DEFAULT_WATCH_CONFIG)
    assert.deepEqual(config.schedule, { ...DEFAULT_SCHEDULE, timeZone: LA })
    assert.deepEqual(config.notify, { macos: false, webhook: '', headline: 'reason_first' })
    assert.deepEqual(
      config.clones,
      { maxGib: null },
      'the clone store has no size limit unless set',
    )
    assert.deepEqual(
      config.limits,
      LIMITS_UNTIL_SET,
      'no limit is on unless the owner sets it, but the instruction files have a default size',
    )
    assert.deepEqual(
      config.timeouts,
      DEFAULT_TIMEOUTS,
      'the give-up timeouts keep their built-in values',
    )
    assert.deepEqual(
      config.retries,
      DEFAULT_RETRIES,
      'the give-up tries keep their built-in values',
    )
    assert.equal(
      config.schedule.waitForInteractive,
      false,
      'reviews do not wait for their sessions',
    )
  })

  it('reads a whole file into the settings the watcher, the scheduler and the notifier take', () => {
    const config = load(`
[watch]
allow = "list"
safety_net_search_minutes = 10

[repos."Acme/API"]
teams = false

[skip]
labels = ["wip"]
authors = ["renovate[bot]"]

[schedule]
max_reviews_per_day = 5
quiet_hours = "22:00-07:00"
time_zone = "Europe/London"
wait_for_interactive = false
interactive_unknown = "wait"
review_budget_usd = 3

[notify]
macos = true
webhook = "https://hooks.example.com/abc"

[clones]
max_gib = 5
`)
    assert.equal(config.watch.safetyNetMinutes, 10)
    assert.deepEqual(config.watch.repos, [{ pattern: 'acme/api', settings: { teams: false } }])
    assert.deepEqual(config.watch.skipAuthors, ['renovate[bot]'])
    assert.equal(config.schedule.dailyCap, 5)
    assert.equal(config.schedule.timeZone, 'Europe/London')
    assert.equal(config.schedule.waitForInteractive, false)
    assert.equal(config.schedule.whenInteractiveUnknown, 'wait')
    assert.equal(config.schedule.reviewBudgetUsd, 3)
    assert.deepEqual(config.notify, {
      macos: true,
      webhook: 'https://hooks.example.com/abc',
      headline: 'reason_first',
    })
    assert.deepEqual(config.clones, { maxGib: 5 })
  })

  it('does not change the interactive-session default', () => {
    assert.equal(load('').schedule.waitForInteractive, DEFAULT_SCHEDULE.waitForInteractive)
  })

  it('refuses a string where a switch belongs, naming the key and its line', () => {
    assert.deepEqual(problems('[notify]\nmacos = "true"\n'), [
      "line 2: 'notify.macos': must be true or false (without quotes)",
    ])
    assert.deepEqual(problems('[schedule]\nwait_for_interactive = "false"\n'), [
      "line 2: 'schedule.wait_for_interactive': must be true or false",
    ])
  })

  it('shows the line of every request-changes refusal, naming only the key in quotes', () => {
    const refusals: [string, number, string][] = [
      ['[repos."acme/api"]\npublish = "post"\nrequest_changes = "yes"\n', 3, 'request_changes'],
      ['[repos."acme/*"]\npublish = "post"\nrequest_changes = true\n', 3, 'request_changes'],
      ['[repos."acme/api"]\nrequest_changes = true\n', 2, 'request_changes'],
      ['[repos."acme/api"]\nrequest_changes_other = "minor"\n', 2, 'request_changes_other'],
      ['[repos."acme/*"]\nrequest_changes_security = "major"\n', 2, 'request_changes_security'],
    ]
    for (const [text, line, key] of refusals) {
      const [only, ...rest] = problems(text)
      assert.deepEqual(rest, [], text)
      const entry = text.includes('acme/*') ? 'acme/*' : 'acme/api'
      assert.ok(
        (only ?? '').startsWith(`line ${line}: 'repos.${entry}.${key}': 'repos.${entry}.${key}' `),
        `${text} -> ${only}`,
      )
    }
  })

  it('refuses an unknown key anywhere, so a misspelling is never a silent default', () => {
    assert.deepEqual(problems('quiet = 1\n'), ["line 1: 'quiet': unknown setting"])
    assert.deepEqual(problems('[schedule]\nquiet_hour = "22:00-07:00"\n'), [
      "line 2: 'schedule.quiet_hour': unknown setting",
    ])
    assert.deepEqual(problems('[notify]\nslack = "x"\n'), [
      "line 2: 'notify.slack': unknown setting",
    ])
    assert.match(problems('[watch]\nquiet_hours = "22:00-07:00"\n').join(), /watch\.quiet_hours/)
    assert.match(problems('[repos."acme/api"]\nlane = "draft"\n').join(), /lane/)
  })

  it('refuses a tables-where-values and values-where-tables mix', () => {
    assert.match(problems('schedule = 3\n').join(), /'schedule' must be a table/)
    assert.match(problems('notify = true\n').join(), /'notify' must be a table/)
    assert.match(problems('clones = "x"\n').join(), /'clones' must be a table/)
  })

  it('reports every schedule value that is out of range, with its line', () => {
    const got = problems(
      '[schedule]\nmax_reviews_per_day = -1\nquiet_hours = "late"\nreview_budget_usd = -3\ntime_zone = "Mars/Base"\n',
    )
    assert.equal(got.length, 4)
    assert.ok(got.some((p) => p.startsWith("line 2: 'schedule.max_reviews_per_day'")))
    assert.ok(got.some((p) => p.startsWith("line 3: 'schedule.quiet_hours'")))
    assert.ok(got.some((p) => p.startsWith("line 4: 'schedule.review_budget_usd'")))
    assert.ok(got.some((p) => p.startsWith("line 5: 'schedule.time_zone'")))
  })

  it('checks the webhook and never repeats it', () => {
    const got = problems('[notify]\nwebhook = "http://hooks.example.com/SECRET"\n')
    assert.equal(got.length, 1)
    assert.ok(!got[0]?.includes('SECRET'))
    assert.match(got[0] ?? '', /webhook/)
    assert.equal(load('[notify]\nwebhook = ""\n').notify.webhook, '')
    assert.match(problems('[notify]\nwebhook = 5\n').join(), /must be text/)
  })

  it('wants max_gib to be a whole number of GiB, with 0 for no limit', () => {
    for (const bad of ['-1', '2.5', '"20"', 'true']) {
      assert.match(
        problems(`[clones]\nmax_gib = ${bad}\n`).join(),
        /line 2: 'clones.max_gib': must be a whole number, or 0 for no limit/,
        bad,
      )
    }
    assert.equal(load('[clones]\nmax_gib = 1\n').clones.maxGib, 1)
    assert.equal(load('[clones]\nmax_gib = 0\n').clones.maxGib, null)
    assert.equal(load('[clones]\nmax_gib = 500000\n').clones.maxGib, 500000, 'no ceiling')
  })

  it('[window] enabled is on unless it is false, and takes only true or false', () => {
    assert.equal(load('').window.enabled, true)
    assert.equal(load('[window]\nport = 5000\n').window.enabled, true)
    assert.equal(load('[window]\nenabled = true\n').window.enabled, true)
    assert.deepEqual(load('[window]\nenabled = false\nport = 5000\n').window, {
      enabled: false,
      port: 5000,
    })
    for (const bad of ['"no"', '0', '1', '"false"']) {
      assert.match(
        problems(`[window]\nenabled = ${bad}\n`).join(),
        /line 2: 'window.enabled': must be true or false/,
      )
    }
  })

  it('has a default local API port, and [window] port sets it from 1024 to 65535', () => {
    assert.deepEqual(load('').window, { enabled: true, port: DEFAULT_WINDOW_PORT })
    assert.equal(DEFAULT_WINDOW_PORT, 47615)
    assert.equal(load('[window]\nport = 5000\n').window.port, 5000)
    assert.equal(load('[window]\nport = 1024\n').window.port, 1024)
    assert.equal(load('[window]\nport = 65535\n').window.port, 65535)
    for (const bad of ['0', '80', '1023', '65536', '-1', '5000.5', '"5000"', 'true']) {
      assert.match(
        problems(`[window]\nport = ${bad}\n`).join(),
        /line 2: 'window.port': must be a whole number from 1024 to 65535/,
        bad,
      )
    }
    assert.match(problems('window = 1\n').join(), /'window' must be a table/)
    assert.match(
      problems('[window]\nhost = "0.0.0.0"\n').join(),
      /line 2: 'window.host': unknown setting/,
    )
  })

  it('refuses the old [clones] repository entries as unknown settings, naming the line', () => {
    assert.deepEqual(problems('[clones]\n"acme/api" = "/Users/me/src/api"\n'), [
      "line 2: 'clones.acme/api': unknown setting",
    ])
    assert.deepEqual(problems('[clones]\nmax_gib = 3\n"A/B" = "/x"\n'), [
      "line 3: 'clones.A/B': unknown setting",
    ])
  })

  it('names the line of a syntax error and nothing else', () => {
    assert.deepEqual(problems('[watch]\nallow = all\n'), [
      "line 2: 'watch.allow': the value is not understood: write true or false, a number, text in quotes or a list of text in quotes",
    ])
  })

  it('finds the line of a key the watcher reads', () => {
    assert.match(problems('[watch]\nallow = "some"\n').join(), /^line 2: 'watch\.allow'/)
  })
  it('never prints text from the file in a syntax error unless it is a setting PRowlet knows', () => {
    for (const text of [
      '"https://hook.example/T0KEN"\n',
      'supersecrettoken123\n',
      '"T0KEN" = 3 4\n',
    ]) {
      for (const line of problems(text)) {
        assert.ok(!line.includes('T0KEN') && !line.includes('supersecret'), line)
      }
    }
    assert.deepEqual(problems('"https://hook.example/T0KEN"\n'), [
      'line 1: a line that is not `key = value`',
    ])
    assert.deepEqual(problems('[watch]\nallow = "all" "x"\n'), [
      "line 2: 'watch.allow': unexpected text after the value",
    ])
  })

  it('puts a line number on an error about a repository table', () => {
    assert.match(problems('[watch]\nallow = "list"\n[repos."not a repo"]\n')[0] ?? '', /^line 3: /)
    assert.match(problems('[repos."acme/api"]\nlane = "x"\n')[0] ?? '', /^line 2: /)
  })

  it('accepts the documented example configuration', () => {
    const config = load(EXAMPLE_CONFIG)
    const api = config.watch.repos.find((r) => r.pattern === 'acme/api')?.settings
    assert.equal(api?.approve, true)
    assert.equal(api?.acceptStaleApproval, true)
  })

  it('reads accept_stale_approval with its line number, and refuses anything but true or false', () => {
    const config = load('[repos."acme/api"]\naccept_stale_approval = false\n')
    assert.equal(config.watch.repos[0]?.settings.acceptStaleApproval, false)
    const bad = problems('[repos."acme/api"]\naccept_stale_approval = "yes"\n')
    assert.equal(bad.length, 1)
    assert.match(bad[0] ?? '', /^line 2: .*accept_stale_approval' must be true or false/)
  })
})

describe('the [github] table', () => {
  it('is required: a file without an account is refused with one fixed sentence, whatever else it holds', () => {
    const sentence =
      'config.toml does not say which GitHub account PRowlet acts as: run `prowlet init`'
    for (const text of ['', '[github]\n', '[watch]\nallow = "list"\n']) {
      const r = resolveConfig(text, LA)
      assert.ok(!r.ok, text)
      assert.deepEqual(r.issues.map(describeIssue), [sentence], text)
    }
  })

  it('is read as unpinned only by the init reader, which tells an old file from a broken one', () => {
    const old = resolveUnpinnedConfig('[watch]\nallow = "list"\n', LA)
    assert.ok(old.ok)
    assert.equal(old.config.github.account, null)
    assert.ok(!resolveUnpinnedConfig('[nope]\n', LA).ok)
    const set = resolveUnpinnedConfig('[github]\naccount = "octo-owner"\n', LA)
    assert.ok(set.ok)
    assert.equal(set.config.github.account, 'octo-owner')
  })

  it('reads a pinned login, hyphens, underscores and digits included', () => {
    for (const login of ['octo-owner', 'octo_owner', 'a', 'A1-b2-c3', 'x'.repeat(39), '9lives']) {
      assert.deepEqual(load(`[github]\naccount = "${login}"\n`).github, { account: login }, login)
    }
  })

  it('refuses a login GitHub would not allow, naming the key and never repeating the value', () => {
    for (const login of [
      '',
      '-octo',
      '_octo',
      'octo owner',
      'x'.repeat(40),
      'octo/owner',
      '@octo',
      'octo\\n',
    ]) {
      const found = problems(`[github]\naccount = "${login}"\n`)
      assert.equal(found.length, 1, login)
      assert.match(found[0] ?? '', /^line 2: 'github.account': must be a GitHub login in quotes/)
      assert.equal((found[0] ?? '').includes('octo'), false)
    }
  })

  it('refuses a login that is not text, an unknown key and a table in the wrong place', () => {
    assert.match(
      problems('[github]\naccount = 5\n')[0] ?? '',
      /'github.account': must be a GitHub login/,
    )
    assert.deepEqual(problems('[github]\nuser = "octo"\n'), [
      "line 2: 'github.user': unknown setting",
    ])
    assert.deepEqual(problems('github = "octo"\n'), ["line 1: 'github': 'github' must be a table"])
  })
})

describe('the [limits] table', () => {
  it('reads reserve_requests: unset and 0 mean no reserve, a whole number sets one, anything else is refused', () => {
    assert.equal(load('').limits.reserveRequests, null)
    assert.equal(load('[limits]\nreserve_requests = 0\n').limits.reserveRequests, null)
    assert.equal(load('[limits]\nreserve_requests = 500\n').limits.reserveRequests, 500)
    for (const bad of ['-1', '1.5', '"500"', 'true']) {
      assert.deepEqual(problems(`[limits]\nreserve_requests = ${bad}\n`), [
        "line 2: 'limits.reserve_requests': must be a whole number, or 0 for no limit",
      ])
    }
  })

  const KEYS = Object.entries(LIMIT_KEYS) as [keyof typeof LIMITS_UNTIL_SET, string][]

  it('has no limit for a missing table or a missing key, except the default size of the instruction files', () => {
    assert.deepEqual(load('[limits]\n').limits, LIMITS_UNTIL_SET)
    assert.deepEqual(load('[limits]\nmax_diff_chars = 7\n').limits, {
      ...LIMITS_UNTIL_SET,
      maxDiffChars: 7,
    })
  })

  for (const [field, key] of KEYS.filter(([, key]) => key !== 'reserved_non_approval_pulls')) {
    it(`reads ${key}: a value is the limit, 0 is none, anything else is refused`, () => {
      assert.equal(load(`[limits]\n${key} = 12\n`).limits[field], 12)
      assert.equal(load(`[limits]\n${key} = 0\n`).limits[field], null)
      assert.equal(load(`[limits]\n${key} = 99999999\n`).limits[field], 99999999, 'no ceiling')
      for (const bad of ['-1', '1.5', '"5"', 'true', '["a"]']) {
        assert.deepEqual(problems(`[limits]\n${key} = ${bad}\n`), [
          `line 2: 'limits.${key}': must be a whole number, or 0 for no limit`,
        ])
      }
    })
  }

  it('reads reserved_non_approval_pulls with pulls_per_pass: a value, 0 for none, anything else refused', () => {
    const read = (value: string) =>
      load(`[limits]\npulls_per_pass = 100\nreserved_non_approval_pulls = ${value}\n`).limits
        .reservedNonApprovalPulls
    assert.equal(read('20'), 20)
    assert.equal(read('0'), null)
    for (const bad of ['-1', '1.5', '"5"', 'true']) {
      assert.deepEqual(
        problems(`[limits]\npulls_per_pass = 100\nreserved_non_approval_pulls = ${bad}\n`),
        ["line 3: 'limits.reserved_non_approval_pulls': must be a whole number, or 0 for no limit"],
      )
    }
  })

  it('wants reserved_non_approval_pulls to go with pulls_per_pass and not exceed it', () => {
    assert.deepEqual(problems('[limits]\nreserved_non_approval_pulls = 5\n'), [
      "line 2: 'limits.reserved_non_approval_pulls': has no effect without pulls_per_pass; set both or neither",
    ])
    assert.deepEqual(
      problems('[limits]\npulls_per_pass = 10\nreserved_non_approval_pulls = 11\n'),
      ["line 3: 'limits.reserved_non_approval_pulls': cannot be more than pulls_per_pass"],
    )
    const ok = load('[limits]\npulls_per_pass = 10\nreserved_non_approval_pulls = 10\n').limits
    assert.deepEqual([ok.pullsPerPass, ok.reservedNonApprovalPulls], [10, 10])
  })

  it('refuses a key it does not know and a table of the wrong shape', () => {
    assert.deepEqual(problems('[limits]\nmax_diff_lines = 5\n'), [
      "line 2: 'limits.max_diff_lines': unknown setting",
    ])
    assert.deepEqual(problems('limits = 5\n'), ["line 1: 'limits': 'limits' must be a table"])
  })
})

describe('the [timeouts] and [retries] tables', () => {
  it('keep the built-in values: 20 minutes for the trace, 15 for a lens, 5 for the top-up, 10 each for the cross-examination, the refuter and the tie-break, 10 and 30 for git, 3, 3 and 5 tries', () => {
    assert.deepEqual(DEFAULT_TIMEOUTS, {
      traceMs: 20 * 60_000,
      lensMs: 15 * 60_000,
      topupMs: 5 * 60_000,
      crossMs: 10 * 60_000,
      verifyMs: 10 * 60_000,
      tiebreakMs: 10 * 60_000,
      askMs: 10 * 60_000,
      gitNetworkMs: 10 * 60_000,
      cloneMs: 30 * 60_000,
    })
    assert.deepEqual(DEFAULT_RETRIES, { claimAttempts: 3, readAttempts: 3, usageLimitRepeats: 5 })
    assert.deepEqual(load('[timeouts]\n[retries]\n').timeouts, DEFAULT_TIMEOUTS)
    assert.deepEqual(load('[timeouts]\n[retries]\n').retries, DEFAULT_RETRIES)
  })

  for (const [field, key] of Object.entries(TIMEOUT_KEYS)) {
    it(`reads ${key} as minutes above 0`, () => {
      const read = (text: string) => load(text).timeouts[field as keyof typeof DEFAULT_TIMEOUTS]
      assert.equal(read(`[timeouts]\n${key} = 90\n`), 90 * 60_000)
      assert.equal(read(`[timeouts]\n${key} = 0.5\n`), 30_000)
      assert.equal(read(`[timeouts]\n${key} = 35791\n`), 35791 * 60_000, 'the timer limit itself')
      for (const over of ['35792', '50000', '1e9']) {
        assert.deepEqual(problems(`[timeouts]\n${key} = ${over}\n`), [
          `line 2: 'timeouts.${key}': must be at most 35791 minutes (Node's timer limit)`,
        ])
      }
      for (const bad of ['0', '-1', '"5"', 'true']) {
        assert.deepEqual(problems(`[timeouts]\n${key} = ${bad}\n`), [
          `line 2: 'timeouts.${key}': must be a number of minutes above 0`,
        ])
      }
    })
  }

  for (const [field, key] of Object.entries(RETRY_KEYS)) {
    it(`reads ${key} as a whole number of tries, 1 or more`, () => {
      const read = (text: string) => load(text).retries[field as keyof typeof DEFAULT_RETRIES]
      assert.equal(read(`[retries]\n${key} = 1\n`), 1)
      assert.equal(read(`[retries]\n${key} = 50\n`), 50)
      for (const bad of ['0', '-1', '2.5', '"3"', 'true']) {
        assert.deepEqual(problems(`[retries]\n${key} = ${bad}\n`), [
          `line 2: 'retries.${key}': must be a whole number, 1 or more`,
        ])
      }
    })
  }

  it('refuse a key nobody reads and a table of the wrong shape', () => {
    assert.deepEqual(problems('[timeouts]\nreviewer_minutes = 10\n'), [
      "line 2: 'timeouts.reviewer_minutes': unknown setting",
    ])
    assert.deepEqual(problems('[retries]\nbreaker = 3\n'), [
      "line 2: 'retries.breaker': unknown setting",
    ])
    assert.deepEqual(problems('timeouts = 5\n'), ["line 1: 'timeouts': 'timeouts' must be a table"])
  })
})

describe('the chat settings', () => {
  const ASK_SENTENCES: Record<string, string> = {
    'schedule.ask_stream': 'must be true or false',
    'schedule.ask_model':
      'must be a model alias or name of up to 100 letters, digits, dots, dashes, underscores, colons and square brackets, such as "sonnet" or "opus[1m]"',
    'schedule.ask_budget_usd': 'must be a number of dollars above 0',
    'limits.ask_scope': 'must be "changed_files" or "whole_tree"',
    'timeouts.ask_minutes': 'must be a number of minutes above 0',
  }
  const text = (key: string, value: string): string => {
    const [table, name] = key.split('.') as [string, string]
    return `[${table}]\n${name} = ${value}\n`
  }

  it('are off or at their defaults for an empty file', () => {
    const config = load('')
    assert.equal(config.schedule.askStream, true)
    assert.equal(config.schedule.askModel, null)
    assert.equal(config.schedule.askBudgetUsd, null)
    assert.equal(config.limits.askScope, 'changed_files')
    assert.equal(config.limits.asksPerDay, 50)
    assert.equal(load('[limits]\nasks_per_day = 0\n').limits.asksPerDay, null)
    assert.equal(config.timeouts.askMs, 10 * 60_000)
    assert.deepEqual(describeSettings(config), [])
  })

  it('round-trip: each of the nine keys is read and shown', () => {
    const config = load(
      `[schedule]
ask_stream = false
ask_model = "opus[1m]"
ask_budget_usd = 0.75
[limits]
ask_scope = "whole_tree"
asks_per_day = 12
ask_diff_chars = 80000
ask_conversation_entries = 30
ask_comment_chars = 1500
[timeouts]
ask_minutes = 4
`,
    )
    assert.equal(config.schedule.askStream, false)
    assert.equal(config.schedule.askModel, 'opus[1m]')
    assert.equal(config.schedule.askBudgetUsd, 0.75)
    assert.equal(config.limits.askScope, 'whole_tree')
    assert.equal(config.limits.asksPerDay, 12)
    assert.equal(config.limits.askDiffChars, 80000)
    assert.equal(config.limits.askConversationEntries, 30)
    assert.equal(config.limits.askCommentChars, 1500)
    assert.equal(config.timeouts.askMs, 4 * 60_000)
    assert.deepEqual(describeSettings(config), [
      'asks_per_day = 12',
      'ask_diff_chars = 80000',
      'ask_conversation_entries = 30',
      'ask_comment_chars = 1500',
      'ask_scope = "whole_tree"',
      'ask_stream = false',
      'ask_model = "opus[1m]"',
      'ask_budget_usd = 0.75',
      'ask_minutes = 4',
    ])
  })

  it('shows the defaults written out as nothing', () => {
    const config = load(
      '[schedule]\nask_stream = true\n[limits]\nask_scope = "changed_files"\n[timeouts]\nask_minutes = 10\n',
    )
    assert.deepEqual(describeSettings(config), [])
  })

  for (const [key, sentence] of Object.entries(ASK_SENTENCES)) {
    const bads: Record<string, string[]> = {
      'schedule.ask_stream': ['"yes"', '1'],
      'schedule.ask_model': ['"-x"', '"two words"', '5', '""'],
      'schedule.ask_budget_usd': ['0', '-1', '"5"', 'true'],
      'limits.ask_scope': ['"all"', '"Changed_Files"', 'true', '1'],
      'timeouts.ask_minutes': ['0', '-1', '"5"', 'true'],
    }
    it(`refuses a bad ${key} with its fixed sentence`, () => {
      for (const bad of bads[key] as string[]) {
        assert.deepEqual(problems(text(key, bad)), [`line 2: '${key}': ${sentence}`])
      }
    })
  }

  it('refuses an ask_minutes above the timer limit', () => {
    assert.deepEqual(problems('[timeouts]\nask_minutes = 35792\n'), [
      "line 2: 'timeouts.ask_minutes': must be at most 35791 minutes (Node's timer limit)",
    ])
  })

  it('refuses the count keys that are not whole numbers, as the other limits do', () => {
    for (const key of [
      'asks_per_day',
      'ask_diff_chars',
      'ask_conversation_entries',
      'ask_comment_chars',
    ]) {
      assert.deepEqual(problems(`[limits]\n${key} = 1.5\n`), [
        `line 2: 'limits.${key}': must be a whole number, or 0 for no limit`,
      ])
    }
  })

  it('still refuses a nearby key nobody reads', () => {
    assert.deepEqual(problems('[limits]\nask_scopes = "whole_tree"\n'), [
      "line 2: 'limits.ask_scopes': unknown setting",
    ])
    assert.deepEqual(problems('[schedule]\nask_budget = 1\n'), [
      "line 2: 'schedule.ask_budget': unknown setting",
    ])
  })
})

const DEFAULT_REVIEW = {
  trace: true,
  traceModel: 'opus',
  tiebreakModel: 'opus',
  effort: 'medium',
  traceEffort: 'medium',
  approvalTraceEffort: 'xhigh',
  tiebreakEffort: 'xhigh',
  lensesDisagree: 'tiebreak',
  bigMinLines: 3000,
  bigMinFiles: 100,
  bigReviewBudgetUsd: 30,
  lookups: false,
}

describe('the [review] table', () => {
  it('runs the trace on opus unless told otherwise, and lists nothing while the settings are the defaults', () => {
    assert.deepEqual(load('').review, DEFAULT_REVIEW)
    assert.deepEqual(load('[review]\n').review, DEFAULT_REVIEW)
    assert.deepEqual(describeSettings(load('[review]\n')), [])
  })

  it('reads trace and trace_model, and shows only what differs', () => {
    const config = load('[review]\ntrace = false\ntrace_model = "opus[1m]"\n')
    assert.deepEqual(config.review, { ...DEFAULT_REVIEW, trace: false, traceModel: 'opus[1m]' })
    assert.deepEqual(describeSettings(config), [
      'review.trace = false',
      'review.trace_model = "opus[1m]"',
    ])
  })

  it('reads trace_model = "review_model" as following the lenses, and describes it', () => {
    const config = load('[review]\ntrace_model = "review_model"\n')
    assert.deepEqual(config.review, { ...DEFAULT_REVIEW, traceModel: null })
    assert.deepEqual(describeSettings(config), ['review.trace_model = "review_model"'])
  })

  it('refuses an empty trace_model and names "review_model" among the allowed values', () => {
    assert.deepEqual(problems('[review]\ntrace_model = ""\n'), [
      `line 2: 'review.trace_model': must be "review_model" (the lenses' model) or a model alias or name of up to 100 letters, digits, dots, dashes, underscores, colons and square brackets, such as "opus" or "opus[1m]"`,
    ])
  })

  it('refuses a trace that is not a switch, a model that is not a plain name, a key nobody reads and a table of the wrong shape', () => {
    assert.deepEqual(problems('[review]\ntrace = "yes"\n'), [
      "line 2: 'review.trace': must be true or false (without quotes)",
    ])
    assert.equal(problems('[review]\ntrace_model = "a b"\n').length, 1)
    assert.deepEqual(problems('[review]\ndepth = 3\n'), ["line 2: 'review.depth': unknown setting"])
    assert.deepEqual(problems('review = 5\n'), ["line 1: 'review': 'review' must be a table"])
  })
})

describe('the effort settings', () => {
  for (const [key, setting] of [
    ['effort', 'effort'],
    ['trace_effort', 'traceEffort'],
    ['approval_trace_effort', 'approvalTraceEffort'],
    ['tiebreak_effort', 'tiebreakEffort'],
  ] as const) {
    it(`reads ${key} at every level, on its own, and describes what differs`, () => {
      for (const level of ['low', 'medium', 'high', 'xhigh', 'max']) {
        const config = load(`[review]\n${key} = "${level}"\n`)
        assert.deepEqual(config.review, { ...DEFAULT_REVIEW, [setting]: level })
        assert.deepEqual(
          describeSettings(config),
          DEFAULT_REVIEW[setting] === level ? [] : [`review.${key} = "${level}"`],
        )
      }
    })

    it(`refuses a ${key} that is not a level`, () => {
      for (const bad of ['""', '"ultra"', '"Medium"', '3', 'true']) {
        assert.deepEqual(problems(`[review]\n${key} = ${bad}\n`), [
          `line 2: 'review.${key}': must be one of "low", "medium", "high", "xhigh", "max"`,
        ])
      }
    })
  }
})

describe('the tie-break settings', () => {
  it('settle split findings on opus unless told otherwise, and list nothing while they are the defaults', () => {
    const config = load('')
    assert.equal(config.review.tiebreakModel, 'opus')
    assert.equal(config.review.lensesDisagree, 'tiebreak')
    assert.deepEqual(describeSettings(load('[needs_you]\n[review]\n')), [])
  })

  it('reads tiebreak_model and lenses_disagree, and shows only what differs', () => {
    const config = load(
      '[review]\ntiebreak_model = "sonnet"\n[needs_you]\nlenses_disagree = "hold"\n',
    )
    assert.deepEqual(config.review, {
      ...DEFAULT_REVIEW,
      tiebreakModel: 'sonnet',
      lensesDisagree: 'hold',
    })
    assert.deepEqual(describeSettings(config), [
      'review.tiebreak_model = "sonnet"',
      'needs_you.lenses_disagree = "hold"',
    ])
    assert.deepEqual(describeSettings(load('[needs_you]\nlenses_disagree = "tiebreak"\n')), [])
  })

  it('reads tiebreak_model = "review_model" as following the lenses, and describes it', () => {
    const config = load('[review]\ntiebreak_model = "review_model"\n')
    assert.equal(config.review.tiebreakModel, null)
    assert.deepEqual(describeSettings(config), ['review.tiebreak_model = "review_model"'])
  })

  it('reads tiebreak_minutes like the other time limits', () => {
    assert.equal(load('[timeouts]\ntiebreak_minutes = 3\n').timeouts.tiebreakMs, 3 * 60_000)
    assert.deepEqual(problems('[timeouts]\ntiebreak_minutes = 0\n'), [
      "line 2: 'timeouts.tiebreak_minutes': must be a number of minutes above 0",
    ])
  })

  it('refuses a bad model with the trace_model message, and a bad lenses_disagree, a key nobody reads and a table of the wrong shape', () => {
    assert.deepEqual(problems('[review]\ntiebreak_model = ""\n'), [
      `line 2: 'review.tiebreak_model': must be "review_model" (the lenses' model) or a model alias or name of up to 100 letters, digits, dots, dashes, underscores, colons and square brackets, such as "opus" or "opus[1m]"`,
    ])
    assert.deepEqual(problems('[needs_you]\nlenses_disagree = "ask"\n'), [
      `line 2: 'needs_you.lenses_disagree': must be "tiebreak" (a judge pass settles them) or "hold" (no judge pass)`,
    ])
    assert.equal(problems('[needs_you]\nlenses_disagree = true\n').length, 1)
    assert.deepEqual(problems('[needs_you]\nsplit = "x"\n'), [
      "line 2: 'needs_you.split': unknown setting",
    ])
    assert.deepEqual(problems('needs_you = 5\n'), [
      "line 1: 'needs_you': 'needs_you' must be a table",
    ])
  })
})

describe('the [rereview] table', () => {
  it('keeps closed pull requests’ records for 7 days unless told otherwise', () => {
    const defaults = { keepReviewDays: 7, onNewCommits: true, quietMinutes: 10 }
    assert.deepEqual(load('').rereview, defaults)
    assert.deepEqual(load('[rereview]\n').rereview, defaults)
  })

  it('reads keep_review_days as whole days, and 0 as for ever', () => {
    assert.equal(load('[rereview]\nkeep_review_days = 30\n').rereview.keepReviewDays, 30)
    assert.equal(load('[rereview]\nkeep_review_days = 1\n').rereview.keepReviewDays, 1)
    assert.equal(load('[rereview]\nkeep_review_days = 0\n').rereview.keepReviewDays, 0)
    assert.equal(load('[rereview]\nkeep_review_days = 36500\n').rereview.keepReviewDays, 36500)
  })

  it('brings a pull request back on new commits after 10 quiet minutes unless told otherwise', () => {
    assert.equal(load('[rereview]\non_new_commits = false\n').rereview.onNewCommits, false)
    assert.equal(load('[rereview]\non_new_commits = true\n').rereview.onNewCommits, true)
    assert.equal(load('[rereview]\nquiet_minutes = 0\n').rereview.quietMinutes, 0)
    assert.equal(load('[rereview]\nquiet_minutes = 1440\n').rereview.quietMinutes, 1440)
    assert.deepEqual(load('[rereview]\nquiet_minutes = 30\n').rereview, {
      keepReviewDays: 7,
      onNewCommits: true,
      quietMinutes: 30,
    })
  })

  it('refuses a quiet period that is not 0 to 1440 whole minutes, and an on_new_commits that is not true or false', () => {
    for (const bad of ['-1', '1.5', '"10"', 'true', '1441']) {
      assert.deepEqual(problems(`[rereview]\nquiet_minutes = ${bad}\n`), [
        "line 2: 'rereview.quiet_minutes': must be a whole number of minutes from 0 to 1440",
      ])
    }
    for (const bad of ['1', '"true"', '"no"']) {
      assert.deepEqual(problems(`[rereview]\non_new_commits = ${bad}\n`), [
        "line 2: 'rereview.on_new_commits': must be true or false",
      ])
    }
  })

  it('refuses a value that is not a whole number of days, a key it does not know and a table of the wrong shape', () => {
    for (const bad of ['-1', '1.5', '"7"', 'true', '36501']) {
      assert.deepEqual(problems(`[rereview]\nkeep_review_days = ${bad}\n`), [
        "line 2: 'rereview.keep_review_days': must be a whole number of days from 0 to 36500, or 0 to keep them for ever",
      ])
    }
    assert.deepEqual(problems('[rereview]\nkeep_days = 7\n'), [
      "line 2: 'rereview.keep_days': unknown setting",
    ])
    assert.deepEqual(problems('rereview = 7\n'), ["line 1: 'rereview': 'rereview' must be a table"])
  })
})

describe('the [publishing] table', () => {
  const DEFAULTS = {
    foldDuplicates: true,
    foldNits: true,
    fixFirst: true,
    nitDetail: 'title',
    diagrams: true,
    footerStyle: 'full',
  }

  it('folds duplicates and nits, shows a nit by its title and keeps diagrams unless told otherwise, and shows only a changed setting', () => {
    assert.deepEqual(load('').publishing, DEFAULTS)
    assert.deepEqual(load('[publishing]\n').publishing, DEFAULTS)
    assert.deepEqual(
      describeSettings(
        load(
          '[publishing]\nfold_duplicates = true\nfold_nits = true\nnit_detail = "title"\ndiagrams = true\n',
        ),
      ),
      [],
    )
    const off = load('[publishing]\nfold_duplicates = false\n')
    assert.deepEqual(off.publishing, { ...DEFAULTS, foldDuplicates: false })
    assert.deepEqual(describeSettings(off), ['publishing.fold_duplicates = false'])
    const changed = load('[publishing]\nnit_detail = "full"\ndiagrams = false\n')
    assert.deepEqual(changed.publishing, { ...DEFAULTS, nitDetail: 'full', diagrams: false })
    assert.deepEqual(describeSettings(changed), [
      'publishing.nit_detail = "full"',
      'publishing.diagrams = false',
    ])
    const sentence = load('[publishing]\nnit_detail = "short"\nfold_nits = false\n')
    assert.deepEqual(sentence.publishing, { ...DEFAULTS, foldNits: false, nitDetail: 'short' })
    assert.deepEqual(describeSettings(sentence), [
      'publishing.fold_nits = false',
      'publishing.nit_detail = "short"',
    ])
  })

  it('refuses a fold_nits that is not true or false', () => {
    for (const bad of ['"yes"', '1', '"false"']) {
      assert.deepEqual(problems(`[publishing]\nfold_nits = ${bad}\n`), [
        "line 2: 'publishing.fold_nits': must be true or false (without quotes)",
      ])
    }
  })

  it('refuses a nit_detail that is not "short", "title" or "full", and a diagrams value that is not true or false', () => {
    for (const bad of ['"brief"', 'true', '1', '"TITLE"']) {
      assert.deepEqual(problems(`[publishing]\nnit_detail = ${bad}\n`), [
        `line 2: 'publishing.nit_detail': must be "short", "title" or "full"`,
      ])
    }
    for (const bad of ['"yes"', '1']) {
      assert.deepEqual(problems(`[publishing]\ndiagrams = ${bad}\n`), [
        "line 2: 'publishing.diagrams': must be true or false (without quotes)",
      ])
    }
  })

  it('refuses a value that is not true or false, an unknown key and a table of the wrong shape', () => {
    for (const bad of ['"yes"', '1', '"false"']) {
      assert.deepEqual(problems(`[publishing]\nfold_duplicates = ${bad}\n`), [
        "line 2: 'publishing.fold_duplicates': must be true or false (without quotes)",
      ])
    }
    assert.deepEqual(problems('[publishing]\nfold = false\n'), [
      "line 2: 'publishing.fold': unknown setting",
    ])
    assert.deepEqual(problems('publishing = 7\n'), [
      "line 1: 'publishing': 'publishing' must be a table",
    ])
  })
})
