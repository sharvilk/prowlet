// The background service: the startup files as golden text, and install, remove, the heartbeat and
// the `status` row on a machine in memory.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { DEFAULT_TIMEOUTS, READ_PASS_TIMEOUT_MS } from '../../src/core/giveUp.js'
import type { Timeouts } from '../../src/core/giveUp.js'
import { checkoutLimitMs } from '../../src/core/runner.js'
import {
  PLIST_MARKER,
  reviewLimitMs,
  EXIT_TIMEOUT_SECONDS,
  launchdPlist,
  systemdUnit,
  waitForHeartbeat,
} from '../../src/core/service.js'
import { TOPUP_MAX_ASKS, TOPUP_MAX_BATCHES } from '../../src/core/topUp.js'
import { LOG, PLIST, UNIT, ran, rig } from '../setup-rig.js'

const PIN = '[github]\naccount = "octo-owner"\n'
const INPUT = {
  nodePath: '/opt/node/bin/node',
  cliPath: '/opt/prowlet/bin/prowlet.mjs',
  path: '/home/test/.local/bin:/opt/homebrew/bin:/usr/bin:/opt/node/bin:/bin:/usr/sbin:/sbin',
  home: '/home/test',
  logPath: '/home/test/.prowlet/prowlet.log',
  extraEnv: [
    ['USER', 'tester'],
    ['LOGNAME', 'tester'],
  ] as const,
}

const GOLDEN_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!-- Written by prowlet service install; prowlet service remove deletes it. -->
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>dev.prowlet.service</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/node/bin/node</string>
    <string>/opt/prowlet/bin/prowlet.mjs</string>
    <string>start</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/home/test/.local/bin:/opt/homebrew/bin:/usr/bin:/opt/node/bin:/bin:/usr/sbin:/sbin</string>
    <key>HOME</key>
    <string>/home/test</string>
    <key>USER</key>
    <string>tester</string>
    <key>LOGNAME</key>
    <string>tester</string>
  </dict>
  <key>WorkingDirectory</key>
  <string>/home/test</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>ExitTimeOut</key>
  <integer>180</integer>
  <key>StandardOutPath</key>
  <string>/home/test/.prowlet/prowlet.log</string>
  <key>StandardErrorPath</key>
  <string>/home/test/.prowlet/prowlet.log</string>
</dict>
</plist>
`

const OLD_PLIST = `<?xml version="1.0" encoding="UTF-8"?>\n${PLIST_MARKER}\n<plist>old</plist>\n`

const GOLDEN_UNIT = `# Written by prowlet service install; prowlet service remove deletes it.
[Unit]
Description=PRowlet: a careful first review of every pull request that asks for you
After=network-online.target

[Service]
Type=simple
ExecStart="/opt/node/bin/node" "/opt/prowlet/bin/prowlet.mjs" start
WorkingDirectory=/home/test
Environment="PATH=/home/test/.local/bin:/opt/homebrew/bin:/usr/bin:/opt/node/bin:/bin:/usr/sbin:/sbin"
Environment="HOME=/home/test"
Environment="USER=tester"
Environment="LOGNAME=tester"
Environment="PROWLET_HOME=/srv/p"
Restart=on-failure
RestartSec=30
SuccessExitStatus=143
StandardOutput=append:/home/test/.prowlet/prowlet.log
StandardError=append:/home/test/.prowlet/prowlet.log

