// When the menu bar applet asks for the menu again: its own handlers run by `osascript` over real files, and, over a
// real state database, that the question itself never looks like a change.

import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'

import { main } from '../../src/core/cli.js'
import { ICON_PIXELS } from '../../src/core/menubar-applet.js'
import { ICON_STATES } from '../../src/core/menubar-model.js'
import { nodeProcesses } from '../../src/ports/process.js'
import { STATE_DB_NAME, openWatchStore } from '../../src/ports/watch-store.js'
import { fakePorts } from '../fakes.js'
import { appletHandlers, osascript, stateMark } from '../menubarAppletRig.js'

const ROOT = join(import.meta.dirname, '..', '..', '..')
const MAC = { skip: process.platform !== 'darwin' }

describe('whether the applet asks', MAC, () => {
  // theMark, markAsked, sinceAsked, nowSeconds, namedMoment ('' for none), momentAsked
  const cases: [string, string, string, number, number, number, string, number, boolean][] = [
    ['nothing happened', 'a', 'a', 10, 1000, 0, '', 0, false],
    ['30 s without a question', 'a', 'a', 30, 1000, 0, '', 0, true],
    ['just under 30 s', 'a', 'a', 29.9, 1000, 0, '', 0, false],
    ['the clock was set back', 'a', 'a', -5, 1000, 0, '', 0, true],
    ['a change within the gap', 'b', 'a', 2.9, 1000, 0, '', 0, false],
    ['a change after the gap', 'b', 'a', 3, 1000, 0, '', 0, true],
    ['the named moment passed', 'a', 'a', 1, 1000, 1000, '1000', 0, true],
    ['the named moment is ahead', 'a', 'a', 1, 999, 1000, '1000', 0, false],
    ['asked for that moment already', 'a', 'a', 1, 2000, 1000, '1000', 1000, false],
    ['a moment that moved backwards', 'a', 'a', 1, 2000, 900, '900', 1000, false],
    ['a later moment passed', 'a', 'a', 1, 2000, 1500, '1500', 1000, true],
  ]

  it('decides by the files, the gap, the named moment and the 30 seconds', async () => {
    const calls = cases.map(([, mark, asked, since, now, , moment, momentAsked]) => {
      const named = moment === '' ? 'missing value' : moment
      return `\tset end of out to (my dueToAsk("${mark}", "${asked}", ${since}, ${now}, ${named}, ${momentAsked})) as text`
    })
    const printed = await osascript(`${appletHandlers()}
on run
\tset out to {}
${calls.join('\n')}
\tset AppleScript's text item delimiters to ","
\treturn out as text
end run
`)
    assert.deepEqual(
      printed.split(',').map((word, i) => [cases[i]?.[0], word === 'true']),
      cases.map((c) => [c[0], c[8]]),
    )
  })

  it('looks at real files: one question for each change and each named moment, never two at once', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'prowlet-watch-'))
    try {
      const printed = await osascript(
        `${appletHandlers(['startPoll'])}
property asks : 0
property out : {}

on startPoll()
\tmy noteAsked()
\tset asks to asks + 1
end startPoll

on writeText(fileName, theText)
\t(current application's NSString's stringWithString:theText)'s writeToFile:(stateFolder & "/" & fileName) atomically:false encoding:(current application's NSUTF8StringEncoding) |error|:(missing value)
end writeText

on later(elapsed)
\tset askedAt to (my epochSeconds()) - elapsed
end later

on look(label)
\tset earlier to asks
\tmy lookAndAsk()
\tset end of out to label & "=" & (asks - earlier)
end look

on run argv
\tset stateFolder to item 1 of argv
\tset pollTask to missing value
\tset pollAgain to false
\tset refreshAt to missing value
\tset refreshAsked to 0
\tmy noteAsked()
\tmy look("quiet")
\tmy writeText("state.db", "one")
\tmy look("changed, inside the gap")
\tmy later(3)
\tmy look("changed, after the gap")
\tmy later(3)
\tmy look("asked already")
\tmy later(30)
\tmy look("30 seconds")
\tmy writeText("state.db-wal", "")
\tmy later(3)
\tmy look("an empty log")
\tmy writeText("state.db-wal", "frames")
\tmy later(3)
\tmy look("the log was written")
\tset refreshAt to (my epochSeconds()) - 1
\tmy look("the named moment")
\tmy look("the same moment again")
\tset refreshAt to refreshAt - 60
\tmy look("an earlier moment")
\tset refreshAt to (my epochSeconds()) + 600
\tmy look("a moment ahead")
\tset earlier to asks
\tmy wokeUp:(missing value)
\tset end of out to "wake=" & (asks - earlier)
\tset pollTask to true
\tmy writeText("state.db", "written while a question runs")
\tmy later(30)
\tmy look("a question is running")
\tmy wokeUp:(missing value)
\tset end of out to "woke meanwhile=" & pollAgain
\tset pollTask to missing value
\tmy later(3)
\tmy look("the change is still seen")
\tset AppleScript's text item delimiters to linefeed
\treturn out as text
end run
`,
        [folder],
      )
      assert.deepEqual(printed.split('\n'), [
        'quiet=0',
        'changed, inside the gap=0',
        'changed, after the gap=1',
        'asked already=0',
        '30 seconds=1',
        'an empty log=0',
        'the log was written=1',
        'the named moment=1',
        'the same moment again=0',
        'an earlier moment=0',
        'a moment ahead=0',
        'wake=1',
        'a question is running=0',
        'woke meanwhile=true',
        'the change is still seen=1',
      ])
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  })

  it('sees a change that lands while its question runs, and asks for the states it knows', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'prowlet-watch-during-'))
    try {
      // a stand-in for `prowlet` that writes to the database before it answers
      const stand = join(folder, 'stand.mjs')
      writeFileSync(
        stand,
        `import { writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(join(folder, 'asked'))}, process.argv.slice(2).join(' '))
writeFileSync(${JSON.stringify(join(folder, STATE_DB_NAME))}, 'written while the question ran')
process.stdout.write('{"version":2,"refreshAt":null}')
`,
      )
      const source = appletHandlers([], {
        nodePath: process.execPath,
        cliPath: stand,
        stateFolder: folder,
      })
        .replace('on render(theModel)', 'on drawModel(theModel)')
        .replace('end render\n', 'end drawModel\n')
      const printed = await osascript(`${source}
on render(theModel)
end render

on run
\tset pollTask to missing value
\tset pollAgain to false
\tset refreshAt to missing value
\tset refreshAsked to 0
\tset timerArmed to true
\tmy startPoll()
\trepeat 100 times
\t\tif pollTask is missing value then exit repeat
\t\tcurrent application's NSRunLoop's currentRunLoop()'s runUntilDate:(current application's NSDate's dateWithTimeIntervalSinceNow:0.1)
\t\tmy checkPoll()
\tend repeat
\treturn (my dueToAsk(my stateMark(stateFolder), askedMark, changeGapSeconds, 0, missing value, 0)) as text
end run
`)
      assert.equal(printed, 'true')
      assert.equal(readFileSync(join(folder, 'asked'), 'utf8'), 'menubar model --json --states 2')
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  })

  it('closes every file it opened, whatever became of the command', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'prowlet-watch-files-'))
    try {
      const stand = join(folder, 'stand.mjs')
      writeFileSync(
        stand,
        `const word = process.argv[2]
if (word === 'menubar') process.stdout.write('{"version":2,"refreshAt":null}')
if (word === 'fail') { process.stderr.write('prowlet: no'); process.exitCode = 1 }
if (word === 'slow') setTimeout(() => undefined, 60_000)
`,
      )
      const slow = join(folder, 'slow.mjs')
      writeFileSync(slow, 'setTimeout(() => undefined, 60_000)\n')
      const source = appletHandlers([], {
        nodePath: process.execPath,
        cliPath: stand,
        stateFolder: folder,
      })
        .replace('on render(theModel)', 'on drawModel(theModel)')
        .replace('end render\n', 'end drawModel\n')
        .replace('on showAlert(theMessage)', 'on realAlert(theMessage)')
        .replace('end showAlert\n', 'end realAlert\n')
        .replace('on askSoon()', 'on realAskSoon()')
        .replace('end askSoon\n', 'end realAskSoon\n')
      const printed = await osascript(
        `${source}
on render(theModel)
end render

on showAlert(theMessage)
end showAlert

on askSoon()
end askSoon

on openFiles()
\treturn ((current application's NSFileManager's defaultManager()'s contentsOfDirectoryAtPath:"/dev/fd" |error|:(missing value))'s |count|()) as integer
end openFiles

on breathe(howLong)
\tcurrent application's NSRunLoop's currentRunLoop()'s runUntilDate:(current application's NSDate's dateWithTimeIntervalSinceNow:howLong)
end breathe

on question(cutShort)
\tmy startPoll()
\tif cutShort then set pollDeadline to current application's NSDate's dateWithTimeIntervalSinceNow:-1
\trepeat 200 times
\t\tif pollTask is missing value then exit repeat
\t\tmy breathe(0.02)
\t\tmy checkPoll()
\tend repeat
end question

on click(theWord, cutShort)
\tmy startCommand({theWord})
\tif cutShort then clickDeadlines's replaceObjectAtIndex:0 withObject:(current application's NSDate's dateWithTimeIntervalSinceNow:-1)
\trepeat 200 times
\t\tif ((clickTasks's |count|()) as integer) is 0 then exit repeat
\t\tmy breathe(0.02)
\t\tmy reapClicks()
\tend repeat
end click

on run argv
\tset pollTask to missing value
\tset pollAgain to false
\tset refreshAt to missing value
\tset refreshAsked to 0
\tset timerArmed to true
\tset clickTasks to current application's NSMutableArray's array()
\tset clickPipes to current application's NSMutableArray's array()
\tset clickDeadlines to current application's NSMutableArray's array()
\tset clickErrors to current application's NSMutableDictionary's dictionary()
\tset out to {}
\tmy question(false)
\tmy click("open", false)
\tset atFirst to my openFiles()
\trepeat 6 times
\t\tmy question(false)
\tend repeat
\tmy breathe(0.3)
\tset end of out to "answered " & ((my openFiles()) - atFirst)
\trepeat 6 times
\t\tmy click("open", false)
\t\tmy click("fail", false)
\tend repeat
\tmy breathe(0.3)
\tset end of out to "clicked " & ((my openFiles()) - atFirst)
\trepeat 6 times
\t\tmy click("slow", true)
\tend repeat
\tmy breathe(0.5)
\tset end of out to "click ended " & ((my openFiles()) - atFirst)
\tset prowletCli to item 1 of argv
\trepeat 6 times
\t\tmy question(true)
\tend repeat
\tmy breathe(0.5)
\tset end of out to "ended " & ((my openFiles()) - atFirst)
\tset prowletNode to item 2 of argv
\trepeat 6 times
\t\tmy question(false)
\t\tmy click("open", false)
\tend repeat
\tmy breathe(0.5)
\tset end of out to "not started " & ((my openFiles()) - atFirst)
\tset AppleScript's text item delimiters to linefeed
\treturn out as text
end run
`,
        [slow, join(folder, 'no-such-program')],
      )
      const left = printed.split('\n').map((line) => {
        const at = line.lastIndexOf(' ')
        return [line.slice(0, at), Number(line.slice(at + 1))] as const
      })
      assert.deepEqual(
        left.map(([what]) => what),
        ['answered', 'clicked', 'click ended', 'ended', 'not started'],
      )
      // each step opens at least 6 files; macOS itself may open one or two for its own use
      for (const [what, more] of left) assert.ok(more < 4, `${what}: ${more} files left open`)
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  })

  it('takes no answer that does not say its version', async () => {
    const printed = await osascript(`${appletHandlers()}
on taken(json)
\tset theData to (current application's NSString's stringWithString:json)'s dataUsingEncoding:(current application's NSUTF8StringEncoding)
\treturn (my parseModel(theData)) is not missing value
end taken

on run
\treturn ((my taken("{\\"version\\":2}")) as text) & "," & (my taken("{\\"version\\":1}")) & "," & (my taken("{}")) & "," & (my taken("[]"))
end run
`)
    assert.equal(printed, 'true,false,false,false')
  })

  it('reads the moment the answer names, and none from a null or an older answer', async () => {
    const printed = await osascript(`${appletHandlers()}
on moment(json)
\tset theData to (current application's NSString's stringWithString:json)'s dataUsingEncoding:(current application's NSUTF8StringEncoding)
\tmy readRefresh(current application's NSJSONSerialization's JSONObjectWithData:theData options:0 |error|:(missing value))
\tif refreshAt is missing value then return "none"
\treturn (refreshAt div 1) as text
end moment

on run
\treturn (my moment("{\\"refreshAt\\":1234}")) & "," & (my moment("{\\"refreshAt\\":null}")) & "," & (my moment("{}"))
end run
`)
    assert.equal(printed, '1234,none,none')
  })

  it('builds one 20 point image from the two pictures of every state, not a template', async () => {
    const printed = await osascript(
      `${appletHandlers()}
on run argv
\tset out to {}
\trepeat with iconName in iconNames
\t\tset theImage to my owlImage(item 1 of argv, iconName as text)
\t\tset theLine to (iconName as text) & " " & ((theImage's |size|()'s width) as integer) & " " & ((theImage's isTemplate()) as boolean)
\t\trepeat with i from 0 to ((theImage's representations()'s |count|()) as integer) - 1
\t\t\tset rep to (theImage's representations()'s objectAtIndex:i)
\t\t\tset theLine to theLine & " " & ((rep's pixelsWide()) as integer) & "@" & ((rep's |size|()'s width) as integer)
\t\tend repeat
\t\tset end of out to theLine
\tend repeat
\tif my owlImage(item 1 of argv, "nothing") is missing value then set end of out to "no picture, no image"
\tset AppleScript's text item delimiters to linefeed
\treturn out as text
end run
`,
      [join(ROOT, 'src', 'menubar-tiles')],
    )
    const [one, two] = ICON_PIXELS
    assert.deepEqual(printed.split('\n'), [
      ...ICON_STATES.map((name) => `${name} 20 false ${one}@20 ${two}@20`),
      'no picture, no image',
    ])
  })
})

