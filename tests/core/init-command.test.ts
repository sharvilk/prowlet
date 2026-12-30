// `prowlet init` through the command line, on a machine in memory: every way it can end, with its
// exit code and its sentences.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { resolveConfig } from '../../src/core/config.js'
import { CONFIG, HOOK, LOG, PLIST, TOKEN, UNIT, ran, rig } from '../setup-rig.js'

const FLAGS = ['init', '--yes', '--repos', 'Octo/App,octo/*']

const IN_ARGUMENTS =
  'prowlet: a webhook address can be a secret, and `--webhook <url>` leaves it in the process list; `--webhook -` or PROWLET_WEBHOOK keeps it out\n'

describe('init: configured and running', () => {
  it('writes the config (0600), loads the LaunchAgent, sees the first pass and exits 0', async () => {
    const r = await rig({ passOnSleep: 2 })
    const { code, out, err } = await r.prowlet(...FLAGS, '--webhook', HOOK)
    assert.equal(code, 0, err)
    // one line, which never repeats the address
    assert.equal(err, IN_ARGUMENTS)
    assert.deepEqual(r.files.files.get(CONFIG)?.mode, 0o600)
    const text = r.files.files.get(CONFIG)?.text ?? ''
    assert.equal(
      text,
      [
        '# PRowlet settings, written by `prowlet init`. A key that is not here has its default.',
        '[watch]',
        'allow = "list"',
        '',
        '[schedule]',
        'wait_for_interactive = false',
        '',
        '[notify]',
        'macos = true',
        `webhook = "${HOOK}"`,
        '',
        '[github]',
        'account = "octo-cat"',
        '',
        '[repos."octo/app"]',
        '',
        '[repos."octo/*"]',
        '',
      ].join('\n'),
    )
    assert.ok(resolveConfig(text, 'UTC').ok, 'the file reads back with the strict reader')
    assert.ok(out.includes('✔ GitHub: signed in as @octo-cat'))
    assert.ok(out.includes('✔ Claude: signed in as me@example.com'))
    assert.ok(out.includes('PRowlet is running; its first check is done'))
    assert.ok(r.calls.includes(`launchctl bootstrap gui/501 ${PLIST}`))
    assert.ok(r.files.files.has(PLIST))
  })

  it('names an enterprise-managed login with an underscore, and nothing for one that cannot be a login', async () => {
    const as = (account: string) =>
      ran(
        0,
        `github.com\n  ✓ Logged in to github.com account ${account} (keyring)\n  - Token scopes: 'gist', 'read:org', 'repo'\n`,
      )
    const managed = await rig({ passOnSleep: 1, gh: as('jdoe_acme') })
    assert.ok((await managed.prowlet(...FLAGS)).out.includes('✔ GitHub: signed in as @jdoe_acme'))
    const odd = await rig({ passOnSleep: 1, gh: as('_jdoe') })
    assert.ok((await odd.prowlet(...FLAGS)).out.includes('✔ GitHub: signed in\n'))
    const long = await rig({ passOnSleep: 1, gh: as('j'.repeat(40)) })
    assert.ok((await long.prowlet(...FLAGS)).out.includes('✔ GitHub: signed in\n'))
    const longest = await rig({ passOnSleep: 1, gh: as('j'.repeat(39)) })
    assert.ok((await longest.prowlet(...FLAGS)).out.includes(`signed in as @${'j'.repeat(39)}`))
  })

  it('never prints a token or the webhook address', async () => {
    const r = await rig({ passOnSleep: 1 })
    const { out, err } = await r.prowlet(...FLAGS, '--webhook', HOOK)
    for (const text of [out, err]) {
      assert.ok(!text.includes(TOKEN))
      assert.ok(!text.includes('SECRETPATH'))
    }
  })

  it('states each data flow once, and says a webhook gets the titles and summaries', async () => {
    const r = await rig({ passOnSleep: 1 })
    const { out } = await r.prowlet(...FLAGS, '--webhook', HOOK)
    assert.equal(out.split('Code: each review sends').length, 2)
    assert.ok(out.includes('to Anthropic through your own `claude`'))
    assert.ok(out.includes('Titles and summaries: sent to your webhook.'))
    assert.ok(out.includes('`cleanupPeriodDays` setting, 30 days by default'))
    assert.ok(out.includes('Reviews do not wait for your own Claude sessions.'))
    assert.ok(out.includes('the same for every repository'))
  })

  it('says no title or summary leaves when there is no webhook', async () => {
    const r = await rig({ passOnSleep: 1 })
    const { out } = await r.prowlet(...FLAGS)
    assert.ok(out.includes('no webhook is set, so none are sent anywhere'))
  })

  it('uses a systemd user unit on Linux', async () => {
    const r = await rig({ platform: 'linux', files: { '/run/systemd/system': '' }, passOnSleep: 1 })
    const { code, err } = await r.prowlet(...FLAGS)
    assert.equal(code, 0, err)
    assert.ok(r.files.files.has(UNIT))
    assert.ok(r.calls.includes('systemctl --user daemon-reload'))
    assert.ok(r.calls.includes('systemctl --user enable --now prowlet.service'))
    assert.ok((r.files.files.get(CONFIG)?.text ?? '').includes('macos = false'))
  })
})

