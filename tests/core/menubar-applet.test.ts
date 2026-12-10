// The applet's source, its Info.plist edits and the launchd agent, as text; and, on a Mac, a real `osacompile` of the
// source in a temporary folder (nothing is installed, loaded or started).

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import {
  AGENT_LABEL,
  AGENT_MARKER,
  BUNDLE_ID,
  COMMAND_SECONDS,
  POLL_SECONDS,
  agentPlist,
  appleScriptString,
  appletSource,
  isOurAgent,
  plistEdits,
} from '../../src/core/menubar-applet.js'
import { MENU_MODEL_VERSION, unreachableModel } from '../../src/core/menubar-model.js'
import { nodeAppletFiles } from '../../src/ports/menubar.js'
import { nodeProcesses } from '../../src/ports/process.js'

const ROOT = join(import.meta.dirname, '..', '..', '..')
const INPUT = { nodePath: '/opt/node/bin/node', cliPath: '/opt/prowlet/bin/prowlet.mjs' }

describe('the applet source', () => {
  const source = appletSource(INPUT)

  it('polls on a fixed interval and gives each command a time limit', () => {
    assert.equal(POLL_SECONDS, 30)
    assert.ok(source.includes('property pollSeconds : 30'))
    assert.ok(source.includes('return pollSeconds'))
    assert.ok(source.includes(`property commandSeconds : ${COMMAND_SECONDS}`))
    assert.ok(source.includes(`property modelVersion : ${MENU_MODEL_VERSION}`))
  })

  it('sets the accessory activation policy from inside the applet', () => {
    assert.ok(
      source.includes(
        "setActivationPolicy:(current application's NSApplicationActivationPolicyAccessory)",
      ),
    )
  })

  it('names the two programs it runs as string literals, and nothing else of the machine', () => {
    assert.ok(source.includes('property prowletNode : "/opt/node/bin/node"'))
    assert.ok(source.includes('property prowletCli : "/opt/prowlet/bin/prowlet.mjs"'))
    assert.ok(
      source.startsWith(
        '-- Written by prowlet menubar install; prowlet menubar remove deletes it.\n',
      ),
    )
  })

  it('runs every program as a file and an argument list, never through a shell', () => {
    assert.ok(!/do shell script/i.test(source))
    assert.ok(!/quoted form/i.test(source))
    assert.ok(!/run script/i.test(source))
    assert.ok(source.includes('NSTask'))
    assert.ok(source.includes('setLaunchPath:prowletNode'))
    assert.ok(source.includes('setArguments:({prowletCli} & arguments)'))
  })

  it('asks the model of the TypeScript side and acts only through prowlet commands', () => {
    assert.ok(source.includes('{"menubar", "model", "--json"}'))
    for (const word of ['{"open"}', '{"pause"}', '{"resume"}', '{"menubar", "link", ']) {
      assert.ok(source.includes(word), word)
    }
  })

  it('carries the fixed fallback menu as an escaped literal that parses back to the model', () => {
    const line = source.split('\n').find((l) => l.startsWith('property fallbackModel : '))
    assert.ok(line !== undefined)
    const literal = line.slice('property fallbackModel : '.length)
    assert.ok(literal.startsWith('"') && literal.endsWith('"'))
    const text = literal.slice(1, -1).replace(/\\(["\\])/g, '$1')
    assert.deepEqual(JSON.parse(text), unreachableModel())
  })

  it('puts a path that tries to leave its string literal inside the literal, escaped', () => {
    const hostile = '/x" & (do shell script "id") & "'
    const bad = appletSource({ nodePath: hostile, cliPath: '/c\\"d' })
    assert.ok(bad.includes(`property prowletNode : ${appleScriptString(hostile)}`))
    assert.ok(bad.includes('property prowletNode : "/x\\" & (do shell script \\"id\\") & \\""'))
    assert.ok(bad.includes('property prowletCli : "/c\\\\\\"d"'))
    assert.ok(!bad.split('\n').some((l) => l.startsWith('do shell script')))
    assert.equal(appleScriptString('a"b\\c'), '"a\\"b\\\\c"')
  })
})

describe('the Info.plist edits', () => {
  const flat = plistEdits().map((edit) => edit.join(' '))

  it('make it an agent app, so macOS gives it no Dock tile and no menu bar of its own', () => {
    assert.ok(flat.includes('-replace LSUIElement -bool true'))
  })

  it('name it PRowlet, with its own identifier', () => {
    assert.ok(flat.includes(`-replace CFBundleIdentifier -string ${BUNDLE_ID}`))
    assert.ok(flat.includes('-replace CFBundleName -string PRowlet'))
    assert.equal(BUNDLE_ID, AGENT_LABEL)
  })

  it('are argument lists, with no value built from outside data', () => {
    for (const edit of plistEdits()) {
      assert.equal(edit[0], '-replace')
      assert.ok(
        edit.every((word) => !/[\s;|&$`]/.test(word)),
        edit.join(' '),
      )
    }
  })
})

describe('the launchd agent', () => {
  const env = [
    ['PATH', '/opt/node/bin:/usr/bin:/bin'],
    ['HOME', '/home/test'],
  ] as const
  const text = agentPlist({
    executable: '/home/test/.prowlet/menubar/PRowlet.app/Contents/MacOS/applet',
    env,
    logPath: '/home/test/.prowlet/prowlet.log',
    home: '/home/test',
  })

  it('starts the applet at login and does not restart it, so Quit stays quit until the next login', () => {
    assert.ok(/<key>RunAtLoad<\/key>\s*<true\/>/.test(text))
    assert.ok(/<key>KeepAlive<\/key>\s*<false\/>/.test(text))
    assert.ok(/<key>LimitLoadToSessionType<\/key>\s*<string>Aqua<\/string>/.test(text))
    assert.ok(text.includes(`<string>${AGENT_LABEL}</string>`))
  })

  it('runs only the applet, with the given environment', () => {
    assert.ok(
      /<key>ProgramArguments<\/key>\s*<array>\s*<string>\/home\/test\/\.prowlet\/menubar\/PRowlet\.app\/Contents\/MacOS\/applet<\/string>\s*<\/array>/.test(
        text,
      ),
    )
    assert.ok(text.includes('<key>PATH</key>\n    <string>/opt/node/bin:/usr/bin:/bin</string>'))
  })

  it("carries PRowlet's marker as its second line, and only that counts", () => {
    assert.equal(text.split('\n')[1], AGENT_MARKER)
    assert.equal(isOurAgent(text), true)
    assert.equal(
      isOurAgent(`<?xml version="1.0"?>\n<!-- somebody else -->\n${AGENT_MARKER}\n`),
      false,
    )
    assert.equal(isOurAgent(''), false)
  })

  it('escapes what it writes into the XML', () => {
    const odd = agentPlist({
      executable: '/a&b/<c>',
      env: [['PATH', 'x"y']],
      logPath: '/l',
      home: '/h',
    })
    assert.ok(odd.includes('/a&amp;b/&lt;c&gt;'))
    assert.ok(odd.includes('x&quot;y'))
  })
})

describe('a real osacompile', { skip: process.platform !== 'darwin' }, () => {
  it('builds the applet in a temporary folder, with its pictures, as an agent app', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'prowlet-applet-test-'))
    try {
      const source = join(folder, 'PRowlet.applescript')
      const bundle = join(folder, 'menubar', 'PRowlet.app')
      mkdirSync(join(folder, 'menubar'))
      writeFileSync(source, appletSource(INPUT))
      const env = { PATH: '/usr/bin:/bin' }
      const compiled = await nodeProcesses.run(
        '/usr/bin/osacompile',
        ['-s', '-o', bundle, source],
        {
          cwd: folder,
          env,
          timeoutMs: 120_000,
        },
      )
      assert.equal(compiled.exit.code, 0, compiled.stderr)
      assert.ok(existsSync(join(bundle, 'Contents', 'MacOS', 'applet')), 'the applet is built')
      assert.ok(existsSync(join(bundle, 'Contents', 'Info.plist')))

      await nodeAppletFiles({ tiles: join(ROOT, 'src', 'menubar-tiles') }).addResources(bundle)
      assert.ok(existsSync(join(bundle, 'Contents', 'Resources', 'tiles', 'needs-2-36.png')))
      for (const edit of plistEdits()) {
        const done = await nodeProcesses.run(
          '/usr/bin/plutil',
          [...edit, join(bundle, 'Contents', 'Info.plist')],
          {
            cwd: folder,
            env,
            timeoutMs: 30_000,
          },
        )
        assert.equal(done.exit.code, 0, done.stderr)
      }
      const agent = await nodeProcesses.run(
        '/usr/bin/plutil',
        ['-extract', 'LSUIElement', 'raw', '-o', '-', join(bundle, 'Contents', 'Info.plist')],
        { cwd: folder, env, timeoutMs: 30_000 },
      )
      assert.equal(agent.stdout.trim(), 'true')
      const signed = await nodeProcesses.run(
        '/usr/bin/codesign',
        ['--force', '--deep', '-s', '-', bundle],
        {
          cwd: folder,
          env,
          timeoutMs: 60_000,
        },
      )
      assert.equal(signed.exit.code, 0, signed.stderr)
      const verified = await nodeProcesses.run(
        '/usr/bin/codesign',
        ['--verify', '--deep', '--strict', bundle],
        {
          cwd: folder,
          env,
          timeoutMs: 60_000,
        },
      )
      assert.equal(verified.exit.code, 0, verified.stderr)
      assert.ok(readFileSync(join(bundle, 'Contents', 'Info.plist')).length > 0)
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  })
})
