import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { HOME_READ_DENY, buildClaudeArgs, readDenyRules } from '../../src/core/engineArgs.js'
import { runPanelWithoutTrace as runPanel } from '../legacyPanel.js'
import type { ProcessPort, StartOptions } from '../../src/core/ports.js'
import { CLEAR_CHECK_PROMPT, runClearCheck } from '../../src/core/runner.js'
import { ranWith } from '../fixtures/usageLimit.js'
import {
  ROOT,
  STATE,
  agree,
  major,
  normal,
  request,
  scriptedPanel,
  stream,
} from '../tripwireFixtures.js'

const NAMED = [
  '~/.ssh',
  '~/.aws',
  '~/.config/gh',
  '~/.gnupg',
  '~/.netrc',
  '~/.git-credentials',
  '~/.config/git/credentials',
  '~/.npmrc',
  '~/.pypirc',
  '~/.pgpass',
  '~/.cargo/credentials.toml',
  '~/.gem/credentials',
  '~/.terraform.d/credentials.tfrc.json',
  '~/.docker',
  '~/.kube',
  '~/.config/gcloud',
  '~/.azure',
  '~/.config/op',
  '~/.password-store',
  '~/.local/share/keyrings',
  '~/Library/Keychains',
  '~/.m2/settings.xml',
  '~/.m2/settings-security.xml',
  '~/.gradle/gradle.properties',
  '~/.nuget/NuGet/NuGet.Config',
  '~/.config/NuGet/NuGet.Config',
  '~/.composer/auth.json',
  '~/.config/composer/auth.json',
  '~/.bundle/config',
  '~/.pip/pip.conf',
  '~/.config/pip/pip.conf',
  '~/.yarnrc.yml',
  '~/.yarnrc',
  '~/.zsh_history',
  '~/.bash_history',
  '~/.local/share/fish/fish_history',
  '~/.python_history',
  '~/.node_repl_history',
  '~/.claude',
  '~/.claude.json',
  '~/.zshrc',
  '~/.zshrc.local',
  '~/.zprofile',
  '~/.zshenv',
  '~/.bashrc',
  '~/.bash_profile',
  '~/.profile',
  '~/.config/fish',
]

/** The deny rules inside the one `--settings` argument of a call. */
function denyOf(args: readonly string[]): string[] {
  const at = args.indexOf('--settings')
  assert.notEqual(at, -1, 'no --settings argument')
  assert.equal(args.indexOf('--settings', at + 1), -1, 'more than one --settings argument')
  const parsed = JSON.parse(args[at + 1] ?? '') as {
    permissions: { deny: string[] }
    disableAllHooks: boolean
  }
  assert.deepEqual(Object.keys(parsed), ['permissions', 'disableAllHooks'])
  assert.equal(
    parsed.disableAllHooks,
    true,
    'no hook of the owner’s runs in a pull request’s checkout',
  )
  assert.deepEqual(Object.keys(parsed.permissions), ['deny'])
  return parsed.permissions.deny
}