describe('init: repositories given as links', () => {
  it('takes a repository page, an SSH remote and an owner pattern in one list', async () => {
    const r = await rig({ passOnSleep: 2 })
    const list =
      'https://github.com/Octo/App.git, git@github.com:octo/Lib.git,ssh://git@github.com/octo/tool.git,octo/*'
    const { code, err } = await r.prowlet('init', '--yes', '--repos', list)
    assert.equal(code, 0, err)
    const text = r.files.files.get(CONFIG)?.text ?? ''
    for (const repo of ['octo/app', 'octo/lib', 'octo/tool', 'octo/*']) {
      assert.ok(text.includes(`[repos."${repo}"]`), repo)
    }
  })

  it('takes a repository link typed at the question', async () => {
    const r = await rig({
      interactive: true,
      answers: ['https://github.com/Octo/App, git@github.com:octo/lib.git', '', 'n', 'n'],
    })
    const { code, err } = await r.prowlet('init')
    assert.equal(code, 0, err)
    const text = r.files.files.get(CONFIG)?.text ?? ''
    assert.ok(text.includes('[repos."octo/app"]') && text.includes('[repos."octo/lib"]'))
  })

  it('refuses a pull request link typed at the question, with its own sentence', async () => {
    const r = await rig({
      interactive: true,
      answers: ['https://github.com/octo/app/pull/5'],
    })
    const { code, err } = await r.prowlet('init')
    assert.equal(code, 2)
    assert.ok(
      err.includes(
        'prowlet: that is a pull request link; give the repository instead, as owner/repo\n',
      ),
    )
    assert.ok(!r.files.files.has(CONFIG))
  })

  it('refuses a repository on another host in --repos with the host sentence', async () => {
    const r = await rig()
    for (const list of ['https://gitlab.com/octo/app', 'octo/x,git@gitlab.com:octo/app.git']) {
      const { code, err } = await r.prowlet('init', '--yes', '--repos', list)
      assert.equal(code, 2)
      assert.equal(err, 'prowlet: PRowlet reviews pull requests on github.com only\n')
    }
  })

  it('says links and SSH remotes work when --repos is malformed or missing', async () => {
    const r = await rig()
    const bad = await r.prowlet('init', '--yes', '--repos', 'octo')
    assert.equal(
      bad.err,
      'prowlet: --repos must be a comma-separated list of owner/name or owner/* entries, or repository links or SSH remotes\n',
    )
    const none = await r.prowlet('init', '--yes')
    assert.equal(
      none.err,
      'prowlet: init needs the repositories to watch: pass --repos "owner/name,owner/*" (repository links and SSH remotes work too)\n',
    )
  })

  it('refuses a pull request link where repositories are listed, with its own sentence', async () => {
    const r = await rig()
    const { code, err } = await r.prowlet(
      'init',
      '--yes',
      '--repos',
      'https://github.com/octo/app/pull/5',
    )
    assert.equal(code, 2)
    assert.equal(
      err,
      'prowlet: that is a pull request link; give the repository instead, as owner/repo\n',
    )
    assert.ok(!r.files.files.has(CONFIG))
  })
})

describe('init: configured, background skipped (exit 0)', () => {
  it('--no-service: no program touches the service', async () => {
    const r = await rig()
    const { code, out } = await r.prowlet(...FLAGS, '--no-service')
    assert.equal(code, 0)
    assert.ok(out.includes('Configured. Not running in the background: --no-service was given.'))
    assert.ok(out.includes('`prowlet start`'))
    assert.ok(!r.files.files.has(PLIST))
    assert.ok(!r.calls.some((c) => c.startsWith('launchctl')))
    assert.ok(r.files.files.has(CONFIG))
  })

  it('not at a terminal without --yes: configures and prints the command to install later', async () => {
    const r = await rig()
    const { code, out } = await r.prowlet('init', '--repos', 'octo/app')
    assert.equal(code, 0)
    assert.ok(
      out.includes('Not running in the background: not at a terminal, and --yes was not given.'),
    )
    assert.ok(out.includes('`prowlet service install`'))
    assert.ok(!r.files.files.has(PLIST))
  })

  it('an n answer at a terminal', async () => {
    const r = await rig({ interactive: true, answers: ['octo/app', '', 'n', 'n'] })
    const { code, out } = await r.prowlet('init')
    assert.equal(code, 0)
    assert.ok(out.includes('Not running in the background: you chose not to.'))
    assert.ok(!r.files.files.has(PLIST))
  })

  for (const [name, options, why] of [
    [
      'CI=true, even with --yes',
      { env: { CI: 'true' } },
      'CI=true: a CI runner is thrown away after the job',
    ],
    [
      'a container',
      { files: { '/.dockerenv': '' } },
      "this is a container; the container's own restart policy is the service",
    ],
    [
      'Windows',
      { platform: 'win32' },
      'Windows has no service support yet; use WSL with systemd, or Docker',
    ],
    [
      'Linux without systemd',
      { platform: 'linux' },
      'this Linux has no systemd; use cron with `prowlet run --once`, or Docker',
    ],
  ] as const) {
    it(`${name}`, async () => {
      const r = await rig(options)
      const { code, out } = await r.prowlet(...FLAGS)
      assert.equal(code, 0)
      assert.ok(out.includes(`Not running in the background: ${why}.`), out)
      assert.ok(!r.calls.some((c) => c.startsWith('launchctl') || c.startsWith('systemctl')))
    })
  }
})

