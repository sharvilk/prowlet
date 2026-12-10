// What PRowlet writes to build the menu bar: the AppleScriptObjC source of the applet, the edits to its Info.plist
// and the launchd user agent that starts it at login. All pure text; install.ts runs the tools that turn it into
// an app (`osacompile`, `plutil`, `codesign`, `launchctl`).
//
//   appletSource ──► osacompile -s ──► PRowlet.app ──► plutil (agent app, name) ──► codesign -s - ──► launchctl
//
// The source holds no data from outside: two absolute paths PRowlet checked (node and the `prowlet` command; a path with
// a control or separator character is refused here), a fixed fallback menu, the 15 icon names and the poll interval.
// Every program the applet starts is a file and an argument vector (NSTask), never a shell string, so nothing it reads
// can be taken for shell syntax.

import { ICON_STATES, MENU_MODEL_VERSION, unreachableModel } from './menubar-model.js'
import { xml } from './service.js'

export const AGENT_LABEL = 'dev.prowlet.menubar'
export const BUNDLE_NAME = 'PRowlet.app'
export const BUNDLE_ID = 'dev.prowlet.menubar'
/** The folder, in the state folder, that holds the applet and its source. */
export const MENUBAR_FOLDER = 'menubar'
/** The file inside the applet that says PRowlet built it; `remove` deletes only a bundle that has it. */
export const BUNDLE_MARKER = 'written-by-prowlet'
/** The folder, inside the menubar folder, where install builds the new bundle before it is swapped in. */
export const BUILD_FOLDER = 'build'
/** The folder beside the app where the previous one waits while a new one is moved in. */
export const PREVIOUS_FOLDER = 'previous'
/** The file in the menubar folder that is there while an install or a remove runs. */
export const LOCK_FILE = 'install.lock'
/** The file in the menubar folder that says the owner removed the menu bar; `init` leaves it out until `menubar install`. */
export const REMOVED_FILE = 'removed-by-owner'

/** Thrown by a swap that could not put the new app in place nor the old one back: the old app is kept at `path`. */
export class OldAppKept extends Error {
  readonly path: string
  constructor(path: string) {
    super(`the previous menu bar app is kept at ${path}`)
    this.name = 'OldAppKept'
    this.path = path
  }
}
/** The folder, in the applet's resources, that holds the tile pictures. */
export const TILES_FOLDER = 'tiles'
/** The priority of the VoiceOver announcement: medium. */
export const ANNOUNCE_PRIORITY = 50
/** How often the applet asks for the menu, in seconds. */
export const POLL_SECONDS = 30
/** The longest the applet waits for one `prowlet` command before it ends it, in seconds. */
export const COMMAND_SECONDS = 10

export const WRITTEN_BY_MENUBAR = 'Written by prowlet menubar install'
export const AGENT_MARKER = `<!-- ${WRITTEN_BY_MENUBAR}; prowlet menubar remove deletes it. -->`
const SOURCE_MARKER = `-- ${WRITTEN_BY_MENUBAR}; prowlet menubar remove deletes it.`

/** Whether PRowlet wrote this source file: its marker is the whole of the first line. */
export const isOurSource = (text: string): boolean => text.split('\n')[0] === SOURCE_MARKER

/** Whether PRowlet wrote this agent file: its marker is the whole of the second line. */
export const isOurAgent = (text: string): boolean => text.split('\n')[1] === AGENT_MARKER

export type AppletInput = {
  /** The absolute path of the Node that runs `prowlet`. */
  nodePath: string
  /** The absolute path of the `prowlet` command file. */
  cliPath: string
}

