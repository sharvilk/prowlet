// `config.toml` as the doctor checks read it: the file the app port found, run through the strict reader.

import { resolveConfig } from './config.js'
import type { ConfigResult } from './config.js'
import type { AppPorts, ConfigFile } from './ports.js'

/** The strict reader's answer; null when there is no text to read (the file is missing or unreadable). */
export type ResolvedConfig = ConfigResult | null

export function resolveConfigFile(
  app: Pick<AppPorts, 'systemTimeZone'>,
  file: ConfigFile,
): ResolvedConfig {
  return file.kind === 'text' ? resolveConfig(file.text, app.systemTimeZone(), file) : null
}
