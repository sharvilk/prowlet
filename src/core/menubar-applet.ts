// What PRowlet writes to build the menu bar: the AppleScriptObjC source of the applet, the edits to its Info.plist
// and the launchd user agent that starts it at login. All pure text; install.ts runs the tools that turn it into
// an app (`osacompile`, `plutil`, `codesign`, `launchctl`).
//
//   appletSource ──► osacompile -s ──► PRowlet.app ──► plutil (agent app, name) ──► codesign -s - ──► launchctl
//
// The source holds no data from outside: two absolute paths PRowlet checked (node and the `prowlet` command), a
// fixed fallback menu and the poll interval. Every program the applet starts is a file and an argument vector
// (NSTask), never a shell string, so nothing it reads can be taken for shell syntax.

import { MENU_MODEL_VERSION, unreachableModel } from './menubar-model.js'

export const AGENT_LABEL = 'dev.prowlet.menubar'
export const BUNDLE_NAME = 'PRowlet.app'
export const BUNDLE_ID = 'dev.prowlet.menubar'
/** The folder, in the state folder, that holds the applet and its source. */
export const MENUBAR_FOLDER = 'menubar'
/** The file inside the applet that says PRowlet built it; `remove` deletes only a bundle that has it. */
export const BUNDLE_MARKER = 'written-by-prowlet'
/** The folder, in the applet's resources, that holds the tile pictures. */
export const TILES_FOLDER = 'tiles'
/** How often the applet asks for the menu, in seconds. */
export const POLL_SECONDS = 30
/** The longest the applet waits for one `prowlet` command before it ends it, in seconds. */
export const COMMAND_SECONDS = 20

export const WRITTEN_BY_MENUBAR = 'Written by prowlet menubar install'
export const AGENT_MARKER = `<!-- ${WRITTEN_BY_MENUBAR}; prowlet menubar remove deletes it. -->`
const SOURCE_MARKER = `-- ${WRITTEN_BY_MENUBAR}; prowlet menubar remove deletes it.`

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

/** True when the text holds a control character, which a path or a literal in the source must never. */
export const hasControl = (text: string): boolean => /\p{Cc}/u.test(text)

export function appletSource(input: AppletInput): string {
  const fallback = JSON.stringify(unreachableModel())
  return `${SOURCE_MARKER}
use AppleScript version "2.4"
use framework "Foundation"
use framework "AppKit"
use scripting additions

property prowletNode : ${appleScriptString(input.nodePath)}
property prowletCli : ${appleScriptString(input.cliPath)}
property fallbackModel : ${appleScriptString(fallback)}
property modelVersion : ${MENU_MODEL_VERSION}
property pollSeconds : ${POLL_SECONDS}
property commandSeconds : ${COMMAND_SECONDS}

global statusItem

on run
	set theApp to current application's NSApplication's sharedApplication()
	theApp's setActivationPolicy:(current application's NSApplicationActivationPolicyAccessory)
	set statusItem to current application's NSStatusBar's systemStatusBar()'s statusItemWithLength:(current application's NSVariableStatusItemLength)
	statusItem's setAutosaveName:"prowlet-owl"
	my refresh()
end run

on idle
	my refresh()
	return pollSeconds
end idle

on reopen
	my runProwlet({"open"})
end reopen

on refresh()
	set theModel to missing value
	set rawData to my runProwlet({"menubar", "model", "--json"})
	if rawData is not missing value then set theModel to my parseModel(rawData)
	if theModel is missing value then
		set fallbackData to (current application's NSString's stringWithString:fallbackModel)'s dataUsingEncoding:(current application's NSUTF8StringEncoding)
		set theModel to my parseModel(fallbackData)
	end if
	if theModel is not missing value then my render(theModel)
end refresh

on parseModel(rawData)
	set parsed to current application's NSJSONSerialization's JSONObjectWithData:rawData options:0 |error|:(missing value)
	if parsed is missing value then return missing value
	if not ((parsed's isKindOfClass:(current application's NSDictionary)) as boolean) then return missing value
	if ((parsed's objectForKey:"version") as integer) is not modelVersion then return missing value
	return parsed
end parseModel

on render(theModel)
	set iconName to (theModel's objectForKey:"icon") as text
	set button to statusItem's button()
	set tilePath to ((current application's NSBundle's mainBundle()'s resourcePath()) as text) & "/${TILES_FOLDER}/" & iconName & "-36.png"
	set tile to (current application's NSImage's alloc()'s initWithContentsOfFile:tilePath)
	if tile is not missing value then
		tile's setSize:{18, 18}
		tile's setTemplate:false
		tile's setAccessibilityDescription:((theModel's objectForKey:"spoken") as text)
		button's setImage:tile
	end if
	button's setTitle:((theModel's objectForKey:"countText") as text)
	button's setAccessibilityLabel:((theModel's objectForKey:"spoken") as text)
	button's setAccessibilityHelp:"Opens the PRowlet menu"
	statusItem's setMenu:(my buildMenu(theModel's objectForKey:"rows"))
end render

on buildMenu(rows)
	set theMenu to current application's NSMenu's alloc()'s initWithTitle:"PRowlet"
	theMenu's setAutoenablesItems:false
	repeat with i from 0 to ((rows's |count|()) - 1)
		set theRow to rows's objectAtIndex:i
		set rowKind to (theRow's objectForKey:"kind") as text
		if rowKind is "separator" then
			theMenu's addItem:(current application's NSMenuItem's separatorItem())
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
			theMenu's addItem:theItem
		end if
	end repeat
	return theMenu
end buildMenu

on menuClicked:sender
	set theAction to sender's representedObject()
	set actionType to (theAction's objectForKey:"type") as text
	if actionType is "open" then
		my runProwlet({"open"})
	else if actionType is "pause" then
		my runProwlet({"pause"})
	else if actionType is "resume" then
		my runProwlet({"resume"})
	else if actionType is "link" then
		my runProwlet({"menubar", "link", (theAction's objectForKey:"url") as text})
	else if actionType is "quit" then
		current application's NSApplication's sharedApplication()'s terminate:me
		return
	end if
	my refresh()
end menuClicked:

on runProwlet(arguments)
	set theTask to current application's NSTask's alloc()'s init()
	theTask's setLaunchPath:prowletNode
	theTask's setArguments:({prowletCli} & arguments)
	set outPipe to current application's NSPipe's pipe()
	set nothing to current application's NSFileHandle's fileHandleWithNullDevice()
	theTask's setStandardOutput:outPipe
	theTask's setStandardError:nothing
	theTask's setStandardInput:nothing
	if not ((theTask's launchAndReturnError:(missing value)) as boolean) then return missing value
	set waited to 0
	repeat while (theTask's isRunning()) as boolean
		if waited is greater than (commandSeconds * 20) then
			theTask's terminate()
			return missing value
		end if
		delay 0.05
		set waited to waited + 1
	end repeat
	if (theTask's terminationStatus()) as integer is not 0 then return missing value
	return outPipe's fileHandleForReading()'s readDataToEndOfFile()
end runProwlet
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

function xml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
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