describe('init: a check failed before anything was written (exit 1)', () => {
  const cases: [string, Parameters<typeof rig>[0], string][] = [
    [
      'gh not found',
      { tools: { git: '/usr/bin/git', claude: '/c/claude' } },
      'GitHub: `gh` was not found; install it (https://cli.github.com), then run `gh auth login`',
    ],
    [
      'gh not signed in',
      { gh: ran(1, '', 'You are not logged into any GitHub hosts.') },
      'GitHub: not signed in; run `gh auth login`',
    ],
    [
      'a token without repo',
      {
        gh: ran(
          0,
          "  ✓ Logged in to github.com account octo-cat\n  - Token scopes: 'gist', 'read:org'\n",
        ),
      },
      'GitHub: the token has no `repo` scope; run `gh auth refresh --scopes repo`',
    ],
    [
      'claude not found',
      { tools: { git: '/usr/bin/git', gh: '/g/gh' } },
      'Claude: `claude` was not found; install Claude Code, then run `claude auth login`',
    ],
    [
      'claude not signed in (exit)',
      { claude: ran(1) },
      'Claude: not signed in; run `claude auth login`',
    ],
    [
      'claude not signed in (status says so)',
      { claude: ran(0, '{"loggedIn":false}') },
      'Claude: not signed in; run `claude auth login`',
    ],
    [
      'git not found',
      { tools: { gh: '/g/gh', claude: '/c/claude' } },
      'git: `git` was not found; install it',
    ],
  ]
  for (const [name, options, sentence] of cases) {
    it(name, async () => {
      const r = await rig(options)
      const { code, out, err } = await r.prowlet(...FLAGS)
      assert.equal(code, 1)
      assert.ok(err.includes(`prowlet: ${sentence}\n`), err)
      assert.ok(err.includes('prowlet: nothing was written'))
      assert.equal(r.files.files.size, 0)
      assert.ok(!out.includes('What leaves this machine'))
    })
  }

  it('names every failed check, not only the first', async () => {
    const r = await rig({ gh: ran(1), claude: ran(1) })
    const { err } = await r.prowlet(...FLAGS)
    assert.ok(err.includes('GitHub: not signed in'))
    assert.ok(err.includes('Claude: not signed in'))
  })

  it('a token shown by gh status is never echoed even when a check fails', async () => {
    const r = await rig({ gh: ran(1, `Token: ${TOKEN}`, `bad ${TOKEN}`) })
    const { out, err } = await r.prowlet(...FLAGS)
    assert.ok(!out.includes(TOKEN) && !err.includes(TOKEN))
  })
})

describe('init: the webhook without the address in the arguments', () => {
  it('--webhook - reads one line from standard input', async () => {
    const r = await rig({ answers: [`${HOOK}\r`], passOnSleep: 1 })
    const { code, out, err } = await r.prowlet(...FLAGS, '--webhook', '-')
    assert.equal(code, 0)
    assert.ok(r.files.files.get(CONFIG)?.text.includes(`webhook = "${HOOK}"`))
    assert.ok(!out.includes('SECRETPATH') && !err.includes('SECRETPATH'))
    assert.ok(!r.calls.some((c) => c.includes('SECRETPATH')))
    assert.equal(err, '', 'nothing to say: the address is not in the arguments')
  })

  it('PROWLET_WEBHOOK is used when no flag is given, and the flag wins over it', async () => {
    const env = await rig({ env: { PROWLET_WEBHOOK: HOOK }, passOnSleep: 1 })
    const { code, out, err } = await env.prowlet(...FLAGS)
    assert.equal(code, 0)
    assert.ok(env.files.files.get(CONFIG)?.text.includes(`webhook = "${HOOK}"`))
    assert.ok(!out.includes('SECRETPATH') && !err.includes('SECRETPATH'))
    const both = await rig({ env: { PROWLET_WEBHOOK: HOOK }, passOnSleep: 1 })
    await both.prowlet(...FLAGS, '--webhook', '')
    assert.ok(both.files.files.get(CONFIG)?.text.includes('webhook = ""'))
  })

  it('an empty PROWLET_WEBHOOK is no webhook given', async () => {
    const r = await rig({ env: { PROWLET_WEBHOOK: '' }, passOnSleep: 1 })
    assert.equal((await r.prowlet(...FLAGS)).code, 0)
    assert.ok(r.files.files.get(CONFIG)?.text.includes('webhook = ""'))
  })

  it('a bad address from either is a usage error that names the source, never the address', async () => {
    const bad = 'http://hooks.example.com/SECRETPATH'
    const stdin = await rig({ answers: [bad] })
    const a = await stdin.prowlet(...FLAGS, '--webhook', '-')
    const env = await rig({ env: { PROWLET_WEBHOOK: bad } })
    const b = await env.prowlet(...FLAGS)
    assert.equal(a.code, 2)
    assert.equal(b.code, 2)
    assert.ok(a.err.startsWith('prowlet: --webhook - '), a.err)
    assert.ok(b.err.startsWith('prowlet: PROWLET_WEBHOOK '), b.err)
    for (const text of [a.err, b.err, a.out, b.out]) assert.ok(!text.includes('SECRETPATH'))
    assert.ok(!stdin.files.files.has(CONFIG) && !env.files.files.has(CONFIG))
  })

  it('--webhook - with nothing on standard input is a usage error', async () => {
    const r = await rig({ answers: [] })
    const { code, err } = await r.prowlet(...FLAGS, '--webhook', '-')
    assert.equal(code, 2)
    assert.ok(err.includes('needs the address as one line on standard input'))
  })

  it('the environment variable skips the webhook question at a terminal', async () => {
    const r = await rig({
      interactive: true,
      answers: ['octo/app', 'n'],
      env: { PROWLET_WEBHOOK: HOOK },
    })
    await r.prowlet('init')
    assert.ok(!r.terminal.asked.some((q) => q.startsWith('Webhook address')))
    assert.ok(r.files.files.get(CONFIG)?.text.includes(`webhook = "${HOOK}"`))
  })

  it('init --help text names both and warns that <url> shows the address', async () => {
    const r = await rig()
    const { out } = await r.prowlet('--help')
    assert.ok(out.includes('PROWLET_WEBHOOK'))
    assert.ok(out.includes('shows it to other programs'))
  })
})