[Install]
WantedBy=default.target
`

describe('the startup files', () => {
  it('the LaunchAgent is exactly this text', () => {
    assert.equal(launchdPlist(INPUT), GOLDEN_PLIST)
  })

  it('the LaunchAgent gives launchd 180 seconds between SIGTERM and SIGKILL', () => {
    assert.match(launchdPlist(INPUT), /<key>ExitTimeOut<\/key>\s*<integer>180<\/integer>/)
    assert.equal(EXIT_TIMEOUT_SECONDS, 180)
  })

  it('the systemd unit is exactly this text', () => {
    assert.equal(systemdUnit({ ...INPUT, prowletHome: '/srv/p' }), GOLDEN_UNIT)
  })

  it('escapes what XML and systemd would read as syntax', () => {
    const odd = { ...INPUT, home: '/home/a&b<c', cliPath: '/opt/p"q/%h/prowlet.mjs' }
    assert.ok(launchdPlist(odd).includes('<string>/home/a&amp;b&lt;c</string>'))
    assert.ok(systemdUnit(odd).includes('"/opt/p\\"q/%%h/prowlet.mjs" start'))
  })

  it('puts PROWLET_HOME in the LaunchAgent when it is set', () => {
    assert.ok(launchdPlist({ ...INPUT, prowletHome: '/srv/p' }).includes('<key>PROWLET_HOME</key>'))
  })
})

describe('service install', () => {
  it('writes the file with absolute paths and a PATH holding where claude, gh and git were found, then loads it', async () => {
    const r = await rig({ passOnSleep: 1 })
    const { code, out } = await r.prowlet('service', 'install')
    assert.equal(code, 0)
    assert.equal(r.files.files.get(PLIST)?.text, GOLDEN_PLIST)
    assert.ok(r.calls.includes(`launchctl bootstrap gui/501 ${PLIST}`))
    assert.ok(out.includes(`Installed ${PLIST}`))
    assert.ok(out.includes('PRowlet is running; its first check is done'))
  })

  it('is idempotent: the same file, already loaded, writes and loads nothing', async () => {
    const r = await rig({ passOnSleep: 1, servicePid: 900, startedWith: 'current' })
    await r.prowlet('service', 'install')
    const writes = r.files.writes.length
    const calls = r.calls.length
    const again = await r.prowlet('service', 'install')
    assert.equal(again.code, 0)
    assert.ok(again.out.includes('Already installed and loaded'))
    assert.equal(r.files.writes.length, writes)
    assert.ok(!r.calls.slice(calls).some((c) => c.includes('bootstrap') || c.includes('bootout')))
  })

  it('a changed file (Node moved) is rewritten and the service reloaded', async () => {
    const r = await rig({
      passOnSleep: 1,
      files: { [PLIST]: OLD_PLIST },
      loaded: true,
    })
    const { code } = await r.prowlet('service', 'install')
    assert.equal(code, 0)
    assert.equal(r.files.files.get(PLIST)?.text, GOLDEN_PLIST)
    const bootout = r.calls.findIndex((c) => c.startsWith('launchctl bootout'))
    const bootstrap = r.calls.findIndex((c) => c.startsWith('launchctl bootstrap'))
    assert.ok(bootout >= 0 && bootstrap > bootout)
  })

  it('an installed file from before ExitTimeOut counts as changed: it is rewritten and the service reloaded', async () => {
    const withoutIt = GOLDEN_PLIST.replace(
      '  <key>ExitTimeOut</key>\n  <integer>180</integer>\n',
      '',
    )
    assert.notEqual(withoutIt, GOLDEN_PLIST)
    const r = await rig({ passOnSleep: 1, files: { [PLIST]: withoutIt }, loaded: true })
    const { code } = await r.prowlet('service', 'install')
    assert.equal(code, 0)
    assert.equal(r.files.files.get(PLIST)?.text, GOLDEN_PLIST)
    const bootout = r.calls.findIndex((c) => c.startsWith('launchctl bootout'))
    const bootstrap = r.calls.findIndex((c) => c.startsWith('launchctl bootstrap'))
    assert.ok(bootout >= 0 && bootstrap > bootout)
  })

  it("a slow bootout gets the old job's whole ExitTimeOut, and bootstrap waits until it has finished", async () => {
    const r = await rig({ passOnSleep: 1, files: { [PLIST]: OLD_PLIST }, loaded: true })
    const run = r.ports.processes.run
    const timeouts: number[] = []
    r.ports.processes.run = (file, args, o) => {
      if (args[0] === 'bootout') timeouts.push(o?.timeoutMs ?? 0)
      return run(file, args, o)
    }
    const { code } = await r.prowlet('service', 'install')
    assert.equal(code, 0)
    assert.equal(timeouts.length, 1)
    assert.ok((timeouts[0] ?? 0) >= (EXIT_TIMEOUT_SECONDS + 10) * 1000, String(timeouts[0]))
  })

  it('install waits for a job that is still stopping after bootout, then loads the new file', async () => {
    const r = await rig({
      passOnSleep: 1,
      files: { [PLIST]: OLD_PLIST },
      loaded: true,
      stopsAfterPrints: 3,
    })
    const { code, err } = await r.prowlet('service', 'install')
    assert.equal(code, 0, err)
    assert.equal(r.calls.filter((c) => c.startsWith('launchctl bootstrap')).length, 1)
  })

  it('install retries once after a bootstrap refused with exit 5', async () => {
    const r = await rig({ passOnSleep: 1, bootstrapResults: [ran(5)] })
    const { code, err } = await r.prowlet('service', 'install')
    assert.equal(code, 0, err)
    assert.equal(r.calls.filter((c) => c.startsWith('launchctl bootstrap')).length, 2)
  })

  it('install does not bootstrap beside a job that never finishes stopping', async () => {
    const r = await rig({
      files: { [PLIST]: OLD_PLIST },
      loaded: true,
      stopsAfterPrints: Number.POSITIVE_INFINITY,
    })
    const { code, err } = await r.prowlet('service', 'install')
    assert.equal(code, 1)
    assert.ok(err.includes('the running service did not stop'), err)
    assert.ok(!r.calls.some((c) => c.startsWith('launchctl bootstrap')))
  })

  it('a bootout that times out with the old service still loaded stops the reload before bootstrap and says so', async () => {
    const r = await rig({ files: { [PLIST]: OLD_PLIST }, loaded: true })
    const run = r.ports.processes.run
    r.ports.processes.run = (file, args, o) =>
      args[0] === 'bootout' ? Promise.resolve({ ...ran(1), timedOut: true }) : run(file, args, o)
    const { code, err } = await r.prowlet('service', 'install')
    assert.equal(code, 1)
    assert.ok(err.includes('the running service did not stop (it took too long)'), err)
    assert.ok(!err.includes('Login Items'), err)
    assert.ok(!r.calls.some((c) => c.startsWith('launchctl bootstrap')))
  })

  it('remove says a slow stop was too slow, not that it failed, and keeps the file', async () => {
    const r = await rig({ files: { [PLIST]: GOLDEN_PLIST }, loaded: true })
    const run = r.ports.processes.run
    r.ports.processes.run = (file, args, o) =>
      args[0] === 'bootout' ? Promise.resolve({ ...ran(1), timedOut: true }) : run(file, args, o)
    const { code, err } = await r.prowlet('service', 'remove')
    assert.equal(code, 1)
    assert.ok(err.includes('the service did not stop in time'), err)
    assert.ok(r.files.files.has(PLIST))
  })

  it('the same file that is not loaded is loaded without a rewrite', async () => {
    const r = await rig({ passOnSleep: 1, files: { [PLIST]: GOLDEN_PLIST } })
    const { code } = await r.prowlet('service', 'install')
    assert.equal(code, 0)
    assert.deepEqual(r.files.writes, [])
    assert.ok(r.calls.some((c) => c.startsWith('launchctl bootstrap')))
  })

  it('refuses a file PRowlet did not write, says so, and leaves it', async () => {
    const r = await rig({ files: { [PLIST]: '<plist>mine</plist>' } })
    const { code, err } = await r.prowlet('service', 'install')
    assert.equal(code, 1)
    assert.equal(
      err,
      `prowlet: ${PLIST} exists and PRowlet did not write it; move it aside, then run again\n`,
    )
    assert.equal(r.files.files.get(PLIST)?.text, '<plist>mine</plist>')
    assert.ok(!r.calls.some((c) => c.startsWith('launchctl bootstrap')))
  })

  it('fails with the tool named when claude, gh or git is not on PATH', async () => {
    const r = await rig({ tools: { git: '/usr/bin/git' } })
    const { code, err } = await r.prowlet('service', 'install')
    assert.equal(code, 1)
    assert.equal(err, 'prowlet: `claude` and `gh` not found on PATH\n')
    assert.equal(r.files.files.size, 0)
  })

  it("reports a refused bootstrap with the exit code only, never launchctl's own text", async () => {
    const r = await rig({
      load: ran(5, '', 'Bootstrap failed: 5: Input/output error /Users/other/secret.plist\n'),
    })
    const { code, err } = await r.prowlet('service', 'install')
    assert.equal(code, 1)
    assert.ok(err.includes('`launchctl bootstrap` failed (exit 5);'), err)
    assert.ok(!err.includes('Input/output') && !err.includes('secret.plist'), err)
    assert.ok(err.includes('allowed under Login Items'), err)
    assert.ok(!err.includes('next login'), 'at a screen the refusal is not a wait for a login')
  })

  it('over SSH, a refused bootstrap says the agent loads at the next login at the screen', async () => {
    for (const env of [{ SSH_CONNECTION: '1.2.3.4 5 6.7.8.9 22' }, { SSH_TTY: '/dev/ttys001' }]) {
      const r = await rig({ load: ran(5, '', 'Bootstrap failed\n'), env })
      const { code, err } = await r.prowlet('service', 'install')
      assert.equal(code, 1)
      assert.ok(err.includes('loads at your next login at the screen'), err)
      assert.ok(!err.includes('Login Items'), err)
    }
  })

  it('on Linux writes the unit, reloads systemd and enables it now', async () => {
    const r = await rig({
      platform: 'linux',
      files: { '/run/systemd/system': '' },
      passOnSleep: 1,
      env: { PROWLET_HOME: '/srv/p' },
    })
    const { code } = await r.prowlet('service', 'install')
    assert.equal(code, 0)
    assert.equal(r.files.files.get(UNIT)?.text, GOLDEN_UNIT)
    const order = r.calls.filter(
      (c) => c.startsWith('systemctl') && !c.includes(' show ') && !c.includes('is-enabled'),
    )
    assert.deepEqual(order, [
      'systemctl --user daemon-reload',
      'systemctl --user enable --now prowlet.service',
    ])
  })

  it('says installed-but-not-running when no pass shows within the wait', async () => {
    const r = await rig({ heartbeat: { waitMs: 6_000, pollMs: 2_000 } })
    const { code, err } = await r.prowlet('service', 'install')
    assert.equal(code, 1)
    assert.equal(err, `prowlet: installed but not running yet (check ${LOG})\n`)
  })

  it('takes no other argument', async () => {
    const r = await rig()
    const { code, err } = await r.prowlet('service', 'install', 'now')
    assert.equal(code, 2)
    assert.equal(err, 'prowlet: usage: prowlet service install|remove\n')
  })
})

describe('service remove', () => {
  it('stops it and deletes the startup file it wrote', async () => {
    const r = await rig({ files: { [PLIST]: GOLDEN_PLIST }, loaded: true })
    const { code, out } = await r.prowlet('service', 'remove')
    assert.equal(code, 0)
    assert.ok(r.calls.includes('launchctl bootout gui/501/dev.prowlet.service'))
    assert.ok(!r.files.files.has(PLIST))
    assert.ok(out.includes('settings and history stay'))
  })

  it('is idempotent: nothing installed is not an error', async () => {
    const r = await rig()
    const { code, out } = await r.prowlet('service', 'remove')
    assert.equal(code, 0)
    assert.equal(out, 'The background service is not installed.\n')
    assert.ok(!r.calls.some((c) => c.includes('bootout')))
  })

  it('refuses a file PRowlet did not write and does not delete it', async () => {
    const r = await rig({ files: { [PLIST]: '<plist>mine</plist>' } })
    const { code, err } = await r.prowlet('service', 'remove')
    assert.equal(code, 1)
    assert.ok(err.includes('PRowlet did not write it'))
    assert.ok(r.files.files.has(PLIST))
  })

  it('on Linux disables and stops the unit, then deletes it', async () => {
    const r = await rig({
      platform: 'linux',
      files: { '/run/systemd/system': '', [UNIT]: GOLDEN_UNIT },
      loaded: true,
    })
    const { code } = await r.prowlet('service', 'remove')
    assert.equal(code, 0)
    assert.ok(r.calls.includes('systemctl --user disable --now prowlet.service'))
    assert.ok(!r.files.files.has(UNIT))
  })

  it('does not delete the file when stopping failed', async () => {
    const r = await rig({ files: { [PLIST]: GOLDEN_PLIST }, loaded: true })
    const run = r.ports.processes.run
    r.ports.processes.run = (file, args, o) =>
      args[0] === 'bootout' ? Promise.resolve(ran(1, '', 'busy')) : run(file, args, o)
    const { code, err } = await r.prowlet('service', 'remove')
    assert.equal(code, 1)
    assert.ok(err.includes('the service could not be stopped (exit 1: busy)'))
    assert.ok(r.files.files.has(PLIST))
  })
})

describe('the heartbeat', () => {
  it('sees a pass recorded after the start', async () => {
    const r = await rig({ passOnSleep: 3 })
    const since = r.clock.now()
    assert.deepEqual(await waitForHeartbeat(r.ports, since), { kind: 'pass' })
    assert.equal(r.state.sleeps, 3)
  })

  it('does not count a pass from before the start', async () => {
    const r = await rig({ heartbeat: { waitMs: 4_000, pollMs: 2_000 } })
    r.store.patchState({ lastPassAt: r.clock.now() - 1 })
    assert.deepEqual(await waitForHeartbeat(r.ports, r.clock.now()), { kind: 'none' })
  })

  it('gives up when the wait is over, by the injected clock', async () => {
    const r = await rig({ heartbeat: { waitMs: 90_000, pollMs: 30_000 } })
    assert.deepEqual(await waitForHeartbeat(r.ports, r.clock.now()), { kind: 'none' })
    assert.equal(r.state.sleeps, 3)
  })

  it('is false when the state database cannot be opened', async () => {
    const r = await rig()
    r.ports.app.openStore = () => Promise.reject(new Error('no'))
    assert.deepEqual(await waitForHeartbeat(r.ports, 0), { kind: 'none' })
  })
})

describe('status: the background row', () => {
  const CONFIG_TEXT = `${PIN}[watch]\nallow = "all"\n`
  const status = async (options: Parameters<typeof rig>[0]) => {
    const r = await rig({
      ...options,
      files: { '/home/test/.prowlet/config.toml': CONFIG_TEXT, ...options?.files },
    })
    r.ports.app.lock.inspect = () => Promise.resolve({ held: false as const })
    return (await r.prowlet('status')).out
  }

  it('installed and loaded', async () => {
    assert.ok(
      (await status({ files: { [PLIST]: GOLDEN_PLIST }, loaded: true })).includes(
        'background   installed and loaded\n',
      ),
    )
  })
  it('installed but not loaded', async () => {
    assert.ok(
      (await status({ files: { [PLIST]: GOLDEN_PLIST } })).includes(
        'installed but not loaded; `prowlet service install` loads it',
      ),
    )
  })
  it('not installed', async () => {
    assert.ok((await status({})).includes('not installed; `prowlet service install` sets it up'))
  })
  it("a file that is not PRowlet's", async () => {
    assert.ok(
      (await status({ files: { [PLIST]: 'x' } })).includes(
        'a startup file is there that PRowlet did not write',
      ),
    )
  })
  it('no row on a platform without a service', async () => {
    assert.ok(!(await status({ platform: 'win32' })).includes('background'))
  })
  it('on Linux it reads the unit', async () => {
    assert.ok(
      (await status({ platform: 'linux', files: { [UNIT]: GOLDEN_UNIT }, loaded: true })).includes(
        'installed and loaded',
      ),
    )
  })
})

describe('the service sees what init checked', () => {
  const ENV = {
    USER: 'test',
    LOGNAME: 'test',
    GH_CONFIG_DIR: '/home/test/gh-config',
    XDG_CONFIG_HOME: '/home/test/xdg',
    CLAUDE_CONFIG_DIR: '/home/test/claude-config',
    GH_TOKEN: 'ghp_SECRETTOKEN0123456789',
    GITHUB_TOKEN: 'ghp_SECRETTOKEN9876543210',
  }

  it('writes the configuration locations into the plist and the unit, and never a token', async () => {
    const mac = await rig({ passOnSleep: 1, env: ENV })
    await mac.prowlet('service', 'install')
    const plist = mac.files.files.get(PLIST)?.text ?? ''
    for (const name of [
      'USER',
      'LOGNAME',
      'GH_CONFIG_DIR',
      'XDG_CONFIG_HOME',
      'CLAUDE_CONFIG_DIR',
    ]) {
      assert.ok(plist.includes(`<key>${name}</key>`), name)
    }
    assert.ok(plist.includes('<string>test</string>'))
    assert.ok(plist.includes('<string>/home/test/gh-config</string>'))
    assert.ok(!plist.includes('GH_TOKEN') && !plist.includes('GITHUB_TOKEN'))
    assert.ok(!plist.includes('SECRETTOKEN'))

    const linux = await rig({
      platform: 'linux',
      files: { '/run/systemd/system': '' },
      passOnSleep: 1,
      env: ENV,
    })
    await linux.prowlet('service', 'install')
    const unit = linux.files.files.get(UNIT)?.text ?? ''
    assert.ok(unit.includes('Environment="CLAUDE_CONFIG_DIR=/home/test/claude-config"'))
    assert.ok(unit.includes('Environment="USER=test"'))
    assert.ok(!unit.includes('TOKEN'))
  })

  it('leaves out a variable that is not set, empty or not an absolute path', async () => {
    const r = await rig({ passOnSleep: 1, env: { GH_CONFIG_DIR: 'relative', XDG_CONFIG_HOME: '' } })
    await r.prowlet('service', 'install')
    const plist = r.files.files.get(PLIST)?.text ?? ''
    assert.ok(!plist.includes('GH_CONFIG_DIR') && !plist.includes('XDG_CONFIG_HOME'))
  })

  it('falls back to the account name when the shell has no USER or LOGNAME', async () => {
    const r = await rig({ passOnSleep: 1, env: {}, user: 'tester' })
    await r.prowlet('service', 'install')
    const plist = r.files.files.get(PLIST)?.text ?? ''
    assert.ok(plist.includes('<key>USER</key>') && plist.includes('<string>tester</string>'))
  })

  it('leaves out a user name that is empty or holds whitespace, a slash, a colon or a control character', async () => {
    for (const bad of ['', 'two words', 'a/b', 'a:b', 'a\nb', 'a\u0001b', 'a\u007fb']) {
      const r = await rig({ passOnSleep: 1, env: { USER: bad, LOGNAME: bad }, user: 'bad name' })
      await r.prowlet('service', 'install')
      const plist = r.files.files.get(PLIST)?.text ?? ''
      assert.ok(plist.includes('<key>PATH</key>'), 'control: the plist was written')
      assert.ok(
        !plist.includes('<key>USER</key>') && !plist.includes('<key>LOGNAME</key>'),
        JSON.stringify(bad),
      )
    }
  })
})

describe('the service PATH (the same programs init checked)', () => {
  // A finder that reads folders the way a shell does: the first folder of `search` that holds the name.
  const FOLDERS: Record<string, string[]> = {
    '/home/test/.nvm/v22/bin': ['node', 'claude', 'gh'],
    '/home/test/.local/bin': ['claude'],
    '/opt/homebrew/bin': ['gh', 'git'],
    '/usr/bin': ['git'],
  }
  const find = (name: string, search: string): string | undefined => {
    const folder = search.split(':').find((f) => FOLDERS[f]?.includes(name))
    return folder === undefined ? undefined : `${folder}/${name}`
  }
  const USER_PATH = '/home/test/.local/bin:/opt/homebrew/bin:/home/test/.nvm/v22/bin:/usr/bin'

  it('puts the folders of the checked claude, gh and git first and node after them', async () => {
    const r = await rig({ passOnSleep: 1, env: { PATH: USER_PATH }, find })
    r.ports.setup.nodePath = '/home/test/.nvm/v22/bin/node'
    await r.prowlet('service', 'install')
    const plist = r.files.files.get(PLIST)?.text ?? ''
    const path = /<key>PATH<\/key>\n\s*<string>(.*)<\/string>/.exec(plist)?.[1] ?? ''
    assert.equal(
      path,
      '/home/test/.local/bin:/opt/homebrew/bin:/home/test/.nvm/v22/bin:/usr/bin:/bin:/usr/sbin:/sbin',
    )
    for (const name of ['claude', 'gh', 'git']) {
      assert.equal(find(name, path), find(name, USER_PATH), name)
    }
  })

  it('keeps the owner PATH order of those folders, so a later folder cannot shadow an earlier tool', async () => {
    const user = '/opt/homebrew/bin:/home/test/.local/bin:/home/test/.nvm/v22/bin:/usr/bin'
    const r = await rig({ passOnSleep: 1, env: { PATH: user }, find })
    r.ports.setup.nodePath = '/home/test/.nvm/v22/bin/node'
    await r.prowlet('service', 'install')
    const path = /<key>PATH<\/key>\n\s*<string>(.*)<\/string>/.exec(
      r.files.files.get(PLIST)?.text ?? '',
    )?.[1]
    assert.ok(path?.startsWith('/opt/homebrew/bin:/home/test/.local/bin:/home/test/.nvm/v22/bin'))
    for (const name of ['claude', 'gh', 'git']) {
      assert.equal(find(name, path ?? ''), find(name, user), name)
    }
  })

  it("uses the formula's opt/<formula>/bin/node link in place of the versioned path when it exists", async () => {
    const r = await rig({
      passOnSleep: 1,
      files: { '/opt/homebrew/opt/node/bin/node': '' },
    })
    r.ports.setup.nodePath = '/opt/homebrew/Cellar/node/22.1.0/bin/node'
    await r.prowlet('service', 'install')
    const plist = r.files.files.get(PLIST)?.text ?? ''
    assert.ok(plist.includes('<string>/opt/homebrew/opt/node/bin/node</string>'))
    assert.ok(!plist.includes('Cellar'))
  })

  it('node@22 beside node: the file runs node@22, not the prefix link the other formula owns, and a second install restarts nothing', async () => {
    const cellar = '/opt/homebrew/Cellar/node@22/22.20.0/bin/node'
    const r = await rig({
      passOnSleep: 1,
      servicePid: 4242,
      files: { '/opt/homebrew/bin/node': '', '/opt/homebrew/opt/node@22/bin/node': '' },
    })
    r.ports.setup.nodePath = cellar
    await r.prowlet('service', 'install')
    const plist = r.files.files.get(PLIST)?.text ?? ''
    assert.ok(plist.includes('<string>/opt/homebrew/opt/node@22/bin/node</string>'), plist)
    assert.ok(!plist.includes('<string>/opt/homebrew/bin/node</string>'))
    // The service records the node it really runs; the next install must see the same node.
    r.store.patchState({
      startedWith: {
        version: r.ports.setup.version,
        nodePath: cellar,
        cliPath: r.ports.setup.cliPath,
        at: 1,
      },
      lastPassAt: r.clock.now() - 1_000,
    })
    const before = r.calls.length
    const again = await r.prowlet('service', 'install')
    assert.equal(again.code, 0)
    assert.ok(again.out.includes('nothing changed'), again.out)
    assert.ok(!r.calls.slice(before).some((c) => /kickstart|kill|restart/.test(c)))
  })

  it('keeps the versioned path when no link exists', async () => {
    const r = await rig({ passOnSleep: 1, files: { '/opt/homebrew/bin/node': '' } })
    r.ports.setup.nodePath = '/opt/homebrew/Cellar/node/22.1.0/bin/node'
    await r.prowlet('service', 'install')
    assert.ok((r.files.files.get(PLIST)?.text ?? '').includes('Cellar/node/22.1.0/bin/node'))
  })
})

describe('the marker that says PRowlet wrote a file', () => {
  const quoted = `<?xml version="1.0" encoding="UTF-8"?>\n<!-- mine -->\n<!-- ${PLIST_MARKER} -->\n<plist>mine</plist>\n`
  const copied = `<?xml version="1.0" encoding="UTF-8"?>\n<!-- a copy of a file -->\n${PLIST_MARKER}\n`

  it('a file that only quotes or copies the sentence elsewhere is foreign: install and remove leave it', async () => {
    for (const text of [quoted, copied, `${PLIST_MARKER}\n<plist/>\n`]) {
      const r = await rig({ files: { [PLIST]: text }, loaded: true })
      assert.equal((await r.prowlet('service', 'install')).code, 1)
      assert.equal((await r.prowlet('service', 'remove')).code, 1)
      assert.equal(r.files.files.get(PLIST)?.text, text)
      assert.ok(!r.calls.some((c) => c.includes('bootout') || c.includes('bootstrap')))
    }
  })

  it('a unit counts only with the marker as its first line; status says foreign otherwise', async () => {
    const r = await rig({
      platform: 'linux',
      files: { '/run/systemd/system': '', [UNIT]: `[Unit]\n${GOLDEN_UNIT}` },
    })
    assert.equal((await r.prowlet('service', 'remove')).code, 1)
    assert.ok(r.files.files.has(UNIT))
  })
})

describe('the systemd ExecStart', () => {
  it('doubles $ and %, and quotes each path', () => {
    const unit = systemdUnit({ ...INPUT, cliPath: '/h/$HOME/prow%let/bin/p.mjs' })
    assert.ok(unit.includes('ExecStart="/opt/node/bin/node" "/h/$$HOME/prow%%let/bin/p.mjs" start'))
  })
})

const CHECK = {
  repo: 'o/n',
  number: 1,
  seenUpdatedAt: null,
  verdict: 'accepted' as const,
  reason: null,
  baseline: false,
  checkedAt: 1,
  fingerprint: null,
  detail: null,
}
const JOB = {
  repo: 'o/n',
  number: 1,
  headSha: 'a'.repeat(40),
  baseSha: 'b'.repeat(40),
  baseRef: 'main',
  title: 't',
  author: 'a',
  via: 'user' as const,
  state: 'queued' as const,
  source: 'notification' as const,
}

describe('service install on a service that is already working', () => {
  it('unchanged, a live process and a fresh successful pass: running, with no wait', async () => {
    const r = await rig({
      files: { [PLIST]: GOLDEN_PLIST },
      loaded: true,
      servicePid: 900,
      startedWith: 'current',
    })
    r.store.patchState({ lastPassAt: r.clock.now() - 60_000 })
    const { code, out } = await r.prowlet('service', 'install')
    assert.equal(code, 0)
    assert.equal(r.state.sleeps, 0)
    assert.ok(out.includes('already running in the background; its last check was 60 s ago'), out)
  })

  it('unchanged, a live process and a review under way: running though no pass is recent', async () => {
    const r = await rig({
      files: { [PLIST]: GOLDEN_PLIST },
      loaded: true,
      servicePid: 900,
      startedWith: 'current',
    })
    r.store.saveCheck(CHECK, JOB)
    r.store.claimNext(r.clock.now())
    const { code, out } = await r.prowlet('service', 'install')
    assert.equal(code, 0)
    assert.ok(out.includes('busy with a review'), out)
  })

  it('unchanged and loaded but no process (a crash loop): not running, exit 1', async () => {
    const r = await rig({ files: { [PLIST]: GOLDEN_PLIST }, loaded: true, startedWith: 'current' })
    r.store.patchState({ lastPassAt: r.clock.now() - 1_000 })
    const { code, out, err } = await r.prowlet('service', 'install')
    assert.equal(code, 1)
    assert.ok(err.includes('loaded, but it has no running process'), err)
    assert.ok(err.includes(`prowlet status\` and ${LOG}`), err)
    assert.ok(!out.includes('already running'))
  })

  it('unchanged, a process, but the last pass failed: not running, exit 1', async () => {
    const r = await rig({
      files: { [PLIST]: GOLDEN_PLIST },
      loaded: true,
      servicePid: 900,
      startedWith: 'current',
    })
    r.store.patchState({
      lastPassAt: r.clock.now() - 1_000,
      lastFailure: { kind: 'network', message: 'x', at: r.clock.now() - 1_000 },
    })
    const { code, err } = await r.prowlet('service', 'install')
    assert.equal(code, 1)
    assert.ok(err.includes('loaded, but its last check failed ('), err)
  })

  it('unchanged, a process, but no pass for an hour or ever: not running, exit 1', async () => {
    for (const lastPassAt of [null, Date.parse('2026-11-25T21:00:00Z') - 3_600_000]) {
      const r = await rig({
        files: { [PLIST]: GOLDEN_PLIST },
        loaded: true,
        servicePid: 900,
        startedWith: 'current',
      })
      r.store.patchState({ lastPassAt })
      const { code, err } = await r.prowlet('service', 'install')
      assert.equal(code, 1)
      assert.ok(err.includes('loaded, but no recent successful pass'), err)
    }
  })

  it('reloaded: a review claimed after loading is life, though no pass is recorded', async () => {
    const r = await rig({ files: { [PLIST]: OLD_PLIST }, loaded: true, reviewOnSleep: 2 })
    const { code, out } = await r.prowlet('service', 'install')
    assert.equal(code, 0)
    assert.ok(out.includes('busy with a review'))
  })

  it('a review claimed before loading is not life', async () => {
    const r = await rig({ heartbeat: { waitMs: 4_000, pollMs: 2_000 } })
    r.store.saveCheck(
      {
        repo: 'o/n',
        number: 1,
        seenUpdatedAt: null,
        verdict: 'accepted',
        reason: null,
        baseline: false,
        checkedAt: 1,
        fingerprint: null,
        detail: null,
      },
      {
        repo: 'o/n',
        number: 1,
        headSha: 'a'.repeat(40),
        baseSha: 'b'.repeat(40),
        baseRef: 'main',
        title: 't',
        author: 'a',
        via: 'user',
        state: 'queued',
        source: 'notification',
      },
    )
    r.store.claimNext(r.clock.now() - 1)
    assert.deepEqual(await waitForHeartbeat(r.ports, r.clock.now()), { kind: 'none' })
  })
})

