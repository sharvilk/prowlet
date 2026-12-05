// The one place that decides what a `gh` call may be in the replay tooling. It is an allow-list: an argument list
// passes only when it is exactly one of the shapes below, with every value matching a strict pattern. Anything else
// (any other subcommand, any flag not listed, `=` forms, combined short flags, a header, a path with `..`) is refused
// before `gh` starts. Nothing here names the write flags, so a new spelling of one is refused for being unknown.
//
//   gh api repos/OWNER/REPO[/PATH]                      plain GET; optionally followed by --paginate, then --slurp
//   gh search prs [Revert] is:public FLAGS...           FLAGS from SEARCH_FLAGS, each at most once, with its value
//
// A query string is not allowed: select-lib.mjs builds none.

const NAME = '[A-Za-z0-9_.-]+'
const API_PATH = new RegExp(`^repos/${NAME}/${NAME}(/[A-Za-z0-9_./-]*)?$`)
const API_TAIL = [[], ['--paginate'], ['--paginate', '--slurp']]
const DATE = '\\d{4}-\\d{2}-\\d{2}'

/** flag -> null for a flag without a value, else the pattern its one value must match */
const SEARCH_FLAGS = {
  '--match': /^title$/,
  '--merged': null,
  '--merged-at': new RegExp(`^${DATE}\\.\\.${DATE}$`),
  '--language': /^[a-z][a-z0-9+#-]{0,30}$/,
  '--limit': /^[1-9][0-9]{0,2}$/,
  '--json': /^repository,number,title$/,
}
const SEARCH_WORDS = new Set(['Revert', 'is:public'])

function refuse(what) {
  throw new Error(`refusing a gh call: ${what}`)
}

function assertApi(args) {
  const path = args[1]
  if (typeof path !== 'string' || !API_PATH.test(path))
    refuse('the api path is not a plain repos/OWNER/REPO path')
  const segments = path.split('/')
  if (segments.some((s) => s === '' || s.replaceAll('.', '') === ''))
    refuse('the api path has an empty or dot segment')
  const tail = args.slice(2)
  if (!API_TAIL.some((ok) => ok.length === tail.length && ok.every((t, i) => t === tail[i]))) {
    refuse('an api call takes no flag but --paginate and --slurp')
  }
}

function assertSearch(args) {
  const rest = args.slice(2)
  const words = []
  let at = 0
  while (at < rest.length && !String(rest[at]).startsWith('-')) words.push(rest[at++])
  if (words.some((w) => !SEARCH_WORDS.has(w)) || new Set(words).size !== words.length) {
    refuse('a search word that is not allowed')
  }
  if (!words.includes('is:public')) refuse('a search must carry is:public')
  const seen = new Set()
  while (at < rest.length) {
    const flag = rest[at++]
    if (!Object.hasOwn(SEARCH_FLAGS, flag) || seen.has(flag))
      refuse('a search flag that is not allowed')
    seen.add(flag)
    const pattern = SEARCH_FLAGS[flag]
    if (pattern === null) continue
    const value = rest[at++]
    if (typeof value !== 'string' || !pattern.test(value))
      refuse(`the value of ${flag} is not allowed`)
  }
}

/** Throws unless the arguments are exactly one allowed read-only shape. */
export function assertReadOnly(args) {
  if (!Array.isArray(args) || args.some((a) => typeof a !== 'string'))
    refuse('arguments are not a list of strings')
  if (args[0] === 'api' && args.length >= 2) return assertApi(args)
  if (args[0] === 'search' && args[1] === 'prs') return assertSearch(args)
  return refuse('only gh api and gh search prs are allowed')
}

/**
 * The environment `gh` is started with: what it needs to find its own stored login and nothing else, so no
 * `GH_*` or `GITHUB_*` variable (a token would override the signed-in account) and no other secret is passed on.
 */
const GH_ENV_KEEP = [
  'HOME',
  'PATH',
  'USER',
  'LOGNAME',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_CACHE_HOME',
]
export function ghEnvironment(env) {
  const out = {}
  for (const name of GH_ENV_KEEP) if (env[name] !== undefined) out[name] = env[name]
  return out
}