describe('init: a usage error (exit 2)', () => {
  const USAGE =
    'prowlet: usage: prowlet init [--yes] [--webhook <url>|-] [--no-service] [--no-menubar] [--repos <list>]\n'
  for (const argv of [
    ['init', '--bogus'],
    ['init', '--repos'],
    ['init', '--webhook'],
    ['init', 'extra'],
  ]) {
    it(`${argv.slice(1).join(' ')}`, async () => {
      const r = await rig()
      const { code, err } = await r.prowlet(...argv)
      assert.equal(code, 2)
      assert.equal(err, USAGE)
      assert.equal(r.calls.length, 0)
    })
  }

  it('a malformed --repos', async () => {
    const r = await rig()
    const { code, err } = await r.prowlet('init', '--yes', '--repos', 'not-a-repo')
    assert.equal(code, 2)
    assert.equal(
      err,
      'prowlet: --repos must be a comma-separated list of owner/name or owner/* entries, or repository links or SSH remotes\n',
    )
  })

  it('a webhook that is not https, without repeating it', async () => {
    const r = await rig()
    const { code, err } = await r.prowlet(
      ...FLAGS,
      '--webhook',
      'http://hooks.example.com/SECRETPATH',
    )
    assert.equal(code, 2)
    assert.ok(err.startsWith('prowlet: --webhook must start with https://'))
    assert.ok(!err.includes('SECRETPATH'))
  })

  it('--yes with no config and no --repos', async () => {
    const r = await rig()
    const { code, err } = await r.prowlet('init', '--yes')
    assert.equal(code, 2)
    assert.equal(
      err,
      'prowlet: init needs the repositories to watch: pass --repos "owner/name,owner/*" (repository links and SSH remotes work too)\n',
    )
    assert.equal(r.calls.length, 0)
  })

  it('no terminal, no config and no --repos', async () => {
    const r = await rig()
    assert.equal((await r.prowlet('init')).code, 2)
  })

  it('root', async () => {
    const r = await rig({ uid: 0 })
    const { code, err } = await r.prowlet(...FLAGS)
    assert.equal(code, 2)
    assert.ok(err.startsWith('prowlet: run as yourself, not as root'))
    assert.equal(r.files.files.size, 0)
  })
})

describe('init: configured, but the background service failed (exit 3)', () => {
  it('a LaunchAgent that would not load', async () => {
    const r = await rig({ load: ran(5, '', 'Bootstrap failed: 5: Input/output error\n') })
    const { code, err } = await r.prowlet(...FLAGS)
    assert.equal(code, 3)
    assert.ok(
      err.includes(
        `configured ✔, background ✗: \`launchctl bootstrap\` failed (exit 5); the agent file is in place at ${PLIST} but macOS did not load it; check that PRowlet is allowed under Login Items in System Settings, then run this again. Fix it, then run \`prowlet service install\`.\n`,
      ),
      err,
    )
    assert.ok(err.includes(`The service's output goes to ${LOG}`))
    assert.ok(r.files.files.has(CONFIG), 'the config is kept')
  })

  it('no first pass within the wait', async () => {
    const r = await rig({ heartbeat: { waitMs: 10_000, pollMs: 2_000 } })
    const { code, err } = await r.prowlet(...FLAGS)
    assert.equal(code, 3)
    assert.ok(
      err.includes(
        `configured ✔, background ✗: installed but not running yet (check ${LOG}). Fix it, then run \`prowlet service install\`.\n`,
      ),
    )
    assert.equal(r.state.sleeps, 5)
  })

  it("a startup file that is not PRowlet's", async () => {
    const r = await rig({ files: { [PLIST]: '<plist>mine</plist>' } })
    const { code, err } = await r.prowlet(...FLAGS)
    assert.equal(code, 3)
    assert.ok(err.includes(`${PLIST} exists and PRowlet did not write it`))
    assert.equal(r.files.files.get(PLIST)?.text, '<plist>mine</plist>')
  })

  it('systemd user manager not running', async () => {
    const r = await rig({ platform: 'linux', files: { '/run/systemd/system': '' } })
    const run = r.ports.processes.run
    r.ports.processes.run = (file, args, o) =>
      args.includes('daemon-reload')
        ? Promise.resolve(ran(1, '', 'Failed to connect to bus'))
        : run(file, args, o)
    const { code, err } = await r.prowlet(...FLAGS)
    assert.equal(code, 3)
    assert.ok(err.includes('run `loginctl enable-linger tester`'))
  })
})

