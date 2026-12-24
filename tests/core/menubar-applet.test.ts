// The applet's source, its Info.plist edits and the launchd agent, as text; and, on a Mac, a real `osacompile` of the
// source in a temporary folder (nothing is installed, loaded or started).

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import {
  AGENT_LABEL,
  AGENT_MARKER,
  ALERT_DEADLINE_SECONDS,
  ALERT_MAX,
  ALERT_SECONDS,
  ALERT_NOT_STARTED,
  ALERT_UNKNOWN,
  BUNDLE_ID,
  CHANGE_GAP_SECONDS,
  CLICK_SECONDS,
  COMMAND_SECONDS,
  PICTURES_MARK,
  POLL_SECONDS,
  WATCHED_FILES,
  WATCH_SECONDS,
  agentPlist,
  appleScriptString,
  appletSource,
  hasControl,
  isOurAgent,
  plistEdits,
} from '../../src/core/menubar-applet.js'
import {
  ICON_STATES,
  MENU_MODEL_VERSION,
  buildMenuModel,
  unreachableModel,
} from '../../src/core/menubar-model.js'
import { nodeAppletFiles } from '../../src/ports/menubar.js'
import { nodeProcesses } from '../../src/ports/process.js'
import { STATE_DB_NAME } from '../../src/ports/watch-store.js'
import { inbox, waiting } from '../menubarFixtures.js'

const ROOT = join(import.meta.dirname, '..', '..', '..')
const INPUT = {
  nodePath: '/opt/node/bin/node',
  cliPath: '/opt/prowlet/bin/prowlet.mjs',
  stateFolder: '/home/test/.prowlet',
}

