#!/usr/bin/env node
// The installed `prowlet` command: everything is in dist/ (built from src/). The Node check comes
// first and dist/ is imported only after it, so an old Node gets one plain line, not a stack trace.
import { requireNode } from './node-version.mjs'

requireNode(process.versions.node)

const { run } = await import('../dist/index.js')
process.exitCode = await run(process.argv.slice(2))
