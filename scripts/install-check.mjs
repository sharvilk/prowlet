// The offline install check: packs the staged package, installs the tarball into a scratch prefix
// the way `npm i -g` would, and runs the installed command. Nothing touches the network, the
// registry, the real home folder, launchctl, `gh` or `claude`: npm gets a scratch cache and a scratch
// HOME (so it reads no real .npmrc), and PRowlet gets a scratch PROWLET_HOME.
//
//   pnpm build && node scripts/install-check.mjs            exit 0 and "install-check: ok", or 1 with the failing step
//
//   dist/ ─► stage (gate) ─► npm pack ─► prowlet-<version>.tgz ─► npm install -g --prefix <scratch> --offline
//        ─► <scratch>/bin/prowlet --version | --help  ─► the service file's program path points into the prefix
//
// The service file is built by the installed dist's own `buildPlan` with the installed command's real
// path and fake program lookups; nothing is written or started. It proves the installed files agree
// with each other (the bin's real path is under the prefix, dist/index.js derives the service's program
// path from `../bin/prowlet.mjs` next to itself); it does not run `prowlet service install`, which would
// call launchctl.
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { stage } from './stage-package.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const scratch = mkdtempSync(join(tmpdir(), 'prowlet-install-check-'))
const fail = (message) => {
  console.error(`install-check: ${message}`)
  rmSync(scratch, { recursive: true, force: true })
  process.exit(1)
}
const say = (message) => console.log(`install-check: ${message}`)

const home = join(scratch, 'home')
const prefix = join(scratch, 'prefix')
const cache = join(scratch, 'cache')
const packed = join(scratch, 'packed')
for (const folder of [home, prefix, cache, packed]) mkdirSync(folder)
const env = {
  PATH: process.env.PATH,
  HOME: home,
  PROWLET_HOME: join(home, 'state'),
  npm_config_cache: cache,
  npm_config_update_notifier: 'false',
  npm_config_audit: 'false',
  npm_config_fund: 'false',
}
const run = (file, args, options = {}) =>
  execFileSync(file, args, { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'], ...options })

try {
  if (!existsSync(join(root, 'dist'))) fail('dist/ does not exist; run pnpm build first')

  const problems = stage({ out: join(scratch, 'stage'), dist: join(root, 'dist'), env })
  if (problems.length > 0) fail(`the staged package fails the gate:\n${problems.join('\n')}`)
  say('staged package passes the tarball gate')

  const manifest = JSON.parse(readFileSync(join(scratch, 'stage', 'package.json'), 'utf8'))
  if (manifest.dependencies !== undefined && Object.keys(manifest.dependencies).length > 0) {
    fail('the package has runtime dependencies, so an offline install is not a fair test')
  }
  say(`no runtime dependencies (version ${manifest.version})`)

  run('npm', [
    'pack',
    join(scratch, 'stage'),
    '--pack-destination',
    packed,
    '--ignore-scripts',
    '--offline',
  ])
  const [tarball] = readdirSync(packed)
  if (tarball === undefined) fail('npm pack wrote no tarball')
  say(`packed ${tarball}`)

  run('npm', [
    'install',
    '-g',
    '--prefix',
    prefix,
    join(packed, tarball),
    '--offline',
    '--ignore-scripts',
  ])
  const bin = join(prefix, 'bin', 'prowlet')
  if (!existsSync(bin)) fail(`npm installed no ${bin}`)
  say(`installed offline into ${prefix}`)

  const version = run(bin, ['--version']).trim()
  if (version !== manifest.version)
    fail(`--version printed '${version}', not '${manifest.version}'`)
  say(`prowlet --version -> ${version}`)

  const help = run(bin, ['--help'])
  for (const name of ['init', 'doctor', 'service', 'status']) {
    if (!help.includes(`prowlet ${name}`)) fail(`--help does not list ${name}`)
  }
  say(`prowlet --help -> ${help.split('\n').length} lines, lists init, doctor, service, status`)

  const installed = join(prefix, 'lib', 'node_modules', 'prowlet')
  const cliPath = realpathSync(bin)
  if (cliPath !== realpathSync(join(installed, 'bin', 'prowlet.mjs')))
    fail(`the bin resolves to ${cliPath}`)
  if (!cliPath.startsWith(`${realpathSync(prefix)}/`)) fail(`${cliPath} is outside the prefix`)
  const entry = readFileSync(join(installed, 'dist', 'index.js'), 'utf8')
  if (!entry.includes("new URL('../bin/prowlet.mjs', import.meta.url)")) {
    fail("dist/index.js no longer derives the program path from '../bin/prowlet.mjs'")
  }

  const service = await import(pathToFileURL(join(installed, 'dist', 'core', 'service.js')).href)
  const ports = {
    setup: {
      platform: 'darwin',
      uid: 501,
      user: 'scratch',
      home,
      env: { PATH: '/usr/bin:/bin' },
      nodePath: process.execPath,
      cliPath,
      programs: { find: (name) => Promise.resolve(`/usr/bin/${name}`) },
    },
    app: { paths: { log: join(home, 'state', 'prowlet.log') } },
  }
  const built = await service.buildPlan(ports, 'launchd')
  if (!built.ok) fail(`buildPlan refused: ${built.reason}`)
  const program = `<string>${cliPath}</string>`
  if (!built.plan.contents.includes(program))
    fail('the service file does not run the installed bin')
  say(
    `service file would run: ${process.execPath} ${cliPath} start (inside ${realpathSync(prefix)}); nothing installed`,
  )
  say('ok')
} catch (error) {
  fail(`${error.message}${error.stderr ? `\n${error.stderr}` : ''}`)
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
