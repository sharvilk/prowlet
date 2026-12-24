// How the lookup tool server is started: the Node that runs PRowlet now, on its own `prowlet` program.

import { fileURLToPath } from 'node:url'

import { LOOKUP_COMMAND } from '../core/lookups.js'
import type { LookupProgram } from '../core/lookups.js'

export function lookupProgram(
  node: string = process.execPath,
  cli: string = fileURLToPath(new URL('../../bin/prowlet.mjs', import.meta.url)),
): LookupProgram {
  return { file: node, args: [cli, LOOKUP_COMMAND] }
}
