// The `prowlet` program as a test starts it, for the lookup tool server: the built command line on these arguments.

import { run } from '../src/index.js'

process.exitCode = await run(process.argv.slice(2))