describe('the heartbeat counts only a successful pass', () => {
  it('a failed first pass is reported with its fixed reason, and install fails', async () => {
    const r = await rig({ failOnSleep: { call: 1, kind: 'token_unavailable' } })
    const since = r.clock.now()
    const first = await waitForHeartbeat(r.ports, since)
    assert.deepEqual(first, { kind: 'failed', failure: 'token_unavailable' })
    const again = await rig({ failOnSleep: { call: 1, kind: 'token_unavailable' } })
    const { code, err } = await again.prowlet('service', 'install')
    assert.equal(code, 1)
    assert.ok(err.startsWith('prowlet: its first check failed ('), err)
    assert.ok(err.includes('); PRowlet keeps retrying'), err)
    assert.ok(!err.includes('first check is done'))
  })
})

describe('a PRowlet running in the foreground', () => {
  it('is named, and its passes are not read as the service running', async () => {
    const r = await rig({ passOnSleep: 1, lockHeldBy: 4242 })
    const { code, out } = await r.prowlet('service', 'install')
    assert.equal(code, 0)
    assert.ok(
      out.includes(
        'Another PRowlet is running in the foreground (process 4242); the background service starts by itself when it stops.',
      ),
      out,
    )
    assert.ok(!out.includes('PRowlet is running; its first check'))
    assert.equal(r.state.sleeps, 0)
  })

  it('the service itself holding the lock is not a foreground holder', async () => {
    const r = await rig({
      files: { [PLIST]: GOLDEN_PLIST },
      loaded: true,
      lockHeldBy: 900,
      servicePid: 900,
    })
    const { out } = await r.prowlet('service', 'install')
    assert.ok(!out.includes('foreground'))
  })

  it('status in a container says the service cannot be installed here', async () => {
    const r = await rig({
      files: {
        '/.dockerenv': '',
        '/home/test/.prowlet/config.toml': `${PIN}[watch]\nallow = "all"\n`,
      },
    })
    const { out } = await r.prowlet('status')
    assert.ok(out.includes('cannot be installed here: this is a container'))
    assert.ok(!out.includes('sets it up'))
  })
})

