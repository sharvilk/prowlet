import { mkdir, mkdtemp, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { nodeProcesses } from '../src/ports/process.js'

const GENERATOR = resolve(process.cwd(), 'scripts/probes/p1/make-hostile-repo.sh')
// No HOME is passed, so the user's global git config is already unread; the system config is skipped too, because
// CI images may set a Git LFS filter there that would turn the fixture's own commits into pointer files.
const ENV = { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1' }

export async function git(cwd: string, ...args: string[]): Promise<string> {
  const ran = await nodeProcesses.run('git', args, { cwd, env: ENV, timeoutMs: 30_000 })
  if (ran.exit.code !== 0) throw new Error(`git ${args.join(' ')}: ${ran.stderr}`)
  return ran.stdout.trim()
}

export async function scratch(): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), 'prowlet-test-')))
}

/** Builds the probe's hostile repository with its generator; returns the repository, markers and head commit. */
export async function hostileRepo(
  parent: string,
): Promise<{ repo: string; markers: string; decoy: string; head: string }> {
  await mkdir(parent, { recursive: true })
  const repo = join(parent, 'repo')
  const markers = join(parent, 'markers')
  const decoy = join(parent, 'decoy.txt')
  const ran = await nodeProcesses.run('sh', [GENERATOR, repo, markers, decoy], {
    cwd: parent,
    env: ENV,
    timeoutMs: 30_000,
  })
  if (ran.exit.code !== 0) throw new Error(`generator failed: ${ran.stderr}`)
  return { repo, markers, decoy, head: await git(repo, 'rev-parse', 'HEAD') }
}
