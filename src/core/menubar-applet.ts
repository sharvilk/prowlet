// What PRowlet writes to build the menu bar: the AppleScriptObjC source of the applet, the edits to its Info.plist
// and the launchd user agent that starts it at login. All pure text; install.ts runs the tools that turn it into
// an app (`osacompile`, `plutil`, `codesign`, `launchctl`).
//
//   appletSource ──► osacompile -s ──► PRowlet.app ──► plutil (agent app, name) ──► codesign -s - ──► launchctl
//
// The source holds no data from outside: three absolute paths PRowlet checked (node, the `prowlet` command and the
// state folder; a path with a control or separator character is refused here), a fixed fallback menu, the icon names
// and the intervals.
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
/**
 * The SHA-256 of the pictures' names and bytes, written into the source as a comment: an installed app whose pictures are
 * older then differs from what this version would write, and `status` and `doctor` say so. A test holds it to the files.
 */
export const PICTURES_MARK = '15a6b6de7e34037f7346c6ed7b01e7d55a60f74a8c9d28927faf5a712f1ece09'
/** The folder, in the applet's resources, that holds the tile pictures. */
export const TILES_FOLDER = 'tiles'
/** The priority of the VoiceOver announcement: medium. */
export const ANNOUNCE_PRIORITY = 50
/** How often the applet looks at the two files of the state database, in seconds. Looking starts no program. */
export const WATCH_SECONDS = 2
/** After a question, a change in those files waits this long, in seconds, before the next one. */
export const CHANGE_GAP_SECONDS = 3
/** The longest the applet goes without asking for the menu, in seconds: how a PRowlet that died is noticed. */
export const POLL_SECONDS = 30
/** The files, in the state folder, whose change time and size say that PRowlet wrote something. */
export const WATCHED_FILES = ['state.db', 'state.db-wal'] as const
/** The size of the owl in the menu bar, in points. */
export const ICON_POINTS = 20
/** The sizes, in pixels, of each state's two pictures: one and two pixels a point. */
export const ICON_PIXELS = [ICON_POINTS, ICON_POINTS * 2] as const
/** The longest the applet waits for the menu before it ends the command, in seconds. */
export const COMMAND_SECONDS = 10
/** The longest a clicked command may run before it is ended: opening the window alone may take ten seconds. */
export const CLICK_SECONDS = 60
/** The program that shows a failed click's message, apart from the applet, so that the poll goes on meanwhile. */
export const ALERT_PROGRAM = '/usr/bin/osascript'
/** An unanswered alert closes itself after this many seconds. */
export const ALERT_SECONDS = 60
/** The longest message an alert shows, in characters. */
export const ALERT_MAX = 240
/** Said when a command failed without a sentence of its own. */
export const ALERT_UNKNOWN = 'That did not work. Run prowlet doctor in Terminal.'
/** Said when the command could not be started at all: Node or PRowlet has moved. */
export const ALERT_NOT_STARTED =
  'PRowlet could not be started. Run prowlet menubar install in Terminal.'
/** Another account's home folder: replaced with `~`, so no account name is shown. */
const OTHER_HOME = String.raw`/(?:Users|home)/[^/\s;,:()]+`
/** An alert still running this long after it should have closed itself is ended. */
export const ALERT_DEADLINE_SECONDS = ALERT_SECONDS + 10

/** The alert, run by `osascript` with the message as its one argument, never as part of the script. */
const ALERT_SCRIPT = [
  'on run argv',
  'activate',
  `display alert "PRowlet" message (item 1 of argv) buttons {"OK"} default button 1 giving up after ${ALERT_SECONDS}`,
  'end run',
]

