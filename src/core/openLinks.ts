// `open_links_with` in config.toml: where PRowlet opens a pull request's link. A top-level key, so it goes above the
// first [table] of the file.
//
//   open_links_with = "default"                              the system's default browser (the setting when it is not set)
//   open_links_with = "chrome-incognito"                     Google Chrome, in an incognito window
//   open_links_with = "chrome-profile:Profile 2"             Google Chrome, with that profile (a folder name under Chrome's data)
//   open_links_with = "command:open -a Firefox {url}"        your own command; {url} is replaced by the link
//
// A command is split at spaces into a program and its arguments ("..." and '...' keep spaces together) and is started
// directly, never through a shell, so nothing in the link or the command is read as shell syntax. The program is an
// absolute path or a plain name found on PATH; {url} stands inside an argument and the link is put in as part of that
// one argument.

import { cleanText } from './github-parse.js'

export type OpenLinksWith =
  | { kind: 'default' }
  | { kind: 'chrome-incognito' }
  | { kind: 'chrome-profile'; profile: string }
  | { kind: 'command'; program: string; args: string[] }

/** Why a command is refused while config.toml or its folder can be written by others. */
export const COMMAND_IN_OPEN_FILE =
  'a command is refused while config.toml or its folder can be written by other users, because the command would run for them; run `chmod 600` on config.toml and `chmod 700` on its folder, then try again'

export const DEFAULT_OPEN_LINKS_WITH: OpenLinksWith = { kind: 'default' }

/** The placeholder a command carries for the link. */
export const URL_PLACEHOLDER = '{url}'

const FORMS =
  'must be "default", "chrome-incognito", "chrome-profile:<profile folder name>" or "command:<program> <arguments, one of them with {url}>"'
const PROFILE_MAX = 64
const PROGRAM = /^(?:\/.+|[A-Za-z0-9._+-]+)$/

/** True when the text holds a control character (a line break, a tab, an escape, NUL, DEL). */
const hasControl = (text: string): boolean =>
  Array.from(text).some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)

/** A pull request page on github.com, and nothing else: the only address PRowlet hands to a browser or a command. */
const PULL_PAGE =
  /^https:\/\/github\.com\/([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})\/pull\/([1-9][0-9]{0,8})$/

/** True for `https://github.com/<owner>/<repo>/pull/<number>` exactly (no query, fragment, port or login). */
export function isPullPageUrl(url: string): boolean {
  const m = PULL_PAGE.exec(url)
  return m !== null && m[2] !== '.' && m[2] !== '..'
}

export type OpenLinksParse = { ok: true; value: OpenLinksWith } | { ok: false; message: string }

const fail = (message: string): OpenLinksParse => ({ ok: false, message })

/** Splits a command at spaces and tabs; a quoted part keeps its spaces. Null when a quote is not closed. */
function splitCommand(text: string): string[] | null {
  const parts: string[] = []
  let current = ''
  let started = false
  let quote: string | null = null
  for (const ch of text) {
    if (quote !== null) {
      if (ch === quote) quote = null
      else current += ch
    } else if (ch === '"' || ch === "'") {
      quote = ch
      started = true
    } else if (ch === ' ' || ch === '\t') {
      if (started) parts.push(current)
      current = ''
      started = false
    } else {
      current += ch
      started = true
    }
  }
  if (quote !== null) return null
  if (started) parts.push(current)
  return parts
}

/** The setting's text as a choice, or the sentence for what is wrong. The sentence never repeats the value. */
export function parseOpenLinksWith(value: unknown): OpenLinksParse {
  if (typeof value !== 'string') return fail(`${FORMS}, in quotes`)
  if (value === 'default') return { ok: true, value: { kind: 'default' } }
  if (value === 'chrome-incognito') return { ok: true, value: { kind: 'chrome-incognito' } }
  if (value.startsWith('chrome-profile:')) {
    const profile = value.slice('chrome-profile:'.length).trim()
    if (
      profile.length === 0 ||
      profile.length > PROFILE_MAX ||
      /[/\\]/.test(profile) ||
      hasControl(profile) ||
      profile === '.' ||
      profile === '..'
    ) {
      return fail(
        `the Chrome profile name must be 1 to ${PROFILE_MAX} characters, with no slash, backslash or control character`,
      )
    }
    return { ok: true, value: { kind: 'chrome-profile', profile } }
  }
  if (value.startsWith('command:')) {
    const text = value.slice('command:'.length)
    if (hasControl(text)) return fail('the command must not contain a control character')
    const parts = splitCommand(text)
    if (parts === null) return fail('the command has a quote that is never closed')
    const [program, ...args] = parts
    if (program === undefined) return fail('the command is empty')
    if (!PROGRAM.test(program)) {
      return fail('the command must start with a program: an absolute path or a plain name')
    }
    if (program.includes(URL_PLACEHOLDER)) {
      return fail('{url} goes in an argument, not in the program')
    }
    if (!args.some((arg) => arg.includes(URL_PLACEHOLDER))) {
      return fail('the command must contain {url}, which PRowlet replaces with the link')
    }
    return { ok: true, value: { kind: 'command', program, args } }
  }
  return fail(FORMS)
}

/** The arguments of a command with the link put into each `{url}`. */
export function commandArgs(
  setting: Extract<OpenLinksWith, { kind: 'command' }>,
  url: string,
): string[] {
  return setting.args.map((arg) => arg.split(URL_PLACEHOLDER).join(url))
}

/**
 * The setting for `status`, `doctor` and the Settings screen. A command shows only its program's name and `…`: its
 * arguments may carry a secret, so they are never shown.
 */
export function describeOpenLinksWith(setting: OpenLinksWith): string {
  switch (setting.kind) {
    case 'default':
      return 'open_links_with = "default"'
    case 'chrome-incognito':
      return 'open_links_with = "chrome-incognito"'
    case 'chrome-profile':
      return `open_links_with = "chrome-profile:${cleanText(setting.profile, PROFILE_MAX)}"`
    case 'command':
      return `open_links_with = "command:${cleanText(setting.program.split('/').pop() ?? '', PROFILE_MAX)} …"`
  }
}
