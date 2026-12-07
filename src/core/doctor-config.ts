// `config.toml` as the doctor checks read it: the file through the app port, then the strict reader.

import { resolveConfig } from './config.js'
import type { ConfigResult } from './config.js'
import type { AppPorts } from './ports.js'

/** The strict reader's answer for the file; null when there is no file to read (missing, unreadable, or not text). */
export async function readResolvedConfig(
  app: Pick<AppPorts, 'readConfig' | 'systemTimeZone'>,
): Promise<ConfigResult | null> {
  const file = await app.readConfig()
  return file.kind === 'text' ? resolveConfig(file.text, app.systemTimeZone()) : null
}