describe('a systemd unit that is restarting itself', () => {
  const linux = {
    platform: 'linux',
    files: {
      '/run/systemd/system': '',
      [UNIT]: GOLDEN_UNIT,
      '/home/test/.prowlet/config.toml': `${PIN}[watch]\nallow = "all"\n`,
    },
  }

  it('status calls an auto-restarting unit loaded, and one that is only enabled', async () => {
    const restarting = await rig({ ...linux, loaded: true, activeState: 'activating' })
    assert.ok((await restarting.prowlet('status')).out.includes('installed and loaded'))
    const enabledDown = await rig({ ...linux, enabled: true })
    assert.ok((await enabledDown.prowlet('status')).out.includes('installed and loaded'))
  })

  it('remove disables an enabled unit even when it is not active', async () => {
    const r = await rig({ ...linux, enabled: true })
    const { code } = await r.prowlet('service', 'remove')
    assert.equal(code, 0)
    assert.ok(r.calls.includes('systemctl --user disable --now prowlet.service'))
    assert.ok(!r.files.files.has(UNIT))
  })

  it('install of an unchanged unit that is enabled but down starts it', async () => {
    const r = await rig({ ...linux, enabled: true, passOnSleep: 1 })
    const { code } = await r.prowlet('service', 'install')
    assert.equal(code, 0)
    assert.ok(r.calls.includes('systemctl --user enable --now prowlet.service'))
  })
})

