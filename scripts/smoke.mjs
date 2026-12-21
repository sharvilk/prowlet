// Runs the built `prowlet` bin as a person would: the help lists the commands, a built command works
// against an empty state folder (never the real one), and a command that is not built yet answers on
// stderr with a non-zero exit, and the setup commands and `doctor` refuse a bad command line. Run by `pnpm build` after it compiles.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const bin = fileURLToPath(new URL('../bin/prowlet.mjs', import.meta.url))
// Every child gets its own absolute state folder, so an inherited PROWLET_HOME (a relative one is
// refused, any other would be used) can neither fail the smoke nor touch the real folder.
const state = mkdtempSync(join(tmpdir(), 'prowlet-smoke-'))
process.on('exit', () => rmSync(state, { recursive: true, force: true }))
const env = { ...process.env, PROWLET_HOME: state }
const run = (...args) => spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8', env })

const fail = (message) => {
  console.error(`smoke: ${message}`)
  process.exit(1)
}

const help = run('--help')
if (help.status !== 0) fail(`--help exited ${help.status}`)
for (const name of [
  'init',
  'start',
  'service',
  'run',
  'status',
  'open',
  'queue',
  'review',
  'doctor',
]) {
  if (!help.stdout.includes(`prowlet ${name}`)) fail(`--help does not list '${name}'`)
}

// With no account pinned a stateful command refuses; with one it works against the empty state folder.
const refused = run('status')
if (
  refused.status !== 1 ||
  !refused.stderr.includes('config.toml does not say which GitHub account PRowlet acts as')
) {
  fail(`status without an account exited ${refused.status}, not 1 with the account sentence`)
}
writeFileSync(join(state, 'config.toml'), '[github]\naccount = "octo-owner"\n')
const built = run('status')
if (built.status !== 0) fail(`status exited ${built.status}`)
if (!built.stdout.includes('prowlet status')) fail('status did not print its screen')

// The built package carries the window's page: the service reads exactly these files from dist/window.
const dist = fileURLToPath(new URL('../dist/', import.meta.url))
const windowModule = await import(pathToFileURL(`${dist}ports/window.js`).href)
const pages = await windowModule
  .readPageFiles(`${dist}window`)
  .catch((error) => fail(`the window page is missing from dist: ${error.message}`))
if (!pages['index.html'].includes('<script type="module" src="/app.js"></script>'))
  fail('dist/window/index.html is not the page')
if (windowModule.DEFAULT_PAGE_FOLDER !== `${dist}window/`)
  fail('the service looks for its page somewhere other than dist/window')
// ... and the menu bar's pictures: one per icon state at each size the applet can ask for.
const tiles = await import(pathToFileURL(`${dist}ports/menubar.js`).href)
if (tiles.DEFAULT_TILES_FOLDER !== `${dist}menubar-tiles/`)
  fail('the menu bar looks for its pictures somewhere other than dist/menubar-tiles')
for (const name of ['idle', 'needs', 'needs-9plus', 'reviewing', 'paused', 'problem']) {
  for (const size of [16, 18, 22, 32, 36, 44]) {
    if (!existsSync(`${dist}menubar-tiles/${name}-${size}.png`))
      fail(`dist/menubar-tiles/${name}-${size}.png is missing`)
  }
}
const open = run('open', '--bogus')
if (open.status !== 2 || !open.stderr.includes('usage: prowlet open [--print]'))
  fail('open --bogus did not print its usage')

// A usage error ends the setup commands and doctor before any program is started or any file is written.
const home = mkdtempSync(join(tmpdir(), 'prowlet-smoke-home-'))
// `fail` ends the process at once, which skips the finally below; the folder goes on exit either way.
process.on('exit', () => rmSync(home, { recursive: true, force: true }))
try {
  const env = { ...process.env, HOME: home, PROWLET_HOME: join(home, 'state') }
  for (const args of [
    ['init', '--bogus'],
    ['service', 'install', 'extra'],
    ['doctor', '--bogus'],
  ]) {
    const bad = spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8', env })
    if (bad.status !== 2) fail(`${args.join(' ')} exited ${bad.status}, not 2`)
    if (!bad.stderr.includes('usage: prowlet')) fail(`${args.join(' ')} did not print its usage`)
  }
} finally {
  rmSync(home, { recursive: true, force: true })
}

const unbuilt = run('replies')
if (unbuilt.status === 0) fail('an unbuilt command exited 0')
if (!unbuilt.stderr.includes('not built yet')) fail('an unbuilt command did not say so')

const unknown = run('nope')
if (unknown.status !== 2) fail(`an unknown command exited ${unknown.status}, not 2`)

console.log('smoke: ok')
