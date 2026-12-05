// Loads Node's built-in SQLite. On Node 22 the module prints an ExperimentalWarning the first
// time it is loaded; that one warning is held back here so a person running `prowlet` does not
// see it. Every other warning passes through untouched.

import type * as Sqlite from 'node:sqlite'

type SqliteModule = typeof Sqlite

let loading: Promise<SqliteModule> | undefined

export function isSqliteWarning(warning: unknown, args: unknown[]): boolean {
  const type =
    typeof args[0] === 'string' ? args[0] : (args[0] as { type?: string } | undefined)?.type
  const text = typeof warning === 'string' ? warning : (warning as Error | undefined)?.message
  return type === 'ExperimentalWarning' && typeof text === 'string' && /sqlite/i.test(text)
}

export function loadSqlite(): Promise<SqliteModule> {
  loading ??= (async () => {
    const original = process.emitWarning
    process.emitWarning = ((warning: string | Error, ...args: unknown[]) => {
      if (isSqliteWarning(warning, args)) return
      return (original as (...a: unknown[]) => void).call(process, warning, ...args)
    }) as typeof process.emitWarning
    try {
      return await import('node:sqlite')
    } finally {
      process.emitWarning = original
    }
  })()
  return loading
}