/** A value as an AppleScript string literal: backslash and double quote escaped, nothing else is special inside one. */
export function appleScriptString(text: string): string {
  return `"${text.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
}

/**
 * True when the text holds a control, format, unassigned or private-use character or a line or paragraph separator:
 * none belongs in a path or in a literal of the source.
 */
export const hasControl = (text: string): boolean => /[\p{C}\p{Zl}\p{Zp}]/u.test(text)

export function appletSource(input: AppletInput): string {
  if (hasControl(input.nodePath) || hasControl(input.cliPath)) {
    throw new Error('a path holds a control or separator character')
  }
  const fallback = JSON.stringify(unreachableModel())
  const icons = ICON_STATES.map((name) => appleScriptString(name)).join(', ')
  return `${SOURCE_MARKER}
use AppleScript version "2.4"
use framework "Foundation"
use framework "AppKit"
use scripting additions

property prowletNode : ${appleScriptString(input.nodePath)}
property prowletCli : ${appleScriptString(input.cliPath)}
property fallbackModel : ${appleScriptString(fallback)}
property iconNames : {${icons}}
property modelVersion : ${MENU_MODEL_VERSION}
property pollSeconds : ${POLL_SECONDS}
property commandSeconds : ${COMMAND_SECONDS}
property announcePriority : ${ANNOUNCE_PRIORITY}

global statusItem, theMenu, currentModel, lastAttention
global pollTask, pollDone, pollData, pollDeadline, pollAgain, clickTasks, clickDeadlines, timerArmed

on run
	set theApp to current application's NSApplication's sharedApplication()
	theApp's setActivationPolicy:(current application's NSApplicationActivationPolicyAccessory)
	set currentModel to missing value
	set lastAttention to missing value
	set pollTask to missing value
	set pollDone to false
	set pollData to missing value
	set pollAgain to false
	set timerArmed to false
	set clickTasks to current application's NSMutableArray's array()
	set clickDeadlines to current application's NSMutableArray's array()
	set statusItem to current application's NSStatusBar's systemStatusBar()'s statusItemWithLength:(current application's NSVariableStatusItemLength)
	statusItem's setAutosaveName:"prowlet-owl"
	set theMenu to current application's NSMenu's alloc()'s initWithTitle:"PRowlet"
	theMenu's setAutoenablesItems:false
	theMenu's setDelegate:me
	statusItem's setMenu:theMenu
	my startPoll()
end run

on idle
	if pollTask is missing value then my startPoll()
	return pollSeconds
end idle

on reopen
	my startCommand({"open"})
end reopen

-- Nothing here waits for a command. A poll or a click starts its program and returns; a short timer (only while
-- something is running) looks at what has finished, and ends a program that has not finished in commandSeconds. So a
-- hung prowlet cannot hold the interface, and an open menu is never touched by a poll: the poll updates the icon, the
-- count and the spoken name and stores the model, and the menu is filled from the stored model each time it is
-- about to open (menuNeedsUpdate:), because rebuilding an open menu drops VoiceOver's place in it.
on newTask(arguments)
	set theTask to current application's NSTask's alloc()'s init()
	theTask's setLaunchPath:prowletNode
	theTask's setArguments:({prowletCli} & arguments)
	set nothing to current application's NSFileHandle's fileHandleWithNullDevice()
	theTask's setStandardError:nothing
	theTask's setStandardInput:nothing
	return theTask
end newTask

on armTimer()
	if timerArmed then return
	set timerArmed to true
	current application's NSTimer's scheduledTimerWithTimeInterval:0.25 target:me selector:"timerFired:" userInfo:(missing value) repeats:false
end armTimer