describe('init: the questions', () => {
  it('asks for the repositories and the webhook (saying what it sends), and the service defaults to yes', async () => {
    const r = await rig({
      interactive: true,
      answers: ['octo/app, octo/*', HOOK, '', '', ''],
      passOnSleep: 1,
    })
    const { code, out } = await r.prowlet('init')
    assert.equal(code, 0)
    assert.deepEqual(r.terminal.asked, [
      'Repositories to review (comma-separated owner/name, owner/* or links): ',
      'Webhook address (blank = none): ',
      'Review your own pull requests too? Only you see what it finds. [y/N] ',
      'Run PRowlet in the background now? [Y/n] ',
      'Add the PRowlet owl to your menu bar? [Y/n] ',
    ])
    assert.ok(out.includes('Never code, a token or the review itself.'))
    const text = r.files.files.get(CONFIG)?.text ?? ''
    assert.ok(text.includes(`webhook = "${HOOK}"`))
    assert.ok(text.includes('[repos."octo/*"]'))
    assert.ok(r.files.files.has(PLIST))
  })

  it('does not ask where links open, and writes no open_links_with', async () => {
    const r = await rig({ interactive: true, answers: ['octo/app', '', 'n', 'y'], passOnSleep: 1 })
    await r.prowlet('init')
    assert.equal(
      r.terminal.asked.some((q) => /open|browser|chrome/i.test(q)),
      false,
    )
    assert.equal((r.files.files.get(CONFIG)?.text ?? '').includes('open_links_with'), false)
  })

  it('a blank webhook answer means none', async () => {
    const r = await rig({ interactive: true, answers: ['octo/app', '', 'n', 'y'], passOnSleep: 1 })
    await r.prowlet('init')
    assert.ok((r.files.files.get(CONFIG)?.text ?? '').includes('webhook = ""'))
  })

  it('--webhook skips the webhook question; --repos skips the repository question', async () => {
    const r = await rig({ interactive: true, answers: ['', ''], passOnSleep: 1 })
    await r.prowlet('init', '--repos', 'octo/app', '--webhook', HOOK)
    assert.deepEqual(r.terminal.asked, [
      'Review your own pull requests too? Only you see what it finds. [y/N] ',
      'Run PRowlet in the background now? [Y/n] ',
      'Add the PRowlet owl to your menu bar? [Y/n] ',
    ])
  })

  it('--yes asks nothing, even at a terminal', async () => {
    const r = await rig({ interactive: true, answers: [], passOnSleep: 1 })
    const { code } = await r.prowlet(...FLAGS)
    assert.equal(code, 0)
    assert.deepEqual(r.terminal.asked, [])
  })

  it('a blank repository answer is a usage error and writes nothing', async () => {
    const r = await rig({ interactive: true, answers: [''] })
    const { code, err } = await r.prowlet('init')
    assert.equal(code, 2)
    assert.ok(err.includes('pass --repos'))
    assert.equal(r.files.files.size, 0)
  })

  it('a webhook that fails three times ends the run with exit 2, nothing written', async () => {
    const r = await rig({
      interactive: true,
      answers: ['octo/app', 'ftp://x', 'nope', 'http://h.example'],
    })
    const { code } = await r.prowlet('init')
    assert.equal(code, 2)
    assert.equal(r.files.files.size, 0)
  })
})

describe('init: run again on an existing config', () => {
  const EXISTING =
    '# mine\n[watch]\nallow = "list"\n\n[repos."octo/app"]\napprove = true\n\n[repos."old/one"]\n\n[skip]\nlabels = ["wip"]\n\n[notify]\nmacos = false\n\n[github]\naccount = "octo-cat"\n'

  it('with no flags it keeps the file and writes nothing', async () => {
    const r = await rig({ files: { [CONFIG]: EXISTING }, passOnSleep: 1 })
    const { code, out } = await r.prowlet('init', '--yes')
    assert.equal(code, 0)
    assert.ok(out.includes(`Kept ${CONFIG}; nothing to change.`))
    assert.deepEqual(
      r.files.writes.filter((w) => w.path === CONFIG),
      [],
    )
  })

  it('says what would change and does not write without --yes or a yes at a terminal', async () => {
    const r = await rig({ files: { [CONFIG]: EXISTING }, passOnSleep: 1 })
    const { code, out } = await r.prowlet(
      'init',
      '--no-service',
      '--repos',
      'octo/app,new/*',
      '--webhook',
      HOOK,
    )
    assert.equal(code, 0)
    assert.ok(out.includes('allow-list: octo/app, old/one -> octo/app, new/*'))
    assert.ok(out.includes('webhook: none -> set'))
    assert.ok(!out.includes('SECRETPATH'))
    assert.ok(out.includes('Left it as it was.'))
    assert.equal(r.files.files.get(CONFIG)?.text, EXISTING)
  })

  it("with --yes applies only those lines: comments, [skip] and a kept repository's settings stay", async () => {
    const r = await rig({ files: { [CONFIG]: EXISTING }, passOnSleep: 1 })
    const { code } = await r.prowlet(
      'init',
      '--yes',
      '--repos',
      'octo/app,new/*',
      '--webhook',
      HOOK,
    )
    assert.equal(code, 0)
    const text = r.files.files.get(CONFIG)?.text ?? ''
    assert.ok(text.startsWith('# mine\n'))
    assert.ok(text.includes('[repos."octo/app"]\napprove = true'))
    assert.ok(text.includes('[repos."new/*"]'))
    assert.ok(!text.includes('old/one'))
    assert.ok(text.includes('[skip]\nlabels = ["wip"]'))
    assert.ok(text.includes('macos = false'))
    assert.ok(text.includes(`webhook = "${HOOK}"`))
    assert.equal(r.files.files.get(CONFIG)?.mode, 0o600)
    assert.ok(resolveConfig(text, 'UTC').ok)
  })

  it('at a terminal it asks before replacing, and a plain Enter says no', async () => {
    const no = await rig({
      files: { [CONFIG]: EXISTING },
      interactive: true,
      answers: ['', 'n', 'n'],
    })
    await no.prowlet('init', '--repos', 'new/*')
    assert.deepEqual(no.terminal.asked[0], 'Apply these changes? [y/N] ')
    assert.equal(no.files.files.get(CONFIG)?.text, EXISTING)

    const yesRig = await rig({
      files: { [CONFIG]: EXISTING },
      interactive: true,
      answers: ['y', 'n', ''],
      passOnSleep: 1,
    })
    await yesRig.prowlet('init', '--repos', 'new/*')
    assert.ok((yesRig.files.files.get(CONFIG)?.text ?? '').includes('[repos."new/*"]'))
  })

  it('an unchanged webhook or allow-list is not a change', async () => {
    const r = await rig({ files: { [CONFIG]: EXISTING }, passOnSleep: 1 })
    const { out } = await r.prowlet('init', '--yes', '--repos', 'old/one,octo/app', '--webhook', '')
    assert.ok(out.includes('nothing to change'))
  })

  it('refuses a config that does not read, and writes nothing', async () => {
    const r = await rig({ files: { [CONFIG]: '[watch]\nallow = 3\n' } })
    const { code, err } = await r.prowlet(...FLAGS)
    assert.equal(code, 1)
    assert.ok(err.includes('fix the file, or move it aside'))
    assert.deepEqual(r.files.writes, [])
  })

  it('an existing service stays: init loads it again only when needed', async () => {
    const first = await rig({ passOnSleep: 1 })
    await first.prowlet(...FLAGS)
    const again = await rig({
      files: {
        [CONFIG]: first.files.files.get(CONFIG)?.text ?? '',
        [PLIST]: first.files.files.get(PLIST)?.text ?? '',
      },
      loaded: true,
      servicePid: 900,
      startedWith: 'current',
    })
    again.store.patchState({ lastPassAt: again.clock.now() - 30_000 })
    const { code, out } = await again.prowlet('init', '--yes')
    assert.equal(code, 0)
    assert.ok(out.includes('Already installed and loaded'))
    assert.ok(
      !again.calls.some(
        (c) => c.startsWith('launchctl bootstrap') && c.includes('dev.prowlet.service'),
      ),
    )
  })
})