describe('service install restarts a live service that runs something else', () => {
  const live = { files: { [PLIST]: GOLDEN_PLIST }, loaded: true, servicePid: 900 }

  it('after an update at the same path (another version) it kicks the service and waits for a pass', async () => {
    const r = await rig({ ...live, startedWith: 'other', passOnSleep: 1 })
    const { code, out } = await r.prowlet('service', 'install')
    assert.equal(code, 0)
    assert.ok(r.calls.includes('launchctl kill SIGTERM gui/501/dev.prowlet.service'))
    assert.ok(!r.calls.some((c) => c.includes('kickstart')), 'launchd restarts it by itself')
    assert.ok(!r.calls.some((c) => c.startsWith('launchctl bootstrap')))
    assert.ok(out.includes('Restarted the background service'), out)
    assert.ok(out.includes('its first check is done'), out)
  })

  it('a service that never recorded what it started with is restarted too', async () => {
    const r = await rig({ ...live, passOnSleep: 1 })
    await r.prowlet('service', 'install')
    assert.ok(r.calls.some((c) => c.startsWith('launchctl kill SIGTERM')))
    assert.ok(!r.calls.some((c) => c.startsWith('launchctl kickstart')))
  })

  it('the same version, command file and node: nothing is restarted', async () => {
    const r = await rig({ ...live, startedWith: 'current' })
    r.store.patchState({ lastPassAt: r.clock.now() - 1_000 })
    const { code, out } = await r.prowlet('service', 'install')
    assert.equal(code, 0)
    assert.ok(!r.calls.some((c) => /kickstart|launchctl kill|restart/.test(c)))
    assert.ok(out.includes('nothing changed'), out)
  })

  it('on systemd it is `systemctl --user restart`', async () => {
    const linux = { platform: 'linux', files: { '/run/systemd/system': '' }, passOnSleep: 1 }
    const first = await rig(linux)
    await first.prowlet('service', 'install')
    const r = await rig({
      ...linux,
      files: { ...linux.files, [UNIT]: first.files.files.get(UNIT)?.text ?? '' },
      loaded: true,
      servicePid: 900,
      startedWith: 'other',
    })
    const { code } = await r.prowlet('service', 'install')
    assert.equal(code, 0)
    assert.ok(r.calls.includes('systemctl --user restart prowlet.service'))
    assert.ok(
      !r.calls.includes('systemctl --user enable --now prowlet.service'),
      'the file was already right',
    )
  })

  it('a restart that fails is reported, naming the command', async () => {
    const r = await rig({ ...live, startedWith: 'other', load: ran(1, '', 'no such service\n') })
    const { code, err } = await r.prowlet('service', 'install')
    assert.equal(code, 1)
    assert.ok(err.includes('`launchctl kill SIGTERM` failed (exit 1: no such service)'), err)
  })

  it('a loaded service with no process has nothing to signal: a plain kickstart starts it', async () => {
    const r = await rig({
      files: { [PLIST]: GOLDEN_PLIST },
      loaded: true,
      startedWith: 'other',
      passOnSleep: 1,
    })
    const { code } = await r.prowlet('service', 'install')
    assert.equal(code, 0)
    assert.ok(r.calls.includes('launchctl kickstart gui/501/dev.prowlet.service'))
    assert.ok(!r.calls.some((c) => c.includes('kickstart -k') || c.includes('launchctl kill')))
  })
})

