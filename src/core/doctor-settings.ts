// What `doctor` reads of the owner's Claude settings: only whether hooks, plugins and wider read
// rules are there. A review loads the user's own settings (the engine passes `--setting-sources
// user`), and what those settings run or allow acts inside the untrusted checkout.
//
// Files read: `settings.json` in the Claude config folder (`$CLAUDE_CONFIG_DIR`, else `~/.claude`),
// and the organisation's managed settings file where the platform has one. Each is parsed as JSON
// and these keys are looked at: `hooks`, `disableAllHooks`, `enabledPlugins`, `permissions`
// (`allow`, `additionalDirectories`), and the three that run a command or inject variables in the
// review's own process: `apiKeyHelper`, `statusLine` and `env`; and `permissions.defaultMode`, whose
// name is printed when it is one that could make a pass ask or accept instead of denying (the
// engine's `--permission-mode dontAsk` and its deny rules are on the command line and outrank it).
// A value is never printed, only the file's name, the fixed key name and a count-free yes or no.

import { result } from './doctor-types.js'
import { HOME_READ_DENY } from './engineArgs.js'
import type { CheckResult } from './doctor-types.js'
import type { SetupPorts } from './ports.js'

const MANAGED: Record<string, string[]> = {
  darwin: ['/Library/Application Support/ClaudeCode/managed-settings.json'],
  linux: ['/etc/claude-code/managed-settings.json'],
}