describe('init: reads only what it needs from gh and claude', () => {
  it('asks gh for its status, never for a token', async () => {
    const r = await rig({ passOnSleep: 1 })
    await r.prowlet(...FLAGS)
    assert.ok(r.calls.includes('gh auth status --hostname github.com'))
    assert.ok(!r.calls.some((c) => c.includes('auth token')))
    assert.ok(r.calls.includes('claude auth status'))
  })

  it('claude status that is not JSON counts as signed in when it exits 0', async () => {
    const r = await rig({ claude: ran(0, 'Logged in\n'), passOnSleep: 1 })
    const { out } = await r.prowlet(...FLAGS)
    assert.ok(out.includes('✔ Claude: signed in\n'))
  })

  it('shows nothing of a malformed email', async () => {
    const r = await rig({ claude: ran(0, '{"loggedIn":true,"email":"<script>"}'), passOnSleep: 1 })
    const { out } = await r.prowlet(...FLAGS)
    assert.ok(!out.includes('<script'))
  })
})

describe('init: the checks run as the service will', () => {
  const ENV = {
    PATH: '/usr/bin:/bin',
    CLAUDE_CONFIG_DIR: '/home/test/claude-config',
    GH_CONFIG_DIR: '/home/test/gh-config',
    GH_TOKEN: TOKEN,
  }

  it('passes the programs the service environment: its PATH and the location variables, never a token while the login holds without one', async () => {
    const r = await rig({ passOnSleep: 1, env: ENV })
    const { code } = await r.prowlet(...FLAGS)
    assert.equal(code, 0)
    const gh = r.envs.find((e) => e.line.startsWith('gh auth status'))?.env ?? {}
    const claude = r.envs.find((e) => e.line.startsWith('claude auth status'))?.env ?? {}
    assert.equal(gh['GH_TOKEN'], undefined)
    assert.equal(gh['GH_CONFIG_DIR'], '/home/test/gh-config')
    assert.equal(claude['CLAUDE_CONFIG_DIR'], '/home/test/claude-config')
    const plist = r.files.files.get(PLIST)?.text ?? ''
    assert.ok(
      plist.includes(`<string>${gh['PATH']}</string>`),
      'the checks ran with the plist PATH',
    )
    for (const name of ['GH_CONFIG_DIR', 'CLAUDE_CONFIG_DIR']) {
      assert.ok(plist.includes(`<key>${name}</key>`), name)
    }
  })

  it('passes the user name, which Claude Code needs to find a subscription login in the Keychain', async () => {
    const r = await rig({ passOnSleep: 1, env: { ...ENV, USER: 'test', LOGNAME: 'test' } })
    const run = r.ports.processes.run
    // As the real `claude` does on a Mac: no USER, no login found.
    r.ports.processes.run = (file, args, o) =>
      file.endsWith('/claude') && args.join(' ') === 'auth status' && o?.env?.['USER'] === undefined
        ? Promise.resolve(ran(1, '{"loggedIn": false, "authMethod": "none"}', ''))
        : run(file, args, o)
    const { code, out } = await r.prowlet(...FLAGS)
    assert.equal(code, 0, out)
    assert.ok(out.includes('✔ Claude: signed in'))
    const claude = r.envs.find((e) => e.line.startsWith('claude auth status'))?.env ?? {}
    assert.equal(claude['USER'], 'test')
    assert.equal(claude['LOGNAME'], 'test')
    const plist = r.files.files.get(PLIST)?.text ?? ''
    for (const name of ['USER', 'LOGNAME']) assert.ok(plist.includes(`<key>${name}</key>`), name)
  })

  const NO_ACCOUNT =
    '`gh` names no GitHub account PRowlet can use (it is signed in only through a token in the environment, is too old to list its accounts, or answered in a form PRowlet does not recognise); run `gh auth login` and try again'

  it('a login that exists only as GH_TOKEN passes the sign-in check but names no account to pin: init stops, exit 1, and writes nothing', async () => {
    const r = await rig({ env: ENV })
    const run = r.ports.processes.run
    r.ports.processes.run = (file, args, o) =>
      file.endsWith('/gh') && o?.env?.['GH_TOKEN'] === undefined
        ? Promise.resolve(ran(1, '', 'You are not logged in'))
        : run(file, args, o)
    for (const extra of [[], ['--no-service']]) {
      const { code, out, err } = await r.prowlet(...FLAGS, ...extra)
      assert.equal(code, 1)
      assert.ok(out.includes('✔ GitHub: signed in'))
      assert.ok(err.includes(`prowlet: ${NO_ACCOUNT}`), err)
      assert.ok(err.includes('prowlet: nothing was written'))
      assert.ok(!err.includes(TOKEN) && !out.includes(TOKEN))
    }
    assert.equal(r.files.files.has(CONFIG), false, 'no config is written')
    assert.ok(!r.files.files.has(PLIST))
    assert.ok(!r.calls.some((c) => c.startsWith('launchctl bootstrap')))
  })

  it('a not-signed-in gh with no token set is still just not signed in', async () => {
    const r = await rig({ gh: ran(1, '', 'You are not logged in') })
    const { code, err } = await r.prowlet(...FLAGS)
    assert.equal(code, 1)
    assert.ok(err.includes('GitHub: not signed in; run `gh auth login`'))
  })

  it('a check that times out says it timed out, not that nobody is signed in', async () => {
    const r = await rig({ gh: { ...ran(1), timedOut: true } })
    const { code, err } = await r.prowlet(...FLAGS)
    assert.equal(code, 1)
    assert.ok(err.includes('GitHub: the sign-in check did not answer within 20 s'), err)
    assert.ok(!err.includes('not signed in'))
    const c = await rig({ claude: { ...ran(1), timedOut: true } })
    assert.ok((await c.prowlet(...FLAGS)).err.includes('Claude: the sign-in check did not answer'))
  })
})