describe('lingering on Linux', () => {
  const linux = { platform: 'linux', files: { '/run/systemd/system': '' }, passOnSleep: 1 }

  it('says the service stops at logout when Linger is not yes, still exit 0, and never enables it', async () => {
    const r = await rig({ ...linux, linger: 'no' })
    const { code, out } = await r.prowlet('service', 'install')
    assert.equal(code, 0)
    assert.ok(
      out.includes(
        'It stops when you log out; to keep it running: `loginctl enable-linger tester`\n',
      ),
      out,
    )
    assert.ok(r.calls.includes('loginctl show-user tester --property=Linger --value'))
    assert.ok(!r.calls.some((c) => c.includes('enable-linger')))
  })

  it('says nothing when lingering is on, and nothing on macOS', async () => {
    const on = await rig({ ...linux, linger: 'yes' })
    assert.ok(!(await on.prowlet('service', 'install')).out.includes('log out'))
    const mac = await rig({ passOnSleep: 1 })
    await mac.prowlet('service', 'install')
    assert.ok(!mac.calls.some((c) => c.startsWith('loginctl')))
  })
})

describe('a long review is still life', () => {
  it('a review claimed 25 minutes ago (a first clone can take 30) still counts', async () => {
    const r = await rig({
      files: { [PLIST]: GOLDEN_PLIST },
      loaded: true,
      servicePid: 900,
      startedWith: 'current',
    })
    r.store.saveCheck(CHECK, JOB)
    r.store.claimNext(r.clock.now() - 25 * 60_000)
    const { code, out } = await r.prowlet('service', 'install')
    assert.equal(code, 0)
    assert.ok(out.includes('busy with a review'), out)
  })

  it('the window covers the checkout limits and the panel’s longest run, at the timeouts in force', () => {
    const rows: Timeouts[] = [
      DEFAULT_TIMEOUTS,
      { ...DEFAULT_TIMEOUTS, lensMs: 60 * 60_000, cloneMs: 90 * 60_000 },
      {
        traceMs: 60_000,
        lensMs: 60_000,
        topupMs: 60_000,
        crossMs: 60_000,
        verifyMs: 60_000,
        tiebreakMs: 60_000,
        askMs: 60_000,
        gitNetworkMs: 60_000,
        cloneMs: 60_000,
      },
    ]
    for (const timeouts of rows) {
      const needed =
        checkoutLimitMs(timeouts) +
        timeouts.traceMs +
        4 * timeouts.lensMs +
        TOPUP_MAX_BATCHES * timeouts.topupMs +
        timeouts.crossMs +
        2 * Math.max(timeouts.lensMs, timeouts.crossMs, timeouts.verifyMs) +
        4 * timeouts.verifyMs +
        timeouts.tiebreakMs +
        // the second check before a request for changes
        timeouts.verifyMs +
        timeouts.traceMs +
        timeouts.crossMs +
        2 * timeouts.verifyMs +
        timeouts.tiebreakMs +
        TOPUP_MAX_ASKS * READ_PASS_TIMEOUT_MS
      assert.ok(reviewLimitMs(timeouts) > needed)
      assert.equal(reviewLimitMs(timeouts), needed + 10 * 60_000)
    }
    assert.equal(reviewLimitMs(DEFAULT_TIMEOUTS), 384 * 60_000)
  })

  const claimedMinutesAgo = async (minutes: number, config: string | null) => {
    const r = await rig({
      files: {
        [PLIST]: GOLDEN_PLIST,
        ...(config === null ? {} : { '/home/test/.prowlet/config.toml': config }),
      },
      loaded: true,
      servicePid: 900,
      startedWith: 'current',
    })
    r.store.saveCheck(CHECK, JOB)
    r.store.claimNext(r.clock.now() - minutes * 60_000)
    return r.prowlet('service', 'install')
  }

  it('a review claimed 390 minutes ago counts only when [timeouts] allow a review that long', async () => {
    const raised = `${PIN}[watch]\nallow = "all"\n[timeouts]\nlens_minutes = 60\n`
    const kept = await claimedMinutesAgo(390, raised)
    assert.equal(kept.code, 0)
    assert.ok(kept.out.includes('busy with a review'), kept.out)
    for (const config of [`${PIN}[watch]\nallow = "all"\n`, null, 'not toml [[[']) {
      const dead = await claimedMinutesAgo(390, config)
      assert.equal(dead.code, 1, String(config))
      assert.ok(dead.err.includes('no recent successful pass'), dead.err)
    }
  })
})

describe('a stale review row is not life', () => {
  it('a review claimed hours ago does not make an unchanged service count as working', async () => {
    const r = await rig({
      files: { [PLIST]: GOLDEN_PLIST },
      loaded: true,
      servicePid: 900,
      startedWith: 'current',
    })
    r.store.saveCheck(CHECK, JOB)
    r.store.claimNext(r.clock.now() - 7 * 3_600_000)
    const { code, err } = await r.prowlet('service', 'install')
    assert.equal(code, 1)
    assert.ok(err.includes('no recent successful pass'), err)
  })
})