on timerFired:aTimer
	set timerArmed to false
	my reapClicks()
	if pollTask is not missing value then my checkPoll()
	if pollTask is not missing value or ((clickTasks's |count|()) as integer) is greater than 0 then my armTimer()
end timerFired:

-- The model's JSON. The pipe is read to its end in the background while the command runs (told back through a
-- notification), so output of any size cannot fill the pipe and block the command.
on startPoll()
	set pollAgain to false
	set theTask to my newTask({"menubar", "model", "--json"})
	set outPipe to current application's NSPipe's pipe()
	set outHandle to outPipe's fileHandleForReading()
	theTask's setStandardOutput:outPipe
	set pollData to missing value
	set pollDone to false
	current application's NSNotificationCenter's defaultCenter()'s addObserver:me selector:"outputRead:" |name|:(current application's NSFileHandleReadToEndOfFileCompletionNotification) object:outHandle
	outHandle's readToEndOfFileInBackgroundAndNotify()
	if ((theTask's launchAndReturnError:(missing value)) as boolean) then
		set pollTask to theTask
		set pollDeadline to current application's NSDate's dateWithTimeIntervalSinceNow:commandSeconds
		my armTimer()
	else
		current application's NSNotificationCenter's defaultCenter()'s removeObserver:me
		my showFallback()
	end if
end startPoll

on outputRead:aNote
	set pollData to aNote's userInfo()'s objectForKey:(current application's NSFileHandleNotificationDataItem)
	set pollDone to true
end outputRead:

on checkPoll()
	set finished to pollDone and (not ((pollTask's isRunning()) as boolean))
	set expired to ((pollDeadline's timeIntervalSinceNow()) as real) is less than 0
	if (not finished) and (not expired) then return
	if not finished then pollTask's terminate()
	current application's NSNotificationCenter's defaultCenter()'s removeObserver:me
	set theModel to missing value
	if finished and pollData is not missing value then
		if ((pollTask's terminationStatus()) as integer) is 0 then set theModel to my parseModel(pollData)
	end if
	set pollTask to missing value
	set pollData to missing value
	if theModel is missing value then
		my showFallback()
	else
		my render(theModel)
	end if
	if pollAgain then my startPoll()
end checkPoll

on showFallback()
	set fallbackData to (current application's NSString's stringWithString:fallbackModel)'s dataUsingEncoding:(current application's NSUTF8StringEncoding)
	set theModel to my parseModel(fallbackData)
	if theModel is not missing value then my render(theModel)
end showFallback

-- A click's command: its output goes nowhere. When it has finished the menu is asked for again.
on startCommand(arguments)
	set theTask to my newTask(arguments)
	theTask's setStandardOutput:(current application's NSFileHandle's fileHandleWithNullDevice())
	if ((theTask's launchAndReturnError:(missing value)) as boolean) then
		clickTasks's addObject:theTask
		clickDeadlines's addObject:(current application's NSDate's dateWithTimeIntervalSinceNow:commandSeconds)
		my armTimer()
	end if
end startCommand

on reapClicks()
	set total to (clickTasks's |count|()) as integer
	repeat with i from (total - 1) to 0 by -1
		set theTask to clickTasks's objectAtIndex:i
		set deadline to clickDeadlines's objectAtIndex:i
		if not ((theTask's isRunning()) as boolean) then
			clickTasks's removeObjectAtIndex:i
			clickDeadlines's removeObjectAtIndex:i
			if pollTask is missing value then
				my startPoll()
			else
				set pollAgain to true
			end if
		else if ((deadline's timeIntervalSinceNow()) as real) is less than 0 then
			theTask's terminate()
		end if
	end repeat
end reapClicks

on parseModel(rawData)
	set parsed to current application's NSJSONSerialization's JSONObjectWithData:rawData options:0 |error|:(missing value)
	if parsed is missing value then return missing value
	if not ((parsed's isKindOfClass:(current application's NSDictionary)) as boolean) then return missing value
	if ((parsed's objectForKey:"version") as integer) is not modelVersion then return missing value
	return parsed
end parseModel

on render(theModel)
	set currentModel to theModel
	set iconName to (theModel's objectForKey:"icon") as text
	if iconNames does not contain iconName then set iconName to "problem"
	set spoken to (theModel's objectForKey:"spoken") as text
	set button to statusItem's button()
	set tilePath to ((current application's NSBundle's mainBundle()'s resourcePath()) as text) & "/${TILES_FOLDER}/" & iconName & "-36.png"
	set tile to (current application's NSImage's alloc()'s initWithContentsOfFile:tilePath)
	if tile is not missing value then
		tile's setSize:{18, 18}
		tile's setTemplate:false
		tile's setAccessibilityDescription:spoken
		button's setImage:tile
	end if
	button's setTitle:((theModel's objectForKey:"countText") as text)
	button's setAccessibilityLabel:spoken
	button's setAccessibilityHelp:"Opens the PRowlet menu"
	my announceChange(theModel, spoken)
end render

-- VoiceOver does not speak a status item's name changing, so a move into needs-you or into a problem is announced,
-- once, on the poll that first sees it. The first poll after launch only records where things stand.
on announceChange(theModel, spoken)
	set attention to "none"
	set rawAttention to theModel's objectForKey:"attention"
	if rawAttention is not missing value then set attention to rawAttention as text
	if lastAttention is not missing value then
		if attention is not lastAttention and attention is not "none" then my announce(spoken)
	end if
	set lastAttention to attention
end announceChange

on announce(spoken)
	try
		set theInfo to current application's NSDictionary's dictionaryWithObjects:{spoken, announcePriority} forKeys:{current application's NSAccessibilityAnnouncementKey, current application's NSAccessibilityPriorityKey}
		current application's NSAccessibilityPostNotificationWithUserInfo(statusItem's button(), current application's NSAccessibilityAnnouncementRequestedNotification, theInfo)
	end try
end announce

on menuNeedsUpdate:aMenu
	aMenu's removeAllItems()
	set theModel to currentModel
	if theModel is missing value then
		set fallbackData to (current application's NSString's stringWithString:fallbackModel)'s dataUsingEncoding:(current application's NSUTF8StringEncoding)
		set theModel to my parseModel(fallbackData)
	end if
	if theModel is missing value then return
	my fillMenu(aMenu, theModel's objectForKey:"rows")
end menuNeedsUpdate:

on fillMenu(aMenu, rows)
	repeat with i from 0 to ((rows's |count|()) - 1)
		set theRow to rows's objectAtIndex:i
		set rowKind to (theRow's objectForKey:"kind") as text
		if rowKind is "separator" then
			aMenu's addItem:(current application's NSMenuItem's separatorItem())
		else
			set keyText to ""
			set theKey to theRow's objectForKey:"key"
			if theKey is not missing value then set keyText to theKey as text
			set theItem to (current application's NSMenuItem's alloc()'s initWithTitle:((theRow's objectForKey:"title") as text) action:(missing value) keyEquivalent:keyText)
			set theAction to theRow's objectForKey:"action"
			if theAction is missing value then
				theItem's setEnabled:false
			else
				theItem's setTarget:me
				theItem's setAction:"menuClicked:"
				theItem's setRepresentedObject:theAction
			end if
			try
				theItem's setAccessibilityLabel:((theRow's objectForKey:"spoken") as text)
			end try
			aMenu's addItem:theItem
		end if
	end repeat
end fillMenu

on menuClicked:sender
	set theAction to sender's representedObject()
	set actionType to (theAction's objectForKey:"type") as text
	if actionType is "open" then
		my startCommand({"open"})
	else if actionType is "pause" then
		my startCommand({"pause"})
	else if actionType is "resume" then
		my startCommand({"resume"})
	else if actionType is "link" then
		my startCommand({"menubar", "link", (theAction's objectForKey:"url") as text})
	else if actionType is "quit" then
		current application's NSApplication's sharedApplication()'s terminate:me
	end if
end menuClicked:
`
}

/** The `plutil` arguments that turn the compiled applet's Info.plist into an agent app (no Dock tile, no menu bar of its own) named PRowlet. */
export function plistEdits(): string[][] {
  return [
    ['-replace', 'LSUIElement', '-bool', 'true'],
    ['-replace', 'NSHighResolutionCapable', '-bool', 'true'],
    ['-replace', 'CFBundleIdentifier', '-string', BUNDLE_ID],
    ['-replace', 'CFBundleName', '-string', 'PRowlet'],
    ['-replace', 'CFBundleDisplayName', '-string', 'PRowlet'],
  ]
}

export type AgentInput = {
  /** The applet's executable, inside the bundle. */
  executable: string
  /** What the applet's commands run with: where programs are found, the home folder and the state folder when it is not the default. */
  env: readonly (readonly [string, string])[]
  logPath: string
  home: string
}

/**
 * The launchd user agent. It starts the applet when the owner logs in and does not restart it: choosing Quit in the
 * menu ends it until the next login, and reviews are not affected either way.
 */
export function agentPlist(input: AgentInput): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    AGENT_MARKER,
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${AGENT_LABEL}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    `    <string>${xml(input.executable)}</string>`,
    '  </array>',
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    ...input.env.flatMap(([key, value]) => [
      `    <key>${key}</key>`,
      `    <string>${xml(value)}</string>`,
    ]),
    '  </dict>',
    '  <key>WorkingDirectory</key>',
    `  <string>${xml(input.home)}</string>`,
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <false/>',
    '  <key>LimitLoadToSessionType</key>',
    '  <string>Aqua</string>',
    '  <key>ProcessType</key>',
    '  <string>Interactive</string>',
    '  <key>StandardOutPath</key>',
    `  <string>${xml(input.logPath)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${xml(input.logPath)}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n')
}