describe('the applet source', () => {
  const source = appletSource(INPUT)

  it('looks at the database files often, asks at most every few seconds and at least every 30', () => {
    assert.deepEqual([WATCH_SECONDS, CHANGE_GAP_SECONDS, POLL_SECONDS], [2, 3, 30])
    assert.ok(source.includes('property watchSeconds : 2'))
    assert.ok(source.includes('property changeGapSeconds : 3'))
    assert.ok(source.includes('property pollSeconds : 30'))
    assert.ok(source.includes('on idle\n\tmy lookAndAsk()\n\treturn watchSeconds\nend idle'))
    assert.ok(source.includes(`property commandSeconds : ${COMMAND_SECONDS}`))
    assert.ok(source.includes(`property modelVersion : ${MENU_MODEL_VERSION}`))
  })

  it('gives each command ten seconds, not twenty', () => {
    assert.equal(COMMAND_SECONDS, 10)
  })

  it('rebuilds the menu only when it is about to open, from the model the last poll stored', () => {
    assert.ok(source.includes("theMenu's setDelegate:me"))
    assert.ok(source.includes("statusItem's setMenu:theMenu"))
    assert.ok(source.includes('on menuNeedsUpdate:aMenu'))
    assert.ok(source.includes("aMenu's removeAllItems()"))
    assert.equal(source.match(/setMenu:/g)?.length, 1, 'the menu is set once, at start')
    const poll = source.slice(source.indexOf('on startPoll()'), source.indexOf('on startCommand'))
    assert.ok(
      !poll.includes('setMenu') && !poll.includes('fillMenu') && !poll.includes('addItem'),
      'the poll does not touch the menu',
    )
    const render = source.slice(
      source.indexOf('on render(theModel)'),
      source.indexOf('on announceChange'),
    )
    assert.ok(!render.includes('setMenu') && !render.includes('fillMenu'))
    assert.ok(render.includes('set currentModel to theModel'))
    const opening = source.slice(
      source.indexOf('on menuNeedsUpdate:aMenu'),
      source.indexOf('on fillMenu'),
    )
    assert.ok(opening.includes('set theModel to currentModel'))
    assert.equal(source.match(/NSMenu's alloc\(\)/g)?.length, 1, 'one menu, made once')
  })

  it('announces a move into needs-you or a problem to VoiceOver, once, and not on the first poll', () => {
    assert.ok(source.includes('NSAccessibilityPostNotificationWithUserInfo('))
    assert.ok(source.includes('NSAccessibilityAnnouncementRequestedNotification'))
    assert.ok(source.includes('NSAccessibilityAnnouncementKey'))
    assert.ok(source.includes('property announcePriority : 50'))
    const change = source.slice(
      source.indexOf('on announceChange'),
      source.indexOf('on announce(spoken)'),
    )
    assert.ok(change.includes('if lastAttention is not missing value then'))
    assert.ok(change.includes('attention is not lastAttention and attention is not "none"'))
    assert.ok(change.includes('my announce(spoken)'))
    assert.ok(change.includes('set lastAttention to attention'))
    assert.ok(source.includes('my announceChange(theModel, spoken)'))
    const announce = source.slice(
      source.indexOf('on announce(spoken)'),
      source.indexOf('on menuNeedsUpdate'),
    )
    assert.ok(/try[\s\S]*end try/.test(announce), 'a refusal by VoiceOver is not an error')
  })

  it('drains the pipe to its end while the command runs, and never waits on the interface thread', () => {
    const poll = source.slice(
      source.indexOf('on startPoll()'),
      source.indexOf('on outputRead:aNote'),
    )
    assert.ok(poll.includes('readToEndOfFileInBackgroundAndNotify()'))
    assert.ok(poll.includes('NSFileHandleReadToEndOfFileCompletionNotification'))
    assert.ok(source.includes('on outputRead:aNote'))
    assert.ok(!source.includes('readDataToEndOfFile'), 'no blocking read of the pipe')
    assert.ok(!/\bdelay\b/.test(source.replace(/--.*$/gm, '')), 'no sleeping')
    assert.ok(
      !source.includes('NSRunLoop'),
      'no nested run loop: a nested handler gets a fresh set of variables',
    )
    assert.ok(!source.includes('waitUntilExit'))
  })

  it('looks at a running command from a short timer, and ends one that is past its limit', () => {
    assert.ok(source.includes('scheduledTimerWithTimeInterval:0.25'))
    assert.ok(source.includes('selector:"timerFired:"'))
    const check = source.slice(
      source.indexOf('on checkPoll()'),
      source.indexOf('on showFallback()'),
    )
    assert.ok(check.includes("pollDeadline's timeIntervalSinceNow()"))
    assert.ok(check.includes("pollTask's terminate()"))
    assert.ok(source.includes('dateWithTimeIntervalSinceNow:commandSeconds'))
    const reap = source.slice(source.indexOf('on reapClicks()'), source.indexOf('on parseModel'))
    assert.ok(reap.includes("deadline's timeIntervalSinceNow()"))
    assert.ok(reap.includes("theTask's terminate()"))
    assert.ok(source.includes('if timerArmed then return'), 'one timer at a time')
    const soon = source.slice(source.indexOf('on askSoon()'), source.indexOf('end askSoon'))
    assert.ok(soon.includes('if pollTask is missing value then'), 'one poll at a time')
    assert.ok(soon.includes('set pollAgain to true'))
  })

  it('watches the database files of the state folder, and asks again when the Mac wakes', () => {
    assert.deepEqual([...WATCHED_FILES], [STATE_DB_NAME, `${STATE_DB_NAME}-wal`])
    assert.ok(source.includes('property stateFolder : "/home/test/.prowlet"'))
    assert.ok(source.includes('property watchedFiles : {"state.db", "state.db-wal"}'))
    assert.ok(source.includes('selector:"wokeUp:"'))
    assert.ok(source.includes('NSWorkspaceDidWakeNotification'))
    assert.ok(source.includes('my readRefresh(theModel)'))
  })

  it('shows the fixed fallback when the command fails, is too slow or says something that is not the model', () => {
    const check = source.slice(
      source.indexOf('on checkPoll()'),
      source.indexOf('on showFallback()'),
    )
    assert.ok(check.includes('terminationStatus()'))
    assert.ok(check.includes('my showFallback()'))
    assert.ok(source.includes('property fallbackModel : "'))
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
    assert.ok(source.includes('{"menubar", "model", "--json", "--states", (modelVersion as text)}'))
    assert.ok(source.includes('property modelVersion : 2'))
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

  it('draws the two pictures of a state at 20 points, and gives VoiceOver the label, help and description', () => {
    assert.ok(source.includes('property iconPoints : 20'))
    assert.ok(source.includes('property iconPixels : {20, 40}'))
    assert.ok(source.includes("theOwl's setTemplate:false"))
    assert.ok(source.includes("theOwl's setAccessibilityDescription:spoken"))
    assert.ok(source.includes("button's setAccessibilityLabel:spoken"))
    assert.ok(source.includes('setAccessibilityHelp:"Opens the PRowlet menu"'))
    assert.ok(source.includes("theItem's setAccessibilityLabel:"))
  })

  it('handles every click by what the model said: open, pause, resume, a pull request link and quit', () => {
    const click = source.slice(
      source.indexOf('on menuClicked:sender'),
      source.indexOf('end menuClicked:'),
    )
    assert.ok(click.includes('else if actionType is "link" then'))
    assert.ok(
      click.includes(
        'my startCommand({"menubar", "link", (theAction\'s objectForKey:"url") as text})',
      ),
    )
    assert.ok(click.includes('else if actionType is "quit" then'))
    assert.ok(click.includes("NSApplication's sharedApplication()'s terminate:me"))
    assert.ok(click.includes('if actionType is "open" then'))
    assert.ok(click.includes('else if actionType is "pause" then'))
    assert.ok(click.includes('else if actionType is "resume" then'))
  })

  it('draws only one of the ten icon names, and the names are the states', () => {
    const line = source.split('\n').find((l) => l.startsWith('property iconNames : '))
    assert.ok(line !== undefined)
    const names = [...line.matchAll(/"([a-z0-9-]+)"/g)].map((m) => m[1])
    assert.deepEqual(names, [...ICON_STATES])
    assert.equal(names.length, 10)
    assert.ok(
      source.includes('if iconNames does not contain iconName then set iconName to "problem"'),
    )
    const tilePath = source.indexOf('set theOwl to my owlImage(')
    const check = source.indexOf('if iconNames does not contain iconName')
    assert.ok(check > 0 && check < tilePath, 'the name is checked before it joins a path')
  })

  it('refuses a path with a control or separator character, and writes nothing', () => {
    for (const bad of [
      '/opt/no\nde',
      '/opt/no\rde',
      '/opt/no\u0000de',
      '/opt/no\u2028de',
      '/opt/no\u2029de',
      '/opt/no\u200ede',
      '/opt/no\u202ede',
      '/opt/no\u007fde',
      '/opt/no\ue000de',
    ]) {
      assert.equal(hasControl(bad), true, JSON.stringify(bad))
      assert.throws(
        () =>
          appletSource({ nodePath: bad, cliPath: INPUT.cliPath, stateFolder: INPUT.stateFolder }),
        /control or separator/,
      )
      assert.throws(() => appletSource({ ...INPUT, cliPath: bad }), /control or separator/)
      assert.throws(() => appletSource({ ...INPUT, stateFolder: bad }), /control or separator/)
    }
  })

  it('accepts an ordinary path, a space and a non-ASCII letter included', () => {
    for (const fine of [
      '/opt/node/bin/node',
      '/Users/me/My Files/node',
      '/Users/jos\u00e9/bin/node',
    ]) {
      assert.equal(hasControl(fine), false, fine)
      assert.doesNotThrow(() =>
        appletSource({ nodePath: fine, cliPath: INPUT.cliPath, stateFolder: INPUT.stateFolder }),
      )
    }
  })

  it('puts a path that tries to leave its string literal inside the literal, escaped', () => {
    const hostile = '/x" & (do shell script "id") & "'
    const bad = appletSource({ ...INPUT, nodePath: hostile, cliPath: '/c\\"d' })
    assert.ok(bad.includes(`property prowletNode : ${appleScriptString(hostile)}`))
    assert.ok(bad.includes('property prowletNode : "/x\\" & (do shell script \\"id\\") & \\""'))
    assert.ok(bad.includes('property prowletCli : "/c\\\\\\"d"'))
    assert.ok(!bad.split('\n').some((l) => l.startsWith('do shell script')))
    assert.equal(appleScriptString('a"b\\c'), '"a\\"b\\\\c"')
  })
})

describe('the pictures', () => {
  it('are the ones the source names, so an installed app with older ones is noticed', () => {
    const folder = join(ROOT, 'src', 'menubar-tiles')
    const hash = createHash('sha256')
    for (const name of readdirSync(folder).sort()) {
      if (name.endsWith('.png')) hash.update(`${name}\0`).update(readFileSync(join(folder, name)))
    }
    assert.equal(PICTURES_MARK, hash.digest('hex'), 'the pictures changed: update PICTURES_MARK')
    assert.ok(appletSource(INPUT).split('\n').includes(`-- Pictures ${PICTURES_MARK}`))
  })
})

describe('the Info.plist edits', () => {
  const flat = plistEdits().map((edit) => edit.join(' '))

  it('make it an agent app, so macOS gives it no Dock tile and no menu bar of its own', () => {
    assert.ok(flat.includes('-replace LSUIElement -bool true'))
  })

  it('ask macOS not to slow its timers when nobody looks at it', () => {
    assert.ok(flat.includes('-replace NSAppSleepDisabled -bool true'))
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
      assert.ok(
        existsSync(join(bundle, 'Contents', 'Resources', 'tiles', 'needs-reviewing-40.png')),
      )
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

describe(
  "the applet's own handlers, run by osascript",
  { skip: process.platform !== 'darwin' },
  () => {
    // The applet's source with its `run` renamed, so that nothing is put in the menu bar and no command is started:
    // the test's `run` reads a model, fills a menu that is never shown and prints each row.
    const harness = `${appletSource(INPUT)
      .replace('on run\n', 'on startApplet()\n')
      .replace('end run\n', 'end startApplet\n')}
on run argv
\tset theData to current application's NSData's dataWithContentsOfFile:(item 1 of argv)
\tset theModel to my parseModel(theData)
\tif theModel is missing value then return "refused"
\tset aMenu to current application's NSMenu's alloc()'s initWithTitle:"test"
\taMenu's setAutoenablesItems:false
\tmy fillMenu(aMenu, theModel's objectForKey:"rows")
\tset out to ""
\trepeat with i from 0 to ((aMenu's numberOfItems()) - 1)
\t\tset theItem to (aMenu's itemAtIndex:i)
\t\tif (theItem's isSeparatorItem()) as boolean then
\t\t\tset out to out & "---" & linefeed
\t\telse
\t\t\tset out to out & ((theItem's title()) as text) & tab & ((theItem's isEnabled()) as boolean) & tab & ((theItem's keyEquivalent()) as text) & tab & ((theItem's accessibilityLabel()) as text) & linefeed
\t\tend if
\tend repeat
\treturn out
end run
`

    const draw = async (model: string): Promise<string> => {
      const folder = mkdtempSync(join(tmpdir(), 'prowlet-applet-run-'))
      try {
        writeFileSync(join(folder, 'harness.applescript'), harness)
        writeFileSync(join(folder, 'model.json'), model)
        const ran = await nodeProcesses.run(
          '/usr/bin/osascript',
          [join(folder, 'harness.applescript'), join(folder, 'model.json')],
          { cwd: folder, env: { PATH: '/usr/bin:/bin' }, timeoutMs: 60_000 },
        )
        assert.equal(ran.exit.code, 0, ran.stderr)
        return ran.stdout.trimEnd()
      } finally {
        rmSync(folder, { recursive: true, force: true })
      }
    }

    it('draws every row of a paused menu: titles whole, only rows with an action enabled, the spoken text', async () => {
      const model = buildMenuModel({
        inbox: inbox({
          needsYou: waiting(2),
          health: {
            paused: { by: 'you', since: '2026-12-03T10:00:00.000Z' },
            queue: { reviewing: 0, queued: 26, backlog: 0, failed: 0 },
          },
        }),
        windowEnabled: true,
        dailyCap: 10,
      })
      const lines = (await draw(JSON.stringify(model))).split('\n').map((l) => l.split('\t'))
      assert.deepEqual(
        lines.map((l) => l[0]),
        model.rows.map((r) => (r.kind === 'separator' ? '---' : r.title)),
      )
      for (const [i, row] of model.rows.entries()) {
        if (row.kind === 'separator') continue
        const [, enabled, key, spoken] = lines[i] as string[]
        assert.equal(enabled, String(row.kind === 'item' && row.action !== undefined), row.title)
        assert.equal(key, row.kind === 'item' ? (row.key ?? '') : '', row.title)
        assert.equal(spoken, row.spoken)
      }
      assert.equal(lines[0]?.[0], 'Paused 6 d ago · 26 waiting')
      assert.equal(lines[1]?.[0], 'Resume reviewing')
    })

    it('draws the fallback menu, and refuses what is not the model', async () => {
      const drawn = await draw(JSON.stringify(unreachableModel()))
      assert.ok(drawn.startsWith("Can't reach PRowlet\tfalse"), drawn)
      assert.ok(drawn.includes('Run prowlet doctor in Terminal\tfalse'), drawn)
      for (const bad of ['', 'not json', '[1]', '{"version":99,"rows":[]}']) {
        assert.equal(await draw(bad), 'refused', bad)
      }
    })
  },
)

describe('a click whose command fails', { skip: process.platform !== 'darwin' }, () => {
  // The applet's own handlers with a stand-in for `prowlet` and for the program that shows the alert, which writes
  // down the message it was given. The harness turns the run loop itself, as the running applet would.
  const stand = `const word = process.argv[2]
if (word === 'ok') process.stderr.write('prowlet: a note, not a failure\\n')
if (word === 'fail') {
  process.stderr.write(
    'prowlet: /Users/me/My Files/.prowlet/config.toml: the window is off; see acme/api\\n  at open (file:///x/y.js:1)\\n',
  )
  process.exitCode = 1
}
if (word === 'long') { process.stderr.write('prowlet: ' + 'x'.repeat(900) + '\\n'); process.exitCode = 1 }
if (word === 'crash') throw new Error('boom')
if (word === 'hang') setTimeout(() => {}, 60_000)
if (word === 'killed') process.kill(process.pid, 'SIGKILL')
if (word === 'paths') {
  const home = process.env.HOME
  process.stderr.write(
    'prowlet: at:' + home + "/a (b), c's;d/x=/Users/o'neil/y (x); /Users/other is not yours, see acme/api; run \\x60chmod 700 " + home + '/.prowlet\\x60\\n',
  )
  process.exitCode = 1
}
if (word === 'menubar') process.stdout.write('{"version":2}')
if (word === 'slow') {
  setTimeout(() => {
    process.stderr.write('prowlet: it failed after the poll ended\\n')
    process.exitCode = 1
  }, 1500)
}
`

  /** Runs one click per word, `before` a line run first, and returns the alert's messages and what was left running. */
  const click = async (
    words: string[],
    { seconds = CLICK_SECONDS, node = process.execPath, quit = false, poll = false } = {},
  ): Promise<{ shown: string[]; left: string }> => {
    const folder = mkdtempSync(join(tmpdir(), 'prowlet-applet-click-'))
    try {
      const cli = join(folder, 'stand.mjs')
      const alert = join(folder, 'alert.sh')
      const shown = join(folder, 'shown')
      writeFileSync(cli, stand)
      // the message is the last argument
      writeFileSync(
        alert,
        `#!/bin/sh\nfor last; do :; done\nprintf '%s\\n' "$last" >> '${shown}'\n`,
        {
          mode: 0o755,
        },
      )
      const harness = `${appletSource({ ...INPUT, nodePath: node, cliPath: cli })
        .replace('on run\n', 'on startApplet()\n')
        .replace('end run\n', 'end startApplet\n')
        // the harness has no status item to draw on
        .replace('on render(theModel)', 'on drawModel(theModel)')
        .replace('end render\n', 'end drawModel\n')}
on render(theModel)
end render

on run
\tset alertProgram to ${appleScriptString(alert)}
\tset clickSeconds to ${seconds}
\tset pollTask to missing value
\tset pollAgain to false
\tset refreshAt to missing value
\tset timerArmed to true
\tset alertTask to missing value
\tset clickTasks to current application's NSMutableArray's array()
\tset clickPipes to current application's NSMutableArray's array()
\tset clickDeadlines to current application's NSMutableArray's array()
\tset clickErrors to current application's NSMutableDictionary's dictionary()
${poll ? '\tmy startPoll()\n' : ''}${words.map((w) => `\tmy startCommand({${appleScriptString(w)}})`).join('\n')}
\tif ${quit} then
\t\tset theTask to clickTasks's objectAtIndex:0
\t\tmy endCommands()
\t\ttheTask's waitUntilExit()
\t\treturn (theTask's isRunning()) as text
\tend if
\trepeat 100 times
\t\tif ((clickTasks's |count|()) as integer) is 0 then exit repeat
\t\tcurrent application's NSRunLoop's currentRunLoop()'s runUntilDate:(current application's NSDate's dateWithTimeIntervalSinceNow:0.1)
\t\t-- unless a poll is what is tested, the one that follows a click is not started here
\t\tif not ${poll} then set pollTask to true
\t\tmy reapClicks()
\t\tif ${poll} and pollTask is not missing value then my checkPoll()
\tend repeat
\tif alertTask is not missing value then alertTask's waitUntilExit()
\treturn ((clickTasks's |count|()) as integer) as text
end run
`
      writeFileSync(join(folder, 'harness.applescript'), harness)
      const ran = await nodeProcesses.run(
        '/usr/bin/osascript',
        [join(folder, 'harness.applescript')],
        {
          cwd: folder,
          env: { PATH: '/usr/bin:/bin', HOME: "/Volumes/homes/jo (work), o'neil" },
          timeoutMs: 60_000,
        },
      )
      assert.equal(ran.exit.code, 0, ran.stderr)
      return {
        shown: existsSync(shown) ? readFileSync(shown, 'utf8').trimEnd().split('\n') : [],
        left: ran.stdout.trim(),
      }
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  }

  it('shows the sentence of the command, without folders or the stack trace', async () => {
    const { shown, left } = await click(['fail'])
    assert.deepEqual(shown, ['~/My Files/.prowlet/config.toml: the window is off; see acme/api'])
    assert.equal(left, '0')
  })

  it("keeps a click's sentence when a poll ends while the command still runs", async () => {
    const { shown } = await click(['slow'], { poll: true })
    assert.deepEqual(shown, ['it failed after the poll ended'])
  })

  it('writes a home folder as ~, whatever its name, so a command in the sentence still works', async () => {
    const [shown] = (await click(['paths'])).shown
    assert.equal(
      shown,
      "at:~/a (b), c's;d/x=~/y (x); ~ is not yours, see acme/api; run `chmod 700 ~/.prowlet`",
    )
  })

  it('says the crash sentence for a command a signal ended', async () => {
    assert.deepEqual((await click(['killed'])).shown, [ALERT_UNKNOWN])
  })

  it('passes a message that starts with a dash as a message, not as script', async () => {
    const line = appletSource(INPUT)
      .split('\n')
      .find((l) => l.startsWith('property alertArguments : '))
    assert.ok(line !== undefined)
    const list = line.slice(line.indexOf('{') + 1, -1)
    const args = (JSON.parse(`[${list}]`) as string[]).map((a) =>
      // the same arguments, with a script that gives the message back instead of showing it
      a.startsWith('display alert') ? 'return item 1 of argv' : a === 'activate' ? '' : a,
    )
    assert.equal(args.at(-1), '--')
    const message = '-e do shell script "id"'
    const ran = await nodeProcesses.run('/usr/bin/osascript', [...args, message], {
      cwd: tmpdir(),
      env: { PATH: '/usr/bin:/bin' },
      timeoutMs: 30_000,
    })
    assert.equal(ran.exit.code, 0, ran.stderr)
    assert.equal(ran.stdout.trimEnd(), message)
  })

  it('ends an alert that outlived its time, so it cannot hold back the later ones', async () => {
    assert.ok(ALERT_DEADLINE_SECONDS > ALERT_SECONDS)
    const source = appletSource(INPUT)
    const show = source.slice(source.indexOf('on showAlert'), source.indexOf('end showAlert'))
    assert.ok(show.includes("alertDeadline's timeIntervalSinceNow()"))
    assert.ok(show.includes("alertTask's terminate()"))
  })

  it('says nothing for a command that worked', async () => {
    assert.deepEqual(await click(['ok']), { shown: [], left: '0' })
  })

  it('cuts a long sentence, and says a fixed one for a crash and for a program that cannot start', async () => {
    const [long] = (await click(['long'])).shown
    assert.equal(long?.length, ALERT_MAX)
    assert.deepEqual((await click(['crash'])).shown, [ALERT_UNKNOWN])
    assert.deepEqual((await click(['ok'], { node: '/nowhere/node' })).shown, [ALERT_NOT_STARTED])
  })

  it('does not call a command ended for being too slow a failure', async () => {
    assert.deepEqual(await click(['hang'], { seconds: 1 }), { shown: [], left: '0' })
  })

  it('leaves nothing running when the applet quits', async () => {
    assert.deepEqual(await click(['hang'], { quit: true }), { shown: [], left: 'false' })
  })

  it('gives a click longer than a poll, and shows the alert from a program of its own', () => {
    assert.ok(CLICK_SECONDS > COMMAND_SECONDS)
    const source = appletSource(INPUT)
    assert.ok(source.includes('property alertProgram : "/usr/bin/osascript"'))
    assert.ok(source.includes('giving up after 60'))
    assert.ok(!source.includes('runModal'), 'a modal alert would hold the poll')
  })
})