describe('prowlet restart', () => {
  const live = { files: { [PLIST]: GOLDEN_PLIST }, loaded: true, servicePid: 900 }

  it('restarts a live service even when the same PRowlet started it, then waits for a pass', async () => {
    const r = await rig({ ...live, startedWith: 'current', passOnSleep: 1 })
    const { code, out, err } = await r.prowlet('restart')
    assert.equal(code, 0, err)
    assert.ok(r.calls.includes('launchctl kill SIGTERM gui/501/dev.prowlet.service'))
    assert.ok(!r.calls.some((c) => c.startsWith('launchctl bootstrap') || c.includes('bootout')))
    assert.equal(r.files.files.get(PLIST)?.text, GOLDEN_PLIST, 'nothing is written')
    assert.ok(out.includes(`Restarted the background service (${PLIST})`), out)
    assert.ok(out.includes('PRowlet is running; its first check is done'), out)
  })

  it('a loaded service with no process is started with a plain kickstart', async () => {
    const r = await rig({ files: { [PLIST]: GOLDEN_PLIST }, loaded: true, passOnSleep: 1 })
    const { code } = await r.prowlet('restart')
    assert.equal(code, 0)
    assert.ok(r.calls.includes('launchctl kickstart gui/501/dev.prowlet.service'))
  })

  it('on systemd it is `systemctl --user restart`', async () => {
    const linux = { platform: 'linux', files: { '/run/systemd/system': '' }, passOnSleep: 1 }
    const first = await rig(linux)
    await first.prowlet('service', 'install')
    const r = await rig({
      ...linux,
      files: { ...linux.files, [UNIT]: first.files.files.get(UNIT)?.text ?? '' },
      loaded: true,
      servicePid: 900,
      startedWith: 'current',
    })
    const { code } = await r.prowlet('restart')
    assert.equal(code, 0)
    assert.ok(r.calls.includes('systemctl --user restart prowlet.service'))
  })

  it('with no service installed it says so and names `prowlet service install`', async () => {
    const r = await rig({})
    const { code, out, err } = await r.prowlet('restart')
    assert.equal(code, 1)
    assert.equal(out, '')
    assert.equal(
      err,
      'prowlet: no background service is installed; `prowlet service install` sets it up\n',
    )
    assert.ok(!r.calls.some((c) => /kill|kickstart|restart/.test(c)))
  })

  it('an installed service that is not loaded is left alone', async () => {
    const r = await rig({ files: { [PLIST]: GOLDEN_PLIST } })
    const { code, err } = await r.prowlet('restart')
    assert.equal(code, 1)
    assert.ok(err.includes('installed but not running; `prowlet service install` loads it'), err)
    assert.ok(!r.calls.some((c) => /kill|kickstart/.test(c)))
  })

  it('a foreground `prowlet start` holding the lock is named and nothing is restarted', async () => {
    const r = await rig({ ...live, lockHeldBy: 4242 })
    const { code, out } = await r.prowlet('restart')
    assert.equal(code, 0)
    assert.ok(
      out.includes('Another PRowlet is running in the foreground (process 4242)') &&
        out.includes('Nothing was restarted.'),
      out,
    )
    assert.ok(!r.calls.some((c) => /kill|kickstart|restart/.test(c)))
  })

  it('the service itself holding the lock is restarted', async () => {
    const r = await rig({ ...live, lockHeldBy: 900, passOnSleep: 1 })
    const { code } = await r.prowlet('restart')
    assert.equal(code, 0)
    assert.ok(r.calls.some((c) => c.startsWith('launchctl kill SIGTERM')))
  })

  it('an old startup file is rewritten and reloaded by restart, as install does', async () => {
    const old = GOLDEN_PLIST.replace(/\s*<key>ExitTimeOut<\/key>\s*<integer>180<\/integer>/, '')
    assert.notEqual(old, GOLDEN_PLIST, 'control: the old file differs')
    const r = await rig({ files: { [PLIST]: old }, loaded: true, servicePid: 900, passOnSleep: 1 })
    const { code, out, err } = await r.prowlet('restart')
    assert.equal(code, 0, err)
    assert.equal(r.files.files.get(PLIST)?.text, GOLDEN_PLIST)
    assert.ok(r.calls.includes('launchctl bootout gui/501/dev.prowlet.service'))
    assert.ok(r.calls.includes(`launchctl bootstrap gui/501 ${PLIST}`))
    assert.ok(out.includes('Updated the startup file and restarted the background service'), out)
  })

  describe('a changed startup file on macOS', () => {
    const old = GOLDEN_PLIST.replace(/\s*<key>ExitTimeOut<\/key>\s*<integer>180<\/integer>/, '')
    const stale = { files: { [PLIST]: old }, loaded: true, servicePid: 900 }

    const noScreen = async (over: Parameters<typeof rig>[0]): Promise<void> => {
      const r = await rig({ ...stale, passOnSleep: 1, ...over })
      const { code, out, err } = await r.prowlet('restart')
      assert.equal(code, 0, err)
      assert.ok(!r.calls.some((c) => c.includes('bootout') || c.startsWith('launchctl bootstrap')))
      assert.ok(r.calls.includes('launchctl kill SIGTERM gui/501/dev.prowlet.service'))
      assert.equal(r.files.files.get(PLIST)?.text, old, 'the file is not written')
      assert.equal(r.files.writes.length, 0)
      assert.ok(
        out.includes('The startup file has changed, so run `prowlet restart` at the screen'),
        out,
      )
    }

    it('over SSH it restarts the loaded job as it is and writes nothing', async () => {
      await noScreen({ env: { SSH_CONNECTION: '10.0.0.1 1 10.0.0.2 22' } })
    })

    it('a session that is not Aqua (cron, sudo -u, a launchd job) takes the same path', async () => {
      await noScreen({ session: 'Background' })
    })

    it('a managername that cannot be read counts as no screen session', async () => {
      await noScreen({ session: 'fail' })
    })

    it('in an Aqua session the file is rewritten and loaded', async () => {
      const r = await rig({ ...stale, passOnSleep: 1 })
      const { code } = await r.prowlet('restart')
      assert.equal(code, 0)
      assert.ok(r.calls.includes('launchctl managername'))
      assert.equal(r.files.files.get(PLIST)?.text, GOLDEN_PLIST)
    })

    it('a restore write that fails says the service is not loaded', async () => {
      const r = await rig({ ...stale, bootstrapResults: [ran(5), ran(5)] })
      const real = r.files.writeAtomic.bind(r.files)
      let writes = 0
      r.files.writeAtomic = (path, text, mode, privateFolder) => {
        writes += 1
        if (writes === 2) return Promise.reject(Object.assign(new Error('x'), { code: 'EIO' }))
        return real(path, text, mode, privateFolder)
      }
      const { code, err } = await r.prowlet('restart')
      assert.equal(code, 1)
      assert.ok(err.includes('previous startup file could not be put back'), err)
      assert.ok(err.includes('`prowlet service install`'), err)
    })

    it('a refused bootstrap puts the previous file back and loads it', async () => {
      const r = await rig({ ...stale, bootstrapResults: [ran(5), ran(5)], passOnSleep: 1 })
      const { code, err } = await r.prowlet('restart')
      assert.equal(code, 1)
      assert.ok(
        err.includes('previous one is back in place and the service is running as before'),
        err,
      )
      assert.equal(r.files.files.get(PLIST)?.text, old)
      assert.equal(r.calls.filter((c) => c.startsWith('launchctl bootstrap')).length, 3)
    })

    it('a job still listed for a few polls after bootout is waited for, then loaded without a refusal', async () => {
      const r = await rig({ ...stale, stopsAfterPrints: 3, passOnSleep: 1 })
      const slept = r.clock.now()
      const { code, err } = await r.prowlet('restart')
      assert.equal(code, 0, err)
      assert.equal(r.files.files.get(PLIST)?.text, GOLDEN_PLIST)
      assert.equal(r.calls.filter((c) => c.startsWith('launchctl bootstrap')).length, 1)
      const bootout = r.calls.findIndex((c) => c.startsWith('launchctl bootout'))
      const bootstrap = r.calls.findIndex((c) => c.startsWith('launchctl bootstrap'))
      const prints = r.calls
        .slice(bootout, bootstrap)
        .filter((c) => c.startsWith('launchctl print'))
      assert.equal(prints.length, 4, 'three polls that still find it, one that does not')
      assert.ok(r.clock.now() - slept >= 1_500, 'it waited by the injected sleeper')
    })

    it('a bootstrap refused with exit 5 once is tried again once the job is gone', async () => {
      const r = await rig({ ...stale, bootstrapResults: [ran(5)], passOnSleep: 1 })
      const { code, err } = await r.prowlet('restart')
      assert.equal(code, 0, err)
      assert.equal(r.files.files.get(PLIST)?.text, GOLDEN_PLIST)
      assert.equal(r.calls.filter((c) => c.startsWith('launchctl bootstrap')).length, 2)
    })

    it('a refusal that is not exit 5 is not retried', async () => {
      const r = await rig({ ...stale, load: ran(1), passOnSleep: 1 })
      const { code } = await r.prowlet('restart')
      assert.equal(code, 1)
      assert.equal(r.calls.filter((c) => c.startsWith('launchctl bootstrap')).length, 2)
    })

    it('a job that never goes away within the wait is not bootstrapped beside, and the file is untouched', async () => {
      const r = await rig({ ...stale, stopsAfterPrints: Number.POSITIVE_INFINITY })
      const began = r.clock.now()
      const { code, err } = await r.prowlet('restart')
      assert.equal(code, 1)
      assert.ok(r.clock.now() - began >= 30_000, 'it waited out the bound')
      assert.ok(err.includes('the running service did not stop'), err)
      assert.ok(err.includes('Run `prowlet service install` in a minute'), err)
      assert.ok(!r.calls.some((c) => c.startsWith('launchctl bootstrap')))
      assert.equal(r.files.writes.length, 0)
      assert.equal(r.files.files.get(PLIST)?.text, old)
    })

    it('a refusal while the job is still listed gets no retry and keeps the first refusal', async () => {
      const r = await rig({
        ...stale,
        bootstrapResults: [ran(5)],
        listedAfterRefusal: Number.POSITIVE_INFINITY,
        passOnSleep: 1,
      })
      const began = r.clock.now()
      const { code, err } = await r.prowlet('restart')
      assert.equal(code, 1)
      assert.ok(err.includes('`launchctl bootstrap` failed (exit 5);'), err)
      assert.ok(r.clock.now() - began >= 30_000, 'it waited out the bound')
      assert.equal(
        r.calls.filter((c) => c.startsWith('launchctl bootstrap')).length,
        2,
        'the refused new file, then the previous one: no retry of the new file',
      )
    })

    it('a print that errors during the wait is not "gone": it keeps polling until the job is really gone', async () => {
      const r = await rig({ ...stale, printErrors: 4, passOnSleep: 1 })
      const began = r.clock.now()
      const { code, err } = await r.prowlet('restart')
      assert.equal(code, 0, err)
      assert.ok(r.clock.now() - began >= 2_000, 'four failed prints are four polls')
      const bootout = r.calls.findIndex((c) => c.startsWith('launchctl bootout'))
      const bootstrap = r.calls.findIndex((c) => c.startsWith('launchctl bootstrap'))
      const prints = r.calls
        .slice(bootout, bootstrap)
        .filter((c) => c.startsWith('launchctl print'))
      assert.equal(prints.length, 5, 'four errors, then the answer that the job is gone')
      assert.equal(r.calls.filter((c) => c.startsWith('launchctl bootstrap')).length, 1)
    })

    it('a print that keeps erroring is treated as still loaded at the bound: no bootstrap', async () => {
      const r = await rig({ ...stale, printErrors: Number.POSITIVE_INFINITY })
      const began = r.clock.now()
      const { code, err } = await r.prowlet('restart')
      assert.equal(code, 1)
      assert.ok(err.includes('the running service did not stop'), err)
      assert.ok(r.clock.now() - began >= 30_000, 'it waited out the bound')
      assert.ok(!r.calls.some((c) => c.startsWith('launchctl bootstrap')))
      assert.equal(r.files.writes.length, 0)
    })

    it('the retry after exit 5 comes only after a pause of at least one poll, even when the job is already gone', async () => {
      const r = await rig({ ...stale, bootstrapResults: [ran(5)], passOnSleep: 1 })
      const run = r.ports.processes.run
      const at: number[] = []
      r.ports.processes.run = (file, args, o) => {
        if (args[0] === 'bootstrap') at.push(r.clock.now())
        return run(file, args, o)
      }
      const { code, err } = await r.prowlet('restart')
      assert.equal(code, 0, err)
      assert.equal(at.length, 2)
      assert.ok((at[1] ?? 0) - (at[0] ?? 0) >= 500, `paused ${(at[1] ?? 0) - (at[0] ?? 0)} ms`)
    })

    it('the rollback waits and retries the same way when its bootstrap meets the race', async () => {
      const r = await rig({
        ...stale,
        bootstrapResults: [ran(5), ran(5), ran(5)],
        passOnSleep: 1,
      })
      const { code, err } = await r.prowlet('restart')
      assert.equal(code, 1)
      assert.ok(err.includes('the service is running as before'), err)
      assert.equal(r.files.files.get(PLIST)?.text, old)
      assert.equal(r.calls.filter((c) => c.startsWith('launchctl bootstrap')).length, 4)
    })

    it('both bootstraps refused says plainly that the service is not loaded', async () => {
      const r = await rig({ ...stale, load: ran(5) })
      const { code, err } = await r.prowlet('restart')
      assert.equal(code, 1)
      assert.ok(err.includes('The service is not loaded'), err)
      assert.ok(err.includes('`prowlet service install`'), err)
    })
  })

  it('a shell that cannot find a tool still restarts, and says the file was not refreshed', async () => {
    const r = await rig({ ...live, tools: { git: '/usr/bin/git' }, passOnSleep: 1 })
    const { code, out } = await r.prowlet('restart')
    assert.equal(code, 0)
    assert.ok(r.calls.includes('launchctl kill SIGTERM gui/501/dev.prowlet.service'))
    assert.ok(out.includes('The startup file could not be refreshed'), out)
    assert.ok(out.includes('`prowlet service install`'), out)
  })

  it('a current startup file gets only the kill, no rewrite or bootstrap', async () => {
    const r = await rig({ ...live, passOnSleep: 1 })
    await r.prowlet('restart')
    assert.ok(r.calls.includes('launchctl kill SIGTERM gui/501/dev.prowlet.service'))
    assert.ok(!r.calls.some((c) => c.startsWith('launchctl bootstrap') || c.includes('bootout')))
    assert.equal(r.files.writes.length, 0)
  })

  it('a restart whose new process never confirms fails and names `prowlet status`', async () => {
    const r = await rig({ ...live })
    const { code, out, err } = await r.prowlet('restart')
    assert.equal(code, 1)
    assert.ok(out.includes('Restarted the background service'), out)
    assert.ok(err.includes('`prowlet status`') && err.includes(LOG), err)
  })

  it('a systemd unit that is installed but inactive is left alone', async () => {
    const linux = { platform: 'linux', files: { '/run/systemd/system': '' } }
    const first = await rig({ ...linux, passOnSleep: 1 })
    await first.prowlet('service', 'install')
    const r = await rig({
      ...linux,
      files: { ...linux.files, [UNIT]: first.files.files.get(UNIT)?.text ?? '' },
    })
    const { code, err } = await r.prowlet('restart')
    assert.equal(code, 1)
    assert.ok(err.includes('installed but not running'), err)
    assert.ok(!r.calls.some((c) => c.includes('restart prowlet.service')))
  })

  it('with no manager (CI=true) it says why and does nothing', async () => {
    const r = await rig({ env: { CI: 'true' } })
    const { code, err } = await r.prowlet('restart')
    assert.equal(code, 1)
    assert.ok(err.includes('CI=true: a CI runner is thrown away after the job'), err)
    assert.ok(!r.calls.some((c) => /kill|kickstart|restart/.test(c)))
  })

  it('a restart the manager refuses is reported, naming the command', async () => {
    const r = await rig({ ...live, load: ran(1, '', 'no such service\n') })
    const { code, err } = await r.prowlet('restart')
    assert.equal(code, 1)
    assert.ok(err.includes('`launchctl kill SIGTERM` failed (exit 1: no such service)'), err)
  })

  it('says it is not built for an argument: the usage line', async () => {
    const r = await rig(live)
    const { code, err } = await r.prowlet('restart', 'now')
    assert.equal(code, 2)
    assert.equal(err, 'prowlet: usage: prowlet restart\n')
  })
})