describe('init: the background step, the rest', () => {
  it('end of input (Ctrl-D) at the background question stops init, saying what is saved', async () => {
    const r = await rig({ interactive: true, answers: ['octo/app', '', 'n'] })
    const { code, err } = await r.prowlet('init')
    assert.equal(code, 1)
    assert.equal(err, 'prowlet: stopped at a question. Your settings are saved.\n')
    assert.ok(!r.files.files.has(PLIST))
  })

  it('a failed first pass is reported with its reason and exits 3', async () => {
    const r = await rig({ failOnSleep: { call: 1, kind: 'token_unavailable' } })
    const { code, err } = await r.prowlet(...FLAGS)
    assert.equal(code, 3)
    assert.ok(err.includes('configured ✔, background ✗: its first check failed ('), err)
    assert.ok(err.includes('PRowlet keeps retrying'), err)
    assert.equal(r.state.sleeps, 1)
  })

  it('a foreground PRowlet is named and exit is 0: the service starts by itself when it stops', async () => {
    const r = await rig({ passOnSleep: 1, lockHeldBy: 4242 })
    const { code, out } = await r.prowlet(...FLAGS)
    assert.equal(code, 0)
    assert.ok(out.includes('Another PRowlet is running in the foreground (process 4242)'))
    assert.ok(!out.includes('its first check is done'))
  })
})

describe('init reaches a service that is already running', () => {
  const again = async (
    extra: NonNullable<Parameters<typeof rig>[0]> & { lastPassAt?: number },
    ...argv: string[]
  ) => {
    const first = await rig({ passOnSleep: 1 })
    await first.prowlet(...FLAGS)
    const { lastPassAt, ...options } = extra
    const r = await rig({
      files: {
        [CONFIG]: first.files.files.get(CONFIG)?.text ?? '',
        [PLIST]: first.files.files.get(PLIST)?.text ?? '',
      },
      loaded: true,
      servicePid: 900,
      startedWith: 'current',
      ...options,
    })
    if (lastPassAt !== undefined) r.store.patchState({ lastPassAt: r.clock.now() - lastPassAt })
    return { r, result: await r.prowlet(...argv) }
  }

  it('a changed allow-list restarts the service and waits for its first check', async () => {
    const { r, result } = await again({ passOnSleep: 1 }, 'init', '--yes', '--repos', 'Octo/App')
    assert.equal(result.code, 0)
    assert.ok(result.out.includes('Changed it.'))
    assert.ok(r.calls.includes('launchctl kill SIGTERM gui/501/dev.prowlet.service'))
    assert.ok(!r.calls.some((c) => c.includes('kickstart')))
    assert.ok(result.out.includes('PRowlet is running; its first check is done'), result.out)
    assert.ok(!result.out.includes('nothing changed'))
  })

  it('no config change and the same version: nothing is restarted', async () => {
    const { r, result } = await again(
      { lastPassAt: 30_000 },
      'init',
      '--yes',
      '--repos',
      'Octo/App,octo/*',
    )
    assert.equal(result.code, 0, result.err + result.out)
    assert.ok(result.out.includes('nothing to change'))
    assert.ok(!r.calls.some((c) => c.includes('kickstart')))
  })

  it('states the wait_for_interactive setting that is in force', async () => {
    const config =
      '[watch]\nallow = "list"\n\n[schedule]\nwait_for_interactive = true\n\n[repos."a/b"]\n'
    const r = await rig({ files: { [CONFIG]: config }, passOnSleep: 1 })
    const { out } = await r.prowlet('init', '--yes')
    assert.ok(out.includes('Reviews wait while one of your own Claude sessions is open'), out)
    assert.ok(!out.includes('Reviews do not wait'))
  })

  it('a config that watches nothing says so, and the first (idle) pass still counts as life', async () => {
    const r = await rig({ files: { [CONFIG]: '[watch]\nallow = "list"\n' }, passOnSleep: 1 })
    const { code, out } = await r.prowlet('init', '--yes')
    assert.equal(code, 0)
    assert.ok(out.includes('It watches nothing yet'), out)
  })
})