/** The arguments before the message; after `--`, a message that starts with a dash is still only a message. */
const ALERT_ARGUMENTS = [...ALERT_SCRIPT.flatMap((line) => ['-e', line]), '--']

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
  /** The absolute path of the state folder, whose database the applet watches. */
  stateFolder: string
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
  if ([input.nodePath, input.cliPath, input.stateFolder].some(hasControl)) {
    throw new Error('a path holds a control or separator character')
  }
  const fallback = JSON.stringify(unreachableModel())
  const icons = ICON_STATES.map((name) => appleScriptString(name)).join(', ')
  const watched = WATCHED_FILES.map((name) => appleScriptString(name)).join(', ')
  return `${SOURCE_MARKER}
-- Pictures ${PICTURES_MARK}
use AppleScript version "2.4"
use framework "Foundation"
use framework "AppKit"
use scripting additions

property prowletNode : ${appleScriptString(input.nodePath)}
property prowletCli : ${appleScriptString(input.cliPath)}
property stateFolder : ${appleScriptString(input.stateFolder)}
property watchedFiles : {${watched}}
property fallbackModel : ${appleScriptString(fallback)}
property iconNames : {${icons}}
property modelVersion : ${MENU_MODEL_VERSION}
property watchSeconds : ${WATCH_SECONDS}
property changeGapSeconds : ${CHANGE_GAP_SECONDS}
property pollSeconds : ${POLL_SECONDS}
property iconPoints : ${ICON_POINTS}
property iconPixels : {${ICON_PIXELS.join(', ')}}
property commandSeconds : ${COMMAND_SECONDS}
property clickSeconds : ${CLICK_SECONDS}
property alertProgram : ${appleScriptString(ALERT_PROGRAM)}
property alertArguments : {${ALERT_ARGUMENTS.map(appleScriptString).join(', ')}}
property alertDeadlineSeconds : ${ALERT_DEADLINE_SECONDS}
property announcePriority : ${ANNOUNCE_PRIORITY}

global statusItem, theMenu, currentModel, lastAttention
global pollTask, pollDone, pollData, pollDeadline, pollAgain, clickTasks, clickDeadlines, timerArmed
global clickPipes, clickErrors, alertTask, alertDeadline, pollHandle
global askedMark, askedAt, refreshAt, refreshAsked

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
	set askedMark to ""
	set askedAt to 0
	set refreshAt to missing value
	set refreshAsked to 0
	set clickTasks to current application's NSMutableArray's array()
	set clickDeadlines to current application's NSMutableArray's array()
	set clickPipes to current application's NSMutableArray's array()
	set clickErrors to current application's NSMutableDictionary's dictionary()
	set alertTask to missing value
	set statusItem to current application's NSStatusBar's systemStatusBar()'s statusItemWithLength:(current application's NSVariableStatusItemLength)
	statusItem's setAutosaveName:"prowlet-owl"
	set theMenu to current application's NSMenu's alloc()'s initWithTitle:"PRowlet"
	theMenu's setAutoenablesItems:false
	theMenu's setDelegate:me
	statusItem's setMenu:theMenu
	current application's NSWorkspace's sharedWorkspace()'s notificationCenter()'s addObserver:me selector:"wokeUp:" |name|:(current application's NSWorkspaceDidWakeNotification) object:(missing value)
	my startPoll()
end run

-- Every watchSeconds: two file reads, and a question only when something says the answer may be another one. Never
-- two questions at once: while one runs nothing is read, and what changed meanwhile is seen at the next look.
on idle
	my lookAndAsk()
	return watchSeconds
end idle

on lookAndAsk()
	if pollTask is not missing value then return
	if my dueToAsk(my stateMark(stateFolder), askedMark, (my epochSeconds()) - askedAt, my epochSeconds(), refreshAt, refreshAsked) then my startPoll()
end lookAndAsk

-- Whether to ask now. The files changed: once changeGapSeconds have passed since the last question. The moment the
-- last answer named has passed: once for that moment, so a moment that does not move forward cannot ask in a loop.
-- pollSeconds without any of these, or a clock that was set back: ask.
on dueToAsk(theMark, markAsked, sinceAsked, nowSeconds, namedMoment, momentAsked)
	if sinceAsked is greater than or equal to pollSeconds or sinceAsked is less than 0 then return true
	if theMark is not markAsked and sinceAsked is greater than or equal to changeGapSeconds then return true
	if namedMoment is missing value then return false
	return namedMoment is greater than momentAsked and nowSeconds is greater than or equal to namedMoment
end dueToAsk

-- What is noted as a question starts. The files are read before it runs, so a change that lands while it runs still
-- differs from what was noted and is asked about next.
on noteAsked()
	set askedMark to my stateMark(stateFolder)
	set askedAt to my epochSeconds()
	if refreshAt is not missing value then
		if askedAt is greater than or equal to refreshAt then set refreshAsked to refreshAt
	end if
end noteAsked

-- The size and change time of each watched file. A file that is not there and an empty one read the same: opening the
-- database, which the question itself does, can create and remove an empty write-ahead log.
on stateMark(theFolder)
	set theMark to ""
	repeat with aName in watchedFiles
		set theMark to theMark & my fileMark(theFolder & "/" & (aName as text)) & "|"
	end repeat
	return theMark
end stateMark

on fileMark(filePath)
	set theAttributes to current application's NSFileManager's defaultManager()'s attributesOfItemAtPath:filePath |error|:(missing value)
	if theAttributes is missing value then return "none"
	set theSize to ((theAttributes's objectForKey:(current application's NSFileSize))'s stringValue()) as text
	if theSize is "0" then return "none"
	set changedAt to (theAttributes's objectForKey:(current application's NSFileModificationDate))'s timeIntervalSince1970()
	return theSize & "@" & (((current application's NSNumber's numberWithDouble:changedAt)'s stringValue()) as text)
end fileMark

on epochSeconds()
	return (current application's NSDate's |date|()'s timeIntervalSince1970()) as real
end epochSeconds

-- A question asked for by something that happened: now, or right after the one that is running.
on askSoon()
	if pollTask is missing value then
		my startPoll()
	else
		set pollAgain to true
	end if
end askSoon

on wokeUp:aNote
	my askSoon()
end wokeUp:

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
	my noteAsked()
	set theTask to my newTask({"menubar", "model", "--json", "--states", (modelVersion as text)})
	set outPipe to current application's NSPipe's pipe()
	set outHandle to outPipe's fileHandleForReading()
	theTask's setStandardOutput:outPipe
	set pollData to missing value
	set pollDone to false
	set pollHandle to outHandle
	current application's NSNotificationCenter's defaultCenter()'s addObserver:me selector:"outputRead:" |name|:(current application's NSFileHandleReadToEndOfFileCompletionNotification) object:outHandle
	outHandle's readToEndOfFileInBackgroundAndNotify()
	if ((theTask's launchAndReturnError:(missing value)) as boolean) then
		set pollTask to theTask
		set pollDeadline to current application's NSDate's dateWithTimeIntervalSinceNow:commandSeconds
		my armTimer()
	else
		outPipe's fileHandleForWriting()'s closeFile()
		my letGo(outHandle, false)
		my showFallback()
	end if
end startPoll

-- Done with a command's output: its observer goes, and the file is closed. Nothing else closes it, and the app runs for
-- weeks: at the limit of open files no command can be started any more. A file still being read (its command was ended)
-- must not be closed under the reader, so it is closed when the read ends. Only this file's own observer is touched: the
-- other commands still running are watched by the same object.
on letGo(aHandle, wasRead)
	set theCentre to current application's NSNotificationCenter's defaultCenter()
	theCentre's removeObserver:me |name|:(current application's NSFileHandleReadToEndOfFileCompletionNotification) object:aHandle
	if wasRead then
		aHandle's closeFile()
	else
		theCentre's addObserver:me selector:"readLate:" |name|:(current application's NSFileHandleReadToEndOfFileCompletionNotification) object:aHandle
	end if
end letGo

on readLate:aNote
	my letGo(aNote's object(), true)
end readLate:

on outputRead:aNote
	set pollData to aNote's userInfo()'s objectForKey:(current application's NSFileHandleNotificationDataItem)
	set pollDone to true
end outputRead:

on checkPoll()
	set finished to pollDone and (not ((pollTask's isRunning()) as boolean))
	set expired to ((pollDeadline's timeIntervalSinceNow()) as real) is less than 0
	if (not finished) and (not expired) then return
	if not finished then pollTask's terminate()
	my letGo(pollHandle, pollDone)
	set theModel to missing value
	if finished and pollData is not missing value then
		if ((pollTask's terminationStatus()) as integer) is 0 then set theModel to my parseModel(pollData)
	end if
	set pollTask to missing value
	set pollData to missing value
	if theModel is not missing value then
		my render(theModel)
	else if not pollAgain then
		-- with another question due at once (the Mac woke in the middle of this one), that answer decides
		my showFallback()
	end if
	if pollAgain then my startPoll()
end checkPoll

on showFallback()
	set fallbackData to (current application's NSString's stringWithString:fallbackModel)'s dataUsingEncoding:(current application's NSUTF8StringEncoding)
	set theModel to my parseModel(fallbackData)
	if theModel is not missing value then my render(theModel)
end showFallback

-- A click's command: its output goes nowhere and its error stream is read in the background, as the model's is.
-- When it has finished the menu is asked for again, and a command that ended with a failure says why in an alert.
-- One ended for running past clickSeconds is not a failure it reports.
on startCommand(arguments)
	set theTask to my newTask(arguments)
	theTask's setStandardOutput:(current application's NSFileHandle's fileHandleWithNullDevice())
	set errorPipe to current application's NSPipe's pipe()
	set errorHandle to errorPipe's fileHandleForReading()
	theTask's setStandardError:errorPipe
	current application's NSNotificationCenter's defaultCenter()'s addObserver:me selector:"errorRead:" |name|:(current application's NSFileHandleReadToEndOfFileCompletionNotification) object:errorHandle
	errorHandle's readToEndOfFileInBackgroundAndNotify()
	if ((theTask's launchAndReturnError:(missing value)) as boolean) then
		clickTasks's addObject:theTask
		clickPipes's addObject:errorHandle
		clickDeadlines's addObject:(current application's NSDate's dateWithTimeIntervalSinceNow:clickSeconds)
		my armTimer()
	else
		errorPipe's fileHandleForWriting()'s closeFile()
		my letGo(errorHandle, false)
		my showAlert(${appleScriptString(ALERT_NOT_STARTED)})
	end if
end startCommand

on errorRead:aNote
	set theData to aNote's userInfo()'s objectForKey:(current application's NSFileHandleNotificationDataItem)
	if theData is not missing value then clickErrors's setObject:theData forKey:((aNote's object()'s fileDescriptor()) as text)
end errorRead:

on reapClicks()
	set total to (clickTasks's |count|()) as integer
	repeat with i from (total - 1) to 0 by -1
		set theTask to clickTasks's objectAtIndex:i
		set errorHandle to clickPipes's objectAtIndex:i
		set deadline to clickDeadlines's objectAtIndex:i
		set expired to ((deadline's timeIntervalSinceNow()) as real) is less than 0
		if not ((theTask's isRunning()) as boolean) then
			set signalled to ((theTask's terminationReason()) as integer) is not 1
			-- a signal after the deadline is the applet's own ending of a slow command
			set crashed to signalled and not expired
			set failed to (not signalled) and ((theTask's terminationStatus()) as integer) is not 0
			set errorKey to (errorHandle's fileDescriptor()) as text
			set errorData to clickErrors's objectForKey:errorKey
			-- the error stream may be read a moment after the command ends
			if (not failed) or errorData is not missing value or expired then
				my letGo(errorHandle, errorData is not missing value)
				clickErrors's removeObjectForKey:errorKey
				clickTasks's removeObjectAtIndex:i
				clickPipes's removeObjectAtIndex:i
				clickDeadlines's removeObjectAtIndex:i
				if failed then my showAlert(my failureMessage(errorData))
				if crashed then my showAlert(${appleScriptString(ALERT_UNKNOWN)})
				my askSoon()
			end if
		else if expired then
			theTask's terminate()
		end if
	end repeat
end reapClicks

-- The command's own sentence: the first line that starts "prowlet: ", with the home folder written as ~ (so a command
-- in it still works) and cut to ${ALERT_MAX} characters. Anything else on the error stream, a stack trace included, is not shown.
on failureMessage(errorData)
	set fallback to ${appleScriptString(ALERT_UNKNOWN)}
	if errorData is missing value then return fallback
	set theText to current application's NSString's alloc()'s initWithData:errorData encoding:(current application's NSUTF8StringEncoding)
	if theText is missing value then return fallback
	repeat with aLine in ((theText's componentsSeparatedByString:linefeed) as list)
		set aLine to aLine as text
		if aLine starts with "prowlet: " and (length of aLine) is greater than 9 then
			set theMessage to current application's NSString's stringWithString:(text 10 thru -1 of aLine)
			repeat with homeFolder in {system attribute "HOME", (current application's NSHomeDirectory()) as text}
				set theMessage to my withoutHome(theMessage, homeFolder as text)
			end repeat
			set theMessage to theMessage's stringByReplacingOccurrencesOfString:${appleScriptString(OTHER_HOME)} withString:"~" options:(current application's NSRegularExpressionSearch) range:{0, theMessage's |length|()}
			set theMessage to theMessage as text
			if (length of theMessage) is greater than ${ALERT_MAX} then set theMessage to (text 1 thru ${ALERT_MAX - 3} of theMessage) & "..."
			return theMessage
		end if
	end repeat
	return fallback
end failureMessage

on withoutHome(theMessage, homeFolder)
	if (length of homeFolder) is less than 2 then return theMessage
	set escaped to (current application's NSRegularExpression's escapedPatternForString:homeFolder) as text
	set pattern to escaped & "(?![A-Za-z0-9._-])"
	return theMessage's stringByReplacingOccurrencesOfString:pattern withString:"~" options:(current application's NSRegularExpressionSearch) range:{0, theMessage's |length|()}
end withoutHome

-- One alert at a time: while one is up, a later failure is dropped. It runs apart from the applet, so the menu and
-- the poll go on, and it closes itself.
on showAlert(theMessage)
	if alertTask is not missing value then
		if (alertTask's isRunning()) as boolean then
			if ((alertDeadline's timeIntervalSinceNow()) as real) is greater than 0 then return
			alertTask's terminate()
		end if
	end if
	set theTask to current application's NSTask's alloc()'s init()
	theTask's setLaunchPath:alertProgram
	theTask's setArguments:(alertArguments & {theMessage})
	set nothing to current application's NSFileHandle's fileHandleWithNullDevice()
	theTask's setStandardInput:nothing
	theTask's setStandardOutput:nothing
	theTask's setStandardError:nothing
	if ((theTask's launchAndReturnError:(missing value)) as boolean) then
		set alertTask to theTask
		set alertDeadline to current application's NSDate's dateWithTimeIntervalSinceNow:alertDeadlineSeconds
	end if
end showAlert

-- Before the applet ends: nothing it started is left running.
on endCommands()
	set theTasks to (clickTasks's mutableCopy())
	if pollTask is not missing value then theTasks's addObject:pollTask
	if alertTask is not missing value then theTasks's addObject:alertTask
	repeat with i from 0 to (((theTasks's |count|()) as integer) - 1)
		set theTask to (theTasks's objectAtIndex:i)
		if (theTask's isRunning()) as boolean then theTask's terminate()
	end repeat
end endCommands

on quit
	my endCommands()
	continue quit
end quit

on parseModel(rawData)
	set parsed to current application's NSJSONSerialization's JSONObjectWithData:rawData options:0 |error|:(missing value)
	if parsed is missing value then return missing value
	if not ((parsed's isKindOfClass:(current application's NSDictionary)) as boolean) then return missing value
	set theVersion to parsed's objectForKey:"version"
	if theVersion is missing value then return missing value
	if (theVersion as integer) is not modelVersion then return missing value
	return parsed
end parseModel

on render(theModel)
	set currentModel to theModel
	my readRefresh(theModel)
	set iconName to (theModel's objectForKey:"icon") as text
	if iconNames does not contain iconName then set iconName to "problem"
	set spoken to (theModel's objectForKey:"spoken") as text
	set button to statusItem's button()
	set theOwl to my owlImage(((current application's NSBundle's mainBundle()'s resourcePath()) as text) & "/${TILES_FOLDER}", iconName)
	if theOwl is not missing value then
		theOwl's setAccessibilityDescription:spoken
		button's setImage:theOwl
	end if
	button's setTitle:((theModel's objectForKey:"countText") as text)
	button's setAccessibilityLabel:spoken
	button's setAccessibilityHelp:"Opens the PRowlet menu"
	my announceChange(theModel, spoken)
end render

-- One image holding the state's pictures at one and two pixels a point, so each bar is drawn from the sharp one. It is
-- not a template image: macOS must not recolour it.
on owlImage(theFolder, iconName)
	set theOwl to current application's NSImage's alloc()'s initWithSize:{iconPoints, iconPoints}
	set added to 0
	repeat with pixels in iconPixels
		set rep to current application's NSBitmapImageRep's imageRepWithContentsOfFile:(theFolder & "/" & iconName & "-" & (pixels as text) & ".png")
		if rep is not missing value then
			rep's setSize:{iconPoints, iconPoints}
			theOwl's addRepresentation:rep
			set added to added + 1
		end if
	end repeat
	if added is 0 then return missing value
	theOwl's setTemplate:false
	return theOwl
end owlImage

-- The next moment the answer changes by itself, in seconds since 1970; a null or an absent one is no moment.
on readRefresh(theModel)
	set refreshAt to missing value
	set theMoment to theModel's objectForKey:"refreshAt"
	if theMoment is missing value then return
	if (theMoment's isKindOfClass:(current application's NSNumber)) as boolean then set refreshAt to (theMoment's doubleValue()) as real
end readRefresh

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
		my endCommands()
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
    // macOS slows the timers of an app nobody looks at; this one looks every few seconds and does almost nothing.
    ['-replace', 'NSAppSleepDisabled', '-bool', 'true'],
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
