// The osascript command line for a desktop notification. The text is never part of the AppleScript
// source: the source is fixed, and the body, title and subtitle are passed after `--` as the script's
// arguments (`item 1 of argv` and so on). An argument is a string to AppleScript, however many quotes,
// newlines or `& do shell script` it contains.

import type { NotificationText } from './notifyEvent.js'

export const OSASCRIPT = '/usr/bin/osascript'

const SCRIPT_LINES = [
  'on run argv',
  'display notification (item 1 of argv) with title (item 2 of argv) subtitle (item 3 of argv)',
  'end run',
] as const

export function osascriptArguments(text: NotificationText): string[] {
  return [
    ...SCRIPT_LINES.flatMap((line) => ['-e', line]),
    '--',
    text.body,
    text.title,
    text.subtitle,
  ]
}