describe('init: the pinned GitHub account', () => {
  const status = (...accounts: [string, boolean | null][]): ReturnType<typeof ran> =>
    ran(
      0,
      `github.com\n${accounts
        .map(
          ([login, active]) =>
            `  ✓ Logged in to github.com account ${login} (keyring)\n${active === null ? '' : `  - Active account: ${active}\n`}  - Token scopes: 'gist', 'repo'\n`,
        )
        .join('\n')}`,
    )
  const account = (r: Awaited<ReturnType<typeof rig>>): string | null => {
    const found = resolveConfig(r.files.files.get(CONFIG)?.text ?? '', 'UTC')
    assert.ok(found.ok)
    return found.config.github.account
  }

  it('records the active account and tells the owner which account PRowlet is pinned to', async () => {
    const r = await rig({ passOnSleep: 1 })
    const { code, out } = await r.prowlet(...FLAGS)
    assert.equal(code, 0)
    assert.equal(account(r), 'octo-cat')
    assert.ok(
      out.includes('GitHub account: PRowlet acts as @octo-cat, even if you switch accounts in gh.'),
    )
  })

  it('pins the active account when gh lists several, not the first one listed', async () => {
    const r = await rig({
      passOnSleep: 1,
      gh: status(['first-one', false], ['octo-cat', true], ['third-one', false]),
    })
    const { out } = await r.prowlet(...FLAGS)
    assert.equal(account(r), 'octo-cat')
    assert.ok(out.includes('✔ GitHub: signed in as @octo-cat'))
  })

  it('takes the repo scope from the pinned account, not from another one gh lists', async () => {
    const withoutRepo = ran(
      0,
      "github.com\n  ✓ Logged in to github.com account first-one (keyring)\n  - Active account: false\n  - Token scopes: 'repo'\n\n  ✓ Logged in to github.com account octo-cat (keyring)\n  - Active account: true\n  - Token scopes: 'gist'\n",
    )
    const r = await rig({ gh: withoutRepo })
    const { code, err } = await r.prowlet(...FLAGS)
    assert.equal(code, 1)
    assert.ok(err.includes('the token has no `repo` scope'))
    assert.equal(r.files.files.has(CONFIG), false)
  })

  it('pins an enterprise-managed login that holds an underscore', async () => {
    const r = await rig({ passOnSleep: 1, gh: status(['jdoe_acme', true]) })
    const { code, out } = await r.prowlet(...FLAGS)
    assert.equal(code, 0)
    assert.equal(account(r), 'jdoe_acme')
    assert.ok(out.includes('GitHub account: PRowlet acts as @jdoe_acme,'))
  })

  it('stops, and writes no config, for a login that cannot be pinned', async () => {
    const r = await rig({ passOnSleep: 1, gh: status(['jdoe.acme', null]) })
    const { code, err } = await r.prowlet(...FLAGS)
    assert.equal(code, 1)
    assert.ok(
      err.includes(
        'prowlet: `gh` names no GitHub account PRowlet can use (it is signed in only through a token in the environment, is too old to list its accounts, or answered in a form PRowlet does not recognise); run `gh auth login` and try again',
      ),
      err,
    )
    assert.ok(err.includes('prowlet: nothing was written'))
    assert.equal(r.files.files.has(CONFIG), false)
  })

  const UNPINNED = '[watch]\nallow = "list"\n\n[repos."octo/app"]\n'

  it('asks before pinning an existing config; without --yes (or a yes at the terminal) it writes nothing and says PRowlet will not run', async () => {
    const r = await rig({ files: { [CONFIG]: UNPINNED }, passOnSleep: 1 })
    const { code, out, err } = await r.prowlet('init', '--no-service')
    assert.equal(code, 1)
    assert.ok(out.includes('GitHub account: none -> @octo-cat'))
    assert.ok(out.includes('Left it as it was.'))
    assert.ok(
      err.includes(
        `prowlet: ${CONFIG} still does not say which GitHub account PRowlet acts as, so PRowlet will not run; run \`prowlet init --yes\` to set it to @octo-cat`,
      ),
      err,
    )
    assert.equal(r.files.files.get(CONFIG)?.text, UNPINNED)
  })

  it('with --yes pins an existing config and keeps the rest of the file', async () => {
    const r = await rig({ files: { [CONFIG]: `# mine\n${UNPINNED}` }, passOnSleep: 1 })
    const { code, out } = await r.prowlet('init', '--yes')
    assert.equal(code, 0)
    const text = r.files.files.get(CONFIG)?.text ?? ''
    assert.ok(text.startsWith('# mine\n[watch]\nallow = "list"\n'))
    assert.equal(account(r), 'octo-cat')
    assert.ok(out.includes('Changed it.'))
    assert.ok(out.includes('PRowlet acts as @octo-cat'))
  })

  it('lists the move of the pin when gh now has another account active, and applies it only with --yes', async () => {
    const pinned = `${UNPINNED}\n[github]\naccount = "old-one"\n`
    const left = await rig({ files: { [CONFIG]: pinned }, passOnSleep: 1 })
    const listed = await left.prowlet('init', '--no-service')
    assert.ok(listed.out.includes('GitHub account: @old-one -> @octo-cat'))
    assert.ok(listed.out.includes('Left it as it was.'))
    assert.equal(left.files.files.get(CONFIG)?.text, pinned, 'without --yes the pin stays')
    assert.equal(listed.code, 0)
    const r = await rig({ files: { [CONFIG]: pinned }, passOnSleep: 1 })
    const { out } = await r.prowlet('init', '--yes')
    assert.ok(out.includes('GitHub account: @old-one -> @octo-cat'))
    assert.equal(account(r), 'octo-cat')
  })
})