describe('asking over a real state database', MAC, () => {
  let folder: string
  let db: string
  before(async () => {
    folder = mkdtempSync(join(tmpdir(), 'prowlet-watch-db-'))
    db = join(folder, STATE_DB_NAME)
    ;(await openWatchStore(db)).close()
  })
  after(() => rmSync(folder, { recursive: true, force: true }))

  /** The applet's question, run as the command runs it: the database is opened, read and closed. */
  async function ask(): Promise<void> {
    const base = fakePorts()
    const out: string[] = []
    const code = await main(
      ['menubar', 'model', '--json', '--states', '2'],
      { out: (text) => out.push(text), err: (text) => out.push(text) },
      {
        ...base,
        app: {
          ...base.app,
          readConfig: () =>
            Promise.resolve({ kind: 'text', text: '[github]\naccount = "octo-owner"\n' }),
          openStore: () => openWatchStore(db),
          lock: { ...base.app.lock, inspect: () => Promise.resolve({ held: false as const }) },
        },
      },
      { version: '0' },
    )
    assert.equal(code, 0, out.join(''))
  }
  const write = (store: Awaited<ReturnType<typeof openWatchStore>>, number: number): void => {
    store.addEvent(
      { kind: 'head_move', repo: 'acme/api', number, headSha: null, detail: 'x' },
      Date.now(),
    )
  }

  it('leaves what the applet compares as it was, with no other connection open', async () => {
    assert.equal(existsSync(`${db}-wal`), false, 'the service is not running')
    const before = await stateMark(folder)
    await ask()
    assert.equal(await stateMark(folder), before)
  })

  it('leaves it as it was beside an open connection, and sees that connection write', async () => {
    const service = await openWatchStore(db)
    try {
      for (const number of [null, 1]) {
        if (number !== null) write(service, number)
        const before = await stateMark(folder)
        await ask()
        assert.equal(await stateMark(folder), before)
      }
      const before = await stateMark(folder)
      write(service, 2)
      assert.notEqual(await stateMark(folder), before)
    } finally {
      service.close()
    }
  })

  it('changes it once, never again, when it folds in the log a killed service left', async () => {
    const store = pathToFileURL(join(ROOT, '.test-dist', 'src', 'ports', 'watch-store.js')).href
    // a writer that ends without closing the database
    const writer = `const { openWatchStore } = await import(${JSON.stringify(store)})
const s = await openWatchStore(${JSON.stringify(db)})
s.addEvent({ kind: 'head_move', repo: 'acme/api', number: 3, headSha: null, detail: 'z' }, 1)
process.kill(process.pid, 'SIGKILL')`
    await nodeProcesses.run(process.execPath, ['--input-type=module', '-e', writer], {
      cwd: folder,
      env: { PATH: '/usr/bin:/bin' },
      timeoutMs: 60_000,
    })
    assert.ok(existsSync(`${db}-wal`), 'the log is left behind')
    const before = await stateMark(folder)
    await ask()
    const folded = await stateMark(folder)
    assert.notEqual(folded, before)
    await ask()
    assert.equal(await stateMark(folder), folded)
  })
})