describe('the read deny rules', () => {
  it('list every credential and private folder, written with ~ so they name no user', () => {
    assert.deepEqual(
      HOME_READ_DENY.map((entry) => entry.path.replace(/\/$/, '')),
      NAMED,
    )
    const rules = readDenyRules({ home: '/Users/x', checkout: ROOT })
    for (const path of NAMED) {
      assert.ok(
        rules.some((rule) => rule === `Read(${path}/**)` || rule === `Read(${path})`),
        path,
      )
    }
    assert.ok(rules.includes('Read(~/.ssh/**)'), 'a folder rule covers everything under it')
    assert.ok(rules.includes('Read(~/.netrc)'), 'a file rule names the file')
    assert.ok(!rules.join('').includes('/Users/x'))
    assert.ok(HOME_READ_DENY.every((entry) => entry.why.length > 10))
  })

  it('add the state folder and a moved Claude config folder, as absolute paths with the // prefix', () => {
    const rules = readDenyRules({
      home: '/Users/x',
      stateFolder: STATE,
      claudeConfigDir: '/Volumes/cfg/claude/',
      checkout: ROOT,
    })
    assert.ok(rules.includes('Read(//Users/x/.prowlet/**)'))
    assert.ok(rules.includes('Read(//Volumes/cfg/claude/**)'))
    assert.equal(rules.length, NAMED.length + 2)
  })

  it('leave out the state folder when it holds the checkout or sits inside it, and never cover the checkout', () => {
    for (const stateFolder of ['/tmp', '/tmp/prowlet-ab12', `${ROOT}/state`, '/']) {
      const rules = readDenyRules({ home: '/Users/x', stateFolder, checkout: ROOT })
      assert.equal(rules.length, NAMED.length, stateFolder)
    }
    for (const rule of readDenyRules({ home: '/Users/x', stateFolder: STATE, checkout: ROOT })) {
      assert.ok(!rule.includes(ROOT))
    }
  })

  it('compare the state and config folders with the checkout under both spellings of /var, /tmp and /etc', () => {
    const checkout = '/var/folders/ab/cd/T/prowlet-workspaces/run-1/tree'
    for (const folder of [
      '/private/var/folders/ab/cd/T',
      '/private/var/folders/ab/cd/T/prowlet-workspaces',
    ]) {
      for (const input of [{ stateFolder: folder }, { claudeConfigDir: folder }]) {
        const rules = readDenyRules({ home: '/Users/x', checkout, ...input })
        assert.equal(rules.length, NAMED.length, folder)
      }
    }
    assert.equal(
      readDenyRules({
        home: '/Users/x',
        stateFolder: '/tmp/state',
        checkout: '/private/tmp/c/tree',
      }).length,
      NAMED.length + 1,
      'an unrelated folder keeps its rule',
    )
    assert.throws(() =>
      readDenyRules({ home: '/private/tmp/h', checkout: '/tmp/h/.ssh/work/tree' }),
    )
  })

  it('judge a checkout by every spelling it is given, and add a rule for the real path of a linked state folder', () => {
    const real = readDenyRules({
      home: '/Users/x',
      stateFolder: '/Users/x/.prowlet',
      stateFolderReal: '/Volumes/data/prowlet-state',
      checkout: [ROOT, '/Volumes/data/T/run-1/tree'],
    })
    assert.ok(real.includes('Read(//Users/x/.prowlet/**)'))
    assert.ok(real.includes('Read(//Volumes/data/prowlet-state/**)'))
    const covering = readDenyRules({
      home: '/Users/x',
      stateFolder: '/Users/x/.prowlet',
      stateFolderReal: '/Volumes/data',
      checkout: [ROOT, '/Volumes/data/T/run-1/tree'],
    })
    assert.ok(
      !covering.some((rule) => rule.includes('/Volumes/data')),
      'a real path above the checkout is left out',
    )
    assert.throws(() =>
      readDenyRules({ home: '/Users/x', checkout: [ROOT, '/Users/x/.ssh/T/tree'] }),
    )
  })

  it('refuse to start a pass when a home entry would cover the checkout', () => {
    assert.throws(() => readDenyRules({ home: '/Users/x', checkout: '/Users/x/.ssh/work' }))
    assert.throws(() => readDenyRules({ home: '/Users/x', checkout: '/Users/x/.claude' }))
    assert.doesNotThrow(() => readDenyRules({ home: '/Users/x', checkout: '/Users/x/work/repo' }))
  })

  it('are sent as the one --settings argument of the vector, as valid JSON holding nothing else', () => {
    const rules = readDenyRules({ home: '/Users/x', stateFolder: STATE, checkout: ROOT })
    const args = buildClaudeArgs({ effort: 'medium', maxBudgetUsd: null, readDeny: rules })
    assert.deepEqual(denyOf(args), rules)
    assert.deepEqual(args.slice(0, 4), ['-p', '--setting-sources', 'user', '--settings'])
  })
})

