// The other spelling of a folder on macOS, where `/var`, `/tmp` and `/etc` are links into `/private`.
// Claude Code treats the two as one place when it checks a path, so the tripwire and the deny rules do too.

/** The path itself and, for a path under `/var`, `/tmp` or `/etc` (or their `/private` form), the other spelling. */
export function aliasesOf(path: string): string[] {
  const out = [path]
  if (/^\/(var|tmp|etc)(\/|$)/.test(path)) out.push(`/private${path}`)
  const stripped = /^\/private(\/(?:var|tmp|etc)(?:\/.*)?)$/.exec(path)?.[1]
  if (stripped !== undefined) out.push(stripped)
  return out
}