type Found = {
  hooks: boolean
  plugins: boolean
  reads: boolean
  injects: string[]
  /** The `permissions.defaultMode` name when it is neither `default` nor `dontAsk`; a fixed words when it is not a plain name. */
  mode: string | null
  /** An allow rule that reaches a folder the review's own deny rules cover. */
  deniedAllow: boolean
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** A matcher group counts when it lists a hook; a group of a shape not known counts too, so the warning errs towards showing. */
const definesHook = (group: unknown): boolean =>
  isObject(group) && Array.isArray(group['hooks']) ? group['hooks'].length > 0 : true

/** A `Read` allow rule that reaches outside the checkout: bare `Read`, or a pattern from the root, the home folder or a parent. */
export function widensReads(rule: unknown): boolean {
  if (typeof rule !== 'string') return false
  const text = rule.trim()
  if (text === 'Read') return true
  const inner = /^Read\((.*)\)$/s.exec(text)?.[1]
  return inner !== undefined && /^(\/|~|\.\.)/.test(inner.trim())
}

/** The permission modes whose behaviour with the review's command-line rules is known: the default asks, `dontAsk` denies. */
const SAFE_MODES = new Set(['default', 'dontAsk'])

/** What `defaultMode` is when it is anything but `default` or `dontAsk` (absent counts as `default`). */
function oddMode(permissions: unknown): string | null {
  const mode = isObject(permissions) ? permissions['defaultMode'] : undefined
  if (mode === undefined || (typeof mode === 'string' && SAFE_MODES.has(mode))) return null
  return typeof mode === 'string' && /^[A-Za-z]{1,24}$/.test(mode)
    ? mode
    : 'a mode it does not recognise'
}

/** The folders the deny rules always cover, plus PRowlet's own default state folder (the real one gets a rule when a pass starts). */
const DENIED_FOR_CHECK: readonly string[] = [
  ...HOME_READ_DENY.map((entry) => entry.path),
  '~/.prowlet/',
]

/**
 * Whether a `Read` allow rule reaches a folder the review denies: a bare `Read`, or a rule whose literal
 * leading path (before any `*`, `?`, `[` or `{`) is that folder, inside it, or a folder above it, in the
 * home (`~/`) or absolute (`//`) spelling. A rule starting with a single `/` is relative to the settings
 * source's root, which for user settings is taken to be the home folder (if Claude means its config folder
 * instead, such a rule is missed: this row is a warning, and the deny rule holds either way). A rule relative to a
 * project is not looked at.
 */
export function allowReachesDenied(rule: unknown, home: string): boolean {
  if (typeof rule !== 'string') return false
  const text = rule.trim()
  if (text === 'Read') return true
  const inner = /^Read\((.*)\)$/s.exec(text)?.[1]?.trim()
  if (inner === undefined) return false
  const base = home.replace(/\/+$/, '')
  let paths: string[]
  if (inner === '~' || inner.startsWith('~/')) paths = [`${base}${inner.slice(1)}`]
  else if (inner.startsWith('//')) paths = [inner.slice(1)]
  else if (inner.startsWith('/')) paths = [`${base}${inner}`]
  else return false
  return paths.some((path) => {
    const parts = path.split('/')
    const firstGlob = parts.findIndex((part) => /[*?[{]/.test(part))
    const root = (firstGlob === -1 ? parts : parts.slice(0, firstGlob))
      .join('/')
      .replace(/\/+$/, '')
    return DENIED_FOR_CHECK.some((entry) => {
      const denied = `${base}${entry.slice(1)}`.replace(/\/+$/, '')
      return root === denied || root.startsWith(`${denied}/`) || denied.startsWith(`${root}/`)
    })
  })
}

function inspect(settings: Record<string, unknown>, home: string): Found {
  const hooksOff = settings['disableAllHooks'] === true
  const hooks = settings['hooks']
  const plugins = settings['enabledPlugins']
  const permissions = settings['permissions']
  const allow = isObject(permissions) ? permissions['allow'] : undefined
  const extra = isObject(permissions) ? permissions['additionalDirectories'] : undefined
  const env = settings['env']
  const statusLine = settings['statusLine']
  const injects = [
    ...(typeof settings['apiKeyHelper'] === 'string' && settings['apiKeyHelper'].trim() !== ''
      ? ['apiKeyHelper']
      : []),
    ...(isObject(statusLine) && Object.keys(statusLine).length > 0 ? ['statusLine'] : []),
    ...(isObject(env) && Object.keys(env).length > 0 ? ['env'] : []),
  ]
  return {
    injects,
    mode: oddMode(permissions),
    deniedAllow: Array.isArray(allow) && allow.some((rule) => allowReachesDenied(rule, home)),
    hooks:
      !hooksOff &&
      isObject(hooks) &&
      Object.values(hooks).some((entries) =>
        Array.isArray(entries) ? entries.some(definesHook) : entries != null,
      ),
    plugins: isObject(plugins) && Object.values(plugins).some((on) => on === true),
    reads:
      (Array.isArray(allow) && allow.some(widensReads)) ||
      (Array.isArray(extra) && extra.length > 0),
  }
}

export async function settingsChecks(
  setup: Pick<SetupPorts, 'files' | 'home' | 'env' | 'platform'>,
): Promise<CheckResult[]> {
  const override = setup.env['CLAUDE_CONFIG_DIR']
  const folder =
    override !== undefined && override.startsWith('/') ? override : `${setup.home}/.claude`
  const paths = [`${folder}/settings.json`, ...(MANAGED[setup.platform] ?? [])]
  const shown = (path: string): string =>
    path.startsWith(`${setup.home}/`) ? `~${path.slice(setup.home.length)}` : path

  const where: Record<'hooks' | 'plugins' | 'reads' | 'injects' | 'deniedAllow', string[]> = {
    hooks: [],
    plugins: [],
    reads: [],
    injects: [],
    deniedAllow: [],
  }
  const modes: { name: string; file: string }[] = []
  const injected: string[] = []
  const unreadable: string[] = []
  for (const path of paths) {
    let text: string | undefined
    try {
      text = await setup.files.read(path)
    } catch {
      unreadable.push(shown(path))
      continue
    }
    if (text === undefined) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      unreadable.push(shown(path))
      continue
    }
    if (!isObject(parsed)) {
      unreadable.push(shown(path))
      continue
    }
    const found = inspect(parsed, setup.home)
    for (const key of ['hooks', 'plugins', 'reads', 'deniedAllow'] as const) {
      if (found[key]) where[key].push(shown(path))
    }
    if (found.mode !== null) modes.push({ name: found.mode, file: shown(path) })
    if (found.injects.length > 0) {
      where.injects.push(shown(path))
      for (const key of found.injects) if (!injected.includes(key)) injected.push(key)
    }
  }

  const out: CheckResult[] = []
  const place = (key: keyof typeof where): string => where[key].join(' and ')
  // a clean result needs every file read: with one unreadable, only a finding can be reported
  const unknown = unreadable.length > 0
  const clean = (id: string, sentence: string): CheckResult[] =>
    unknown ? [] : [result(id, 'ok', sentence)]
  out.push(
    ...(where.hooks.length === 0
      ? clean('settings.hooks', 'Your Claude settings define no hooks.')
      : [
          result(
            'settings.hooks',
            'warn',
            `Your Claude settings define hooks (${place('hooks')}); a review asks Claude to run without them, but hooks your organisation manages still run, with the review's checkout as their working folder.`,
            'Nothing is needed for hooks of your own; whether a review refuses to run with hooks present is your choice, below.',
          ),
        ]),
    ...(where.plugins.length === 0
      ? clean('settings.plugins', 'Your Claude settings enable no plugins.')
      : [
          result(
            'settings.plugins',
            'warn',
            `Your Claude settings enable plugins (${place('plugins')}); a plugin can add hooks and tools that run with the checkout as their working folder.`,
            'Disable them while PRowlet runs, or accept the risk; whether a review refuses to run with plugins present is your choice, below.',
          ),
        ]),
    ...(where.reads.length === 0
      ? clean('settings.reads', 'Your Claude settings do not widen what a review can read.')
      : [
          result(
            'settings.reads',
            'warn',
            `Your Claude settings widen what a review can read (${place('reads')}): a \`Read\` allow rule outside the checkout, or an additional directory.`,
            'Remove those rules and directories, or accept that a review can read what they cover.',
          ),
        ]),
    ...(where.injects.length === 0
      ? clean(
          'settings.injects',
          'Your Claude settings set no key helper, status line or environment variables.',
        )
      : [
          result(
            'settings.injects',
            'warn',
            `Your Claude settings set ${injected.join(', ')} (${place('injects')}); a helper or status line runs your own command, and \`env\` adds variables, inside every review's process.`,
            'Remove them while PRowlet runs, or accept the risk. Their values are not shown here.',
          ),
        ]),
  )
  // The two rows below appear only as warnings: a clean answer is the absence of the row.
  if (modes.length > 0) {
    const names = [...new Set(modes.map((m) => m.name))].join(' and ')
    const files = modes.map((m) => m.file).join(' and ')
    out.push(
      result(
        'settings.mode',
        'warn',
        `Your Claude settings (${files}) set the permission mode to ${names}, not \`default\` or \`dontAsk\`. Every review is started with \`--permission-mode dontAsk\` and a deny rule for your credential folders on the command line, and those still apply.`,
        'No action is needed for reviews; set the mode back to `default` if you want your own sessions to match what a review does.',
      ),
    )
  }
  if (where.deniedAllow.length > 0) {
    out.push(
      result(
        'settings.deniedAllow',
        'warn',
        `Your Claude settings (${place('deniedAllow')}) allow reading a folder that every review is denied (your credential folders or Claude's own folder). The command-line deny rule outranks an allow rule, so a review still cannot read it.`,
        'No action is needed for reviews; remove the allow rule if you did not mean it for your own sessions.',
      ),
    )
  }
  if (unknown) {
    out.push(
      result(
        'settings.unreadable',
        'warn',
        `Could not read ${unreadable.join(', ')}; hooks, plugins and reads unknown.`,
        'Fix the file so it is valid JSON, then run `prowlet doctor` again.',
      ),
    )
  }
  return out
}