describe('every kind of pass carries the deny rules', () => {
  const contains = (calls: { args: readonly string[] }[], expected: number) => {
    assert.equal(calls.length, expected)
    for (const call of calls) {
      const deny = denyOf(call.args)
      for (const path of NAMED) {
        assert.ok(
          deny.some((rule) => rule === `Read(${path}/**)` || rule === `Read(${path})`),
          path,
        )
      }
      assert.ok(deny.includes('Read(//Users/x/.prowlet/**)'))
      assert.ok(!call.args.join('\n').includes(ROOT), 'the checkout path is in no argument')
    }
  }

  it('the lenses, the cross-examination and the verifier', async () => {
    const { deps, calls } = scriptedPanel(
      [major, normal, agree, stream('panel-verify-confirmed')],
      {
        stateFolder: STATE,
      },
    )
    // three lenses need a risky file; two lenses, cross and verifier give four passes
    const result = await runPanel(deps, request)
    assert.ok(result.ok, JSON.stringify(result))
    contains(calls, 4)
    assert.deepEqual(
      calls.map((c) => c.args.slice(-3)),
      calls.map(() => ['--output-format', 'stream-json', '--verbose']),
    )
  })

  it('the scrutiny lens', async () => {
    const risky = {
      ...request,
      diff: `${request.diff}diff --git a/package.json b/package.json\n--- a/package.json\n+++ b/package.json\n@@ -1,2 +1,3 @@\n {\n+"x":1\n }\n`,
      changedFiles: ['src/a.ts', 'src/b.ts', 'package.json'],
    }
    const { deps, calls } = scriptedPanel([normal, normal, normal, normal, normal], {
      stateFolder: STATE,
    })
    deps.workspace.list = async () =>
      risky.changedFiles.map((path) => ({ path, kind: 'file' as const }))
    await runPanel(deps, risky)
    // the three lenses leave package.json unread, so the top-up is the fourth pass, and asks once more in the fifth
    contains(calls, 5)
  })

  it('leaves the state folder out when it holds the real path of the checkout, and does not start when a denied folder does', async () => {
    const real = '/Volumes/x/T/prowlet-workspaces/run-1/tree'
    const held = scriptedPanel(
      [normal, normal],
      { stateFolder: '/Volumes/x/T' },
      { root: ROOT, realRoot: real },
    )
    const ok = await runPanel(held.deps, request)
    assert.ok(ok.ok, JSON.stringify(ok))
    for (const call of held.calls)
      assert.ok(!denyOf(call.args).some((rule) => rule.includes('/Volumes/x')))

    const under = scriptedPanel(
      [normal, normal],
      {},
      { root: ROOT, realRoot: '/Users/x/.ssh/T/tree' },
    )
    const refused = await runPanel(under.deps, request)
    assert.ok(!refused.ok && refused.failure.kind === 'spawn-failed')
    assert.equal(under.calls.length, 0, 'no claude was started')
  })

  it('the usage-limit clear check', async () => {
    const calls: { args: readonly string[]; options: StartOptions }[] = []
    const processes: ProcessPort = {
      run: async (_file, args, options) => {
        calls.push({ args, options })
        return ranWith({
          code: 0,
          stdout: JSON.stringify({
            type: 'result',
            subtype: 'success',
            is_error: false,
            result: 'ok',
          }),
        })
      },
    }
    const deps = {
      processes,
      env: { HOME: '/Users/x', PATH: '/p' },
      programs: { find: async () => '/opt/bin/claude' },
      stateFolder: STATE,
    }
    assert.deepEqual(await runClearCheck(deps, '/tmp/prowlet-check'), { kind: 'answered' })
    contains(calls, 1)
    assert.equal(calls[0]?.options.stdin, CLEAR_CHECK_PROMPT)
  })
})
