// The CI and release workflows, read as text. ci.yml runs on GitHub-hosted runners only (a pull request from a fork
// must never run on a machine of ours) and covers Node 22 and 24 on Linux; macos.yml covers Node 24 on macOS. release.yml is
// split so that the job that can publish runs nothing from the repository and the job that runs the repository's
// code can publish nothing; the checks below pin that split, because it is a safety property and nothing else
// notices when an edit moves a step into the wrong job.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'

import { nodeProcesses } from '../../src/ports/process.js'

const ROOT = join(import.meta.dirname, '..', '..', '..')
const WORKFLOWS = join(ROOT, '.github', 'workflows')
const read = (name: string): string => readFileSync(join(WORKFLOWS, name), 'utf8')
const CI = read('ci.yml')
const RELEASE = read('release.yml')
const PR_TEXT = read('pr-text.yml')
const CODEQL = read('codeql.yml')
const CI_RERUN = read('ci-rerun.yml')
const MACOS = read('macos.yml')
const MACOS_START = read('macos-start.yml')

/** The text of one top-level job, from its key to the next job or the end. */
function job(text: string, key: string): string {
  const start = text.search(new RegExp(`^  ${key}:$`, 'm'))
  assert.ok(start >= 0, `a job named ${key}`)
  const rest = text.slice(start + 1)
  const next = rest.search(/^ {2}[a-z][\w-]*:$/m)
  return next < 0 ? rest : rest.slice(0, next)
}

/** The job keys in file order. */
const jobKeys = (text: string): string[] => {
  const jobs = text.slice(text.search(/^jobs:$/m))
  return [...jobs.matchAll(/^ {2}([a-z][\w-]*):$/gm)].map((m) => m[1] ?? '')
}

/** The `on:` block, up to the next top-level key. */
const triggers = (text: string): string => /^on:\n((?: {2}.*\n|\n)*)/m.exec(text)?.[1] ?? ''

/**
 * Every `permissions:` key written at `indent` spaces in the text, each as its entries: the block under it, read
 * through blank and comment lines until a line that is indented no deeper than the key (YAML keeps reading a block
 * past a blank line), comments dropped; or `inline: <value>` when the value is on the key's own line
 * (`permissions: write-all`).
 */
function permissionBlocks(text: string, indent: number): string[][] {
  const lines = text.split('\n')
  const key = `${' '.repeat(indent)}permissions:`
  const blocks: string[][] = []
  lines.forEach((line, at) => {
    if (!line.startsWith(key)) return
    const inline = line
      .slice(key.length)
      .replace(/\s+#.*$/, '')
      .trim()
    if (inline !== '') {
      blocks.push([`inline: ${inline}`])
      return
    }
    const entries: string[] = []
    for (const next of lines.slice(at + 1)) {
      const bare = next.trim()
      if (bare === '' || bare.startsWith('#')) continue
      if (next.length - next.trimStart().length <= indent) break
      entries.push(bare.replace(/\s+#.*$/, ''))
    }
    blocks.push(entries)
  })
  return blocks
}

/** The entries of a job's own `permissions:` block; [] when it has none. Two blocks are an error. */
const permissions = (jobText: string): string[] => {
  const blocks = permissionBlocks(jobText, 4)
  assert.ok(blocks.length <= 1, 'one permissions key per job')
  return blocks[0] ?? []
}

/** A job that must keep the workflow's permissions has no `permissions:` key of its own, block or inline. */
const hasNoPermissionsKey = (jobText: string, name: string): void =>
  assert.deepEqual(permissionBlocks(jobText, 4), [], `${name} has no permissions key of its own`)

/**
 * The whole top-level `permissions:` block, one entry per line, comments dropped, blank lines skipped. Exactly one
 * block must exist; an inline value (`permissions: read-all`) comes back as `inline: read-all`, so a test that
 * expects exact entries fails on it.
 */
const topPermissions = (text: string): string[] => {
  const blocks = permissionBlocks(text, 0)
  assert.equal(blocks.length, 1, 'one top-level permissions key')
  return blocks[0] ?? []
}

/** Comment lines removed, so a sentence about a step is never read as the step. */
const code = (text: string): string =>
  text
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('#'))
    .join('\n')

describe('ci.yml', () => {
  it('runs on push to main, on pull_request and when started on a branch, nothing else', () => {
    assert.equal(
      triggers(CI).trim(),
      'push:\n    branches: [main]\n  pull_request:\n  workflow_dispatch:',
    )
    assert.doesNotMatch(code(CI), /pull_request_target|workflow_run|schedule:/)
  })

  it('has the Linux build job and the leak scan, on GitHub-hosted runners only; macOS is a workflow of its own', () => {
    assert.deepEqual(jobKeys(CI), ['build-test', 'leak-scan'])
    assert.deepEqual(jobKeys(MACOS), ['build-test-macos', 'again'])
    const linux = job(CI, 'build-test')
    assert.match(linux, /^ {4}name: build & test \(node \$\{\{ matrix\.node \}\}\)$/m)
    assert.match(linux, /^ {4}runs-on: ubuntu-latest$/m)
    assert.match(linux, /^ {8}node: \[22, 24\]$/m)
    const mac = job(MACOS, 'build-test-macos')
    assert.match(mac, /^ {4}name: build & test \(macOS\)$/m)
    assert.match(mac, /^ {4}runs-on: macos-15$/m)
    assert.match(mac, /^ {10}node-version: 24$/m)
    assert.doesNotMatch(CI, /self-hosted|CI_RUNNER|vars\./)
    assert.doesNotMatch(code(CI), /macos/i, "a macOS job here would fail a run in a person's name")
    assert.doesNotMatch(code(MACOS), /macos-latest/, 'macos-latest is often out of capacity')
    for (const [name, text] of [
      ['linux', linux],
      ['macOS', mac],
    ] as const) {
      assert.match(text, /^ {4}timeout-minutes: \d+$/m, name)
      assert.match(text, /persist-credentials: false/, name)
    }
  })

  it('installs with no lifecycle script, in every workflow that installs', () => {
    const installs = [CI, MACOS, RELEASE].flatMap((text) =>
      runScripts(code(text)).filter((line) => /\bpnpm (?:install|i)\b/.test(line)),
    )
    assert.deepEqual(installs, Array(3).fill('pnpm install --frozen-lockfile --ignore-scripts'))
  })

  it('runs the same gate everywhere: lint, format, typecheck, test, build (macOS runs pnpm check)', () => {
    const linux = job(CI, 'build-test')
    for (const step of ['lint', 'format:check', 'typecheck', 'test', 'build']) {
      assert.match(linux, new RegExp(`^ {6}- run: pnpm ${step}$`, 'm'), step)
    }
    assert.match(job(MACOS, 'build-test-macos'), /^ {6}- run: pnpm check$/m)
  })

  it('checks the released changelog sections in the required Linux job, after fetching the tags', () => {
    const linux = job(CI, 'build-test')
    assert.match(
      linux,
      /git fetch --no-tags --depth=1 origin 'refs\/tags\/v\*:refs\/tags\/v\*'\n {10}node scripts\/check-changelog-released\.mjs\n/,
    )
    assert.doesNotMatch(job(CI, 'leak-scan'), /check-changelog-released/)
  })

  it('has read-only permissions, cancels superseded pull request runs and gives every commit on main a run of its own', () => {
    assert.deepEqual(topPermissions(CI), ['contents: read'])
    for (const key of jobKeys(CI)) hasNoPermissionsKey(job(CI, key), key)
    assert.match(
      CI,
      /^concurrency:\n {2}group: \$\{\{ github\.workflow \}\}-\$\{\{ github\.event_name \}\}-\$\{\{ github\.ref == 'refs\/heads\/main' && github\.sha \|\| github\.ref \}\}\n {2}cancel-in-progress: \$\{\{ github\.ref != 'refs\/heads\/main' \}\}$/m,
    )
  })

  it('scans the tracked files for private needles, requiring them on a push, a run started on a branch and a pull request from this repository', () => {
    const scan = job(CI, 'leak-scan')
    assert.match(scan, /^ {4}runs-on: ubuntu-latest$/m)
    assert.match(scan, /^ {4}timeout-minutes: \d+$/m)
    assert.match(scan, /persist-credentials: false/)
    assert.match(scan, /^ {10}LEAK_SCAN_EXTRA: \$\{\{ secrets\.LEAK_SCAN_EXTRA \}\}$/m)
    assert.match(
      scan,
      /^ {10}REQUIRE_NEEDLES: \$\{\{ github\.event_name == 'push' \|\| github\.event_name == 'workflow_dispatch' \|\| \(github\.event\.pull_request\.head\.repo\.full_name == github\.repository && github\.actor != 'dependabot\[bot\]'\) \}\}$/m,
    )
    assert.match(scan, /^ {8}run: node scripts\/leak-scan\.mjs$/m)
    assert.doesNotMatch(
      scan,
      /pnpm|npm /,
      'it installs nothing: one script, no dependencies to run',
    )
  })

  it('has no condition on a job, so a pull request runs all of them', () => {
    for (const key of jobKeys(CI)) assert.doesNotMatch(job(CI, key), /^ {4}if:/m, key)
  })

  it('says in its header where macOS runs', () => {
    assert.match(CI, /macos-start\.yml starts it/)
    assert.match(CI, /ci-rerun\.yml re-runs/)
  })

  it('has no job for the documentation checks, which are not in this repository', () => {
    assert.doesNotMatch(CI, /scripts\/checks|python3/)
  })
})

/** The script lines of every `run:` step: the inline value or the block under `run: |`. */
function runScripts(text: string): string[] {
  const lines = text.split('\n')
  const scripts: string[] = []
  lines.forEach((line, at) => {
    const match = /^(\s*)(?:- )?run:\s*(.*)$/.exec(line)
    if (!match) return
    const indent = (match[1] ?? '').length
    if (match[2] !== '|' && match[2] !== '>') {
      scripts.push(match[2] ?? '')
      return
    }
    for (const next of lines.slice(at + 1)) {
      if (next.trim() !== '' && next.length - next.trimStart().length <= indent) break
      scripts.push(next)
    }
  })
  return scripts
}

describe('ci-rerun.yml', () => {
  it('runs after CI completes and nothing else', () => {
    assert.equal(
      triggers(CI_RERUN).trim(),
      'workflow_run:\n    workflows: [CI]\n    types: [completed]',
    )
    assert.doesNotMatch(triggers(CI_RERUN), /pull_request|workflow_dispatch|schedule:|push:/)
  })

  it('has exactly actions: write at the top, and no permissions key on its one job', () => {
    assert.deepEqual(topPermissions(CI_RERUN), ['actions: write'])
    assert.deepEqual(jobKeys(CI_RERUN), ['rerun'])
    hasNoPermissionsKey(job(CI_RERUN, 'rerun'), 'rerun')
    assert.match(job(CI_RERUN, 'rerun'), /^ {4}runs-on: ubuntu-latest$/m)
    assert.match(job(CI_RERUN, 'rerun'), /^ {4}timeout-minutes: 5$/m)
  })

  it('has no checkout and no action at all: only gh, with the run token', () => {
    assert.doesNotMatch(code(CI_RERUN), /\buses:|actions\/checkout/)
    assert.match(CI_RERUN, /^ {10}GH_TOKEN: \$\{\{ github\.token \}\}$/m)
  })

  it('reads every event value through env, never inside a run script', () => {
    const env = job(CI_RERUN, 'rerun')
    assert.match(env, /^ {10}RUN_ID: \$\{\{ github\.event\.workflow_run\.id \}\}$/m)
    assert.match(env, /^ {10}ATTEMPT: \$\{\{ github\.event\.workflow_run\.run_attempt \}\}$/m)
    assert.match(env, /^ {10}REPO: \$\{\{ github\.repository \}\}$/m)
    const scripts = runScripts(code(CI_RERUN))
    assert.ok(scripts.length > 5, 'control: the run script was found')
    for (const line of scripts)
      assert.doesNotMatch(line, /\$\{\{/, `no expression in a script: ${line}`)
  })

  it('acts only on a failed or cancelled run below attempt 4, so at most 3 re-runs', () => {
    assert.match(
      job(CI_RERUN, 'rerun'),
      /^ {4}if: \$\{\{ \(github\.event\.workflow_run\.conclusion == 'failure' \|\| github\.event\.workflow_run\.conclusion == 'cancelled'\) && github\.event\.workflow_run\.run_attempt < 4 \}\}$/m,
    )
  })

  it('never re-runs a pull request run that a later-created run superseded; a push to main always re-runs', () => {
    const rerun = code(job(CI_RERUN, 'rerun'))
    assert.match(rerun, /^ {10}HEAD_BRANCH: \$\{\{ github\.event\.workflow_run\.head_branch \}\}$/m)
    assert.match(rerun, /^ {10}EVENT: \$\{\{ github\.event\.workflow_run\.event \}\}$/m)
    assert.match(rerun, /^ {10}CREATED: \$\{\{ github\.event\.workflow_run\.created_at \}\}$/m)
    assert.match(rerun, /^ {12}newer=0$/m, 'a push run never counts newer runs')
    assert.match(rerun, /if \[ "\$EVENT" = pull_request \]; then/)
    assert.match(
      rerun,
      /grep -qE '\^\[0-9\]\{4\}-\[0-9\]\{2\}-\[0-9\]\{2\}T\[0-9\]\{2\}:\[0-9\]\{2\}:\[0-9\]\{2\}Z\$'; then\n[^\n]*not re-running"\n\s+exit 1/,
      'a created_at that is not a plain UTC time stops before it reaches the jq program',
    )
    assert.match(
      rerun,
      /actions\/workflows\/ci\.yml\/runs" -f branch="\$HEAD_BRANCH" -f event="\$EVENT" -f per_page=20/,
    )
    assert.match(
      rerun,
      /--jq "\[\.workflow_runs\[\] \| select\(\.created_at > \\"\$CREATED\\"\)\] \| length"/,
      'only a run created after this one counts, never the first listed run as such',
    )
    assert.doesNotMatch(
      rerun,
      /workflow_runs\[0\]/,
      'the first listed run is not taken as the newest',
    )
    assert.match(
      rerun,
      /if \[ "\$newer" -gt 0 \]; then\n\s+echo "[^\n]*newer run\(s\) for this branch, not re-running"/,
    )
    assert.ok(rerun.indexOf('newer run(s) for this branch') < rerun.indexOf('gh run rerun'))
  })

  it('re-runs only when every failed or cancelled job never started: no steps, or no runner', () => {
    const rerun = code(job(CI_RERUN, 'rerun'))
    assert.match(rerun, /actions\/runs\/\$RUN_ID\/attempts\/\$ATTEMPT\/jobs/)
    assert.match(rerun, /\(\(\.steps \| length\) > 0 or \(\.runner_id \/\/ 0\) != 0\)\)\]/)
    assert.match(rerun, /elif \[ "\$started" -gt 0 \]; then/)
    const reruns = rerun.split('\n').filter((line) => /gh run rerun/.test(line))
    assert.equal(reruns.length, 1, 'one re-run command')
    assert.match(reruns[0] ?? '', /gh run rerun "\$RUN_ID" --failed --repo "\$REPO" 2>&1/)
  })

  describe('the script itself, with a stand-in gh', () => {
    /** The `run:` block, without its YAML indent. */
    const script = CI_RERUN.slice(CI_RERUN.indexOf('        run: |\n') + '        run: |\n'.length)
      .split('\n')
      .map((line) => line.slice(10))
      .join('\n')
    const never = '{"jobs":[{"conclusion":"failure","steps":[],"runner_id":0}]}'

    /** Runs the script; `rerun` is what the stand-in answers to a re-run, `now` the run's attempt and status after it. */
    async function ran(over: { jobs?: string; rerun: string; now: string }) {
      const dir = mkdtempSync(join(tmpdir(), 'prowlet-ci-rerun-'))
      try {
        const gh = [
          '#!/bin/bash',
          'case "$*" in',
          `  *"/attempts/"*) echo '${over.jobs ?? never}';;`,
          `  "run rerun "*) echo asked >> "$RUNNER_TEMP/asked"; ${over.rerun};;`,
          `  "api repos/acme/api/actions/runs/7 "*) echo '${over.now}';;`,
          '  *) echo "unexpected: $*" >&2; exit 9;;',
          'esac',
        ].join('\n')
        writeFileSync(join(dir, 'gh'), gh, { mode: 0o755 })
        const result = await nodeProcesses.run('/bin/bash', ['-e', '-c', script], {
          cwd: dir,
          env: {
            PATH: `${dir}:${process.env['PATH'] ?? ''}`,
            RUNNER_TEMP: dir,
            REPO: 'acme/api',
            RUN_ID: '7',
            ATTEMPT: '2',
            EVENT: 'push',
            HEAD_BRANCH: 'main',
            CREATED: '2026-01-01T00:00:00Z',
          },
          timeoutMs: 20_000,
        })
        const code = 'code' in result.exit ? result.exit.code : null
        return { ...result, code, asked: readdirSync(dir).includes('asked') }
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }
    const refusal = 'echo "run 7 cannot be rerun; This workflow is already running" >&2; exit 1'

    it('re-runs a job that never started and succeeds', async () => {
      const r = await ran({ rerun: 'exit 0', now: '3 queued' })
      assert.equal(r.code, 0, r.stderr)
      assert.equal(r.asked, true)
    })

    it('succeeds when someone re-ran the run first: queued, running, or already over again', async () => {
      for (const now of ['3 queued', '3 in_progress', '3 completed', '2 in_progress']) {
        const r = await ran({ rerun: refusal, now })
        assert.equal(r.code, 0, `${now}: ${r.stdout}${r.stderr}`)
        assert.match(r.stdout, /already re-run by someone else/, now)
      }
    })

    it('fails, with what GitHub said, when the re-run was refused and nothing runs', async () => {
      const r = await ran({ rerun: refusal, now: '2 completed' })
      assert.equal(r.code, 1)
      assert.match(r.stdout, /cannot be rerun/)
    })

    it('leaves a job that ran a step alone', async () => {
      const jobs = '{"jobs":[{"conclusion":"failure","steps":[{"name":"test"}],"runner_id":4}]}'
      const r = await ran({ jobs, rerun: 'exit 0', now: '3 queued' })
      assert.equal(r.code, 0, r.stderr)
      assert.equal(r.asked, false)
    })
  })
})

describe('macos.yml and macos-start.yml', () => {
  it('macOS is started by hand or by the robot, never by a push or a pull request', () => {
    assert.match(triggers(MACOS).trim(), /^workflow_dispatch:\n {4}inputs:\n {6}try:\n/)
    assert.doesNotMatch(code(triggers(MACOS)), /push|pull_request|schedule|workflow_run/)
    assert.match(MACOS, /^ {8}default: '1'$/m, 'the first try needs no input')
    assert.match(MACOS, /release\.yml refuses a tag/)
  })

  it('starts itself again with gh alone, only after the macOS job did not succeed', () => {
    const again = job(MACOS, 'again')
    assert.match(again, /^ {4}needs: build-test-macos$/m)
    assert.match(
      again,
      /^ {4}if: \$\{\{ always\(\) && needs\.build-test-macos\.result != 'success' \}\}$/m,
    )
    assert.match(again, /^ {4}runs-on: ubuntu-latest$/m)
    assert.match(
      again,
      /^ {4}permissions:\n {6}actions: write\n {6}checks: read\n {6}contents: read\n {4}steps:$/m,
    )
    assert.doesNotMatch(again, /\buses:|secrets\./)
    assert.match(again, /^ {10}GH_TOKEN: \$\{\{ github\.token \}\}$/m, 'the robot starts it')
    const scripts = runScripts(code(again))
    assert.ok(scripts.length > 5, 'control: the run script was found')
    for (const line of scripts) assert.doesNotMatch(line, /\$\{\{/, line)
    assert.doesNotMatch(job(MACOS, 'build-test-macos'), /permissions:/)
  })

  describe('the script that starts it again, with a stand-in gh', () => {
    const again = job(MACOS, 'again')
    const script = again
      .slice(again.indexOf('        run: |\n') + '        run: |\n'.length)
      .split('\n')
      .map((line) => line.slice(10))
      .join('\n')
    // what GitHub wrote on a job it had no Mac for, and on one a person stopped
    const STARVED =
      'The job was not acquired by Runner of type hosted even after multiple attempts\nDue to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times.'

    /** Runs the script; `said` is what GitHub wrote on the job, `tip` the commit the branch is on now. */
    async function ran(over: { said?: string; tip?: string; at?: string; reads?: string }) {
      const dir = mkdtempSync(join(tmpdir(), 'prowlet-macos-again-'))
      try {
        const reads = over.reads ?? 'true'
        const gh = [
          '#!/bin/bash',
          'case "$*" in',
          `  "api repos/acme/api/actions/runs/7/attempts/1/jobs?per_page=100 --jq "*) ${reads} && echo 70;;`,
          `  "api repos/acme/api/check-runs/70/annotations --jq "*) cat "$RUNNER_TEMP/said";;`,
          `  "api repos/acme/api/commits/main --jq .sha") echo ${over.tip ?? 'aaa'};;`,
          '  "workflow run macos.yml --repo acme/api --ref main -f "*) echo "$*" >> "$RUNNER_TEMP/asked";;',
          '  *) echo "unexpected: $*" >&2; exit 9;;',
          'esac',
        ].join('\n')
        writeFileSync(join(dir, 'gh'), gh, { mode: 0o755 })
        writeFileSync(join(dir, 'said'), over.said ?? STARVED)
        const result = await nodeProcesses.run('/bin/bash', ['-e', '-c', script], {
          cwd: dir,
          env: {
            PATH: `${dir}:${process.env['PATH'] ?? ''}`,
            RUNNER_TEMP: dir,
            REPO: 'acme/api',
            RUN_ID: '7',
            ATTEMPT: '1',
            REF: 'main',
            HEAD_SHA: 'aaa',
            TRY: over.at ?? '1',
            RETRY_SECONDS: '0',
          },
          timeoutMs: 20_000,
        })
        const asked = readdirSync(dir).includes('asked')
          ? readFileSync(join(dir, 'asked'), 'utf8').trim().split('\n')
          : []
        return { ...result, code: 'code' in result.exit ? result.exit.code : null, asked }
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }

    it('starts the next try when GitHub says no Mac was free', async () => {
      const r = await ran({ at: '3' })
      assert.equal(r.code, 0, r.stderr)
      assert.deepEqual(r.asked, ['workflow run macos.yml --repo acme/api --ref main -f try=4'])
    })

    it('starts nothing after a real failure, or a job a person stopped', async () => {
      for (const said of ['Process completed with exit code 1.', 'The run was canceled by @x.']) {
        const r = await ran({ said })
        assert.deepEqual([r.code, r.asked], [0, []], said)
      }
    })

    it('starts nothing when the branch has moved on, whose own run starts macOS', async () => {
      const r = await ran({ tip: 'bbb' })
      assert.deepEqual([r.code, r.asked], [0, []])
      assert.match(r.stdout, /main moved on from aaa to bbb/)
    })

    it('stops after twelve tries, and says how to start it by hand', async () => {
      assert.equal((await ran({ at: '11' })).asked.length, 1)
      const r = await ran({ at: '12' })
      assert.deepEqual([r.code, r.asked], [0, []])
      assert.match(r.stdout, /gh workflow run macos\.yml --ref main/)
    })

    it('fails when GitHub cannot be read three times, and on a try that is no number', async () => {
      const unread = await ran({ reads: 'false' })
      assert.deepEqual([unread.code, unread.asked], [1, []])
      const silent = await ran({ said: '' })
      assert.deepEqual([silent.code, silent.asked], [1, []], 'a job that did not succeed has words')
      const odd = await ran({ at: '1; echo x' })
      assert.deepEqual([odd.code, odd.asked], [1, []])
    })
  })

  it('starts it only after CI passed on a push to main, with gh alone and the run token', () => {
    assert.equal(
      triggers(MACOS_START).trim(),
      'workflow_run:\n    workflows: [CI]\n    types: [completed]',
    )
    const start = job(MACOS_START, 'start')
    assert.deepEqual(jobKeys(MACOS_START), ['start'])
    assert.match(
      start,
      /^ {4}if: \$\{\{ github\.event\.workflow_run\.conclusion == 'success' && github\.event\.workflow_run\.event == 'push' && github\.event\.workflow_run\.head_branch == 'main' \}\}$/m,
    )
    assert.doesNotMatch(code(MACOS_START), /\buses:|actions\/checkout|secrets\./)
    assert.match(start, /^ {10}GH_TOKEN: \$\{\{ github\.token \}\}$/m, 'the robot starts it')
    const scripts = runScripts(code(MACOS_START))
    assert.ok(scripts.length > 5, 'control: the run script was found')
    for (const line of scripts) assert.doesNotMatch(line, /\$\{\{/, line)
  })

  describe('the start script itself, with a stand-in gh', () => {
    const script = MACOS_START.slice(
      MACOS_START.indexOf('        run: |\n') + '        run: |\n'.length,
    )
      .split('\n')
      .map((line) => line.slice(10))
      .join('\n')

    /** Runs the script; `tip` answers "what is main now", `start` what the stand-in does when asked to start macOS. */
    async function ran(over: { tip: string; start: string }) {
      const dir = mkdtempSync(join(tmpdir(), 'prowlet-macos-start-'))
      try {
        const gh = [
          '#!/bin/bash',
          'case "$*" in',
          `  "api repos/acme/api/commits/main --jq .sha") ${over.tip};;`,
          `  "workflow run macos.yml --repo acme/api --ref main") echo x >> "$RUNNER_TEMP/asked"; ${over.start};;`,
          '  *) echo "unexpected: $*" >&2; exit 9;;',
          'esac',
        ].join('\n')
        writeFileSync(join(dir, 'gh'), gh, { mode: 0o755 })
        const result = await nodeProcesses.run('/bin/bash', ['-e', '-c', script], {
          cwd: dir,
          env: {
            PATH: `${dir}:${process.env['PATH'] ?? ''}`,
            RUNNER_TEMP: dir,
            REPO: 'acme/api',
            HEAD_SHA: 'aaa',
            RETRY_SECONDS: '0',
          },
          timeoutMs: 20_000,
        })
        const asked = readdirSync(dir).includes('asked')
          ? readFileSync(join(dir, 'asked'), 'utf8').trim().split('\n').length
          : 0
        return { ...result, code: 'code' in result.exit ? result.exit.code : null, asked }
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }

    it('starts macOS once when the commit is still the tip of main', async () => {
      const r = await ran({ tip: 'echo aaa', start: 'exit 0' })
      assert.equal(r.code, 0, r.stderr)
      assert.equal(r.asked, 1)
    })

    it('starts nothing, and succeeds, when main has moved on', async () => {
      const r = await ran({ tip: 'echo bbb', start: 'exit 0' })
      assert.equal(r.code, 0, r.stderr)
      assert.equal(r.asked, 0)
      assert.match(r.stdout, /main moved on from aaa to bbb/)
    })

    it('tries three times, then fails, when GitHub refuses or cannot be read', async () => {
      const refused = await ran({ tip: 'echo aaa', start: 'exit 1' })
      assert.equal(refused.code, 1)
      assert.equal(refused.asked, 3)
      const unread = await ran({ tip: 'exit 1', start: 'exit 0' })
      assert.equal(unread.code, 1)
      assert.equal(unread.asked, 0)
    })

    it('succeeds when the second try works', async () => {
      const r = await ran({
        tip: 'echo aaa',
        start: '[ "$(wc -l < "$RUNNER_TEMP/asked")" -ge 2 ]',
      })
      assert.equal(r.code, 0, r.stderr)
      assert.equal(r.asked, 2)
    })
  })
})

describe('try-start.yml', () => {
  const TRY_START = read('try-start.yml')
  const script = TRY_START.slice(TRY_START.indexOf('        run: |\n') + '        run: |\n'.length)
    .split('\n')
    .map((line) => line.slice(10))
    .join('\n')

  it('starts CI on a push to a trial branch only, with gh alone, the run token and actions: write', () => {
    assert.equal(triggers(TRY_START).trim(), "push:\n    branches: ['try/**']")
    assert.deepEqual(topPermissions(TRY_START), ['actions: write'])
    assert.deepEqual(jobKeys(TRY_START), ['start'])
    hasNoPermissionsKey(job(TRY_START, 'start'), 'start')
    assert.doesNotMatch(code(TRY_START), /\buses:|actions\/checkout|secrets\./)
    assert.match(TRY_START, /^ {10}GH_TOKEN: \$\{\{ github\.token \}\}$/m, 'the robot starts it')
    assert.match(TRY_START, /^ {10}BRANCH: \$\{\{ github\.ref_name \}\}$/m)
    const scripts = runScripts(code(TRY_START))
    assert.ok(scripts.length > 5, 'control: the run script was found')
    for (const line of scripts) assert.doesNotMatch(line, /\$\{\{/, line)
    assert.match(script, /gh workflow run ci\.yml --repo "\$REPO" --ref "\$BRANCH"/)
  })

  it('does nothing when the push deleted the trial branch', () => {
    assert.match(job(TRY_START, 'start'), /^ {4}if: \$\{\{ github\.event\.deleted != true \}\}$/m)
  })

  it('cannot start the Mac check: that waits for CI from a push to main, and nothing else reacts to try/**', () => {
    assert.match(
      job(MACOS_START, 'start'),
      /workflow_run\.event == 'push' && .*head_branch == 'main'/,
    )
    const others = readdirSync(WORKFLOWS).filter((name) => name !== 'try-start.yml')
    for (const name of others) {
      const on = triggers(read(name))
      assert.doesNotMatch(on, /try\//, name)
      if (/^ {2}push:/m.test(on))
        assert.match(on, /^ {2}push:\n {4}(branches: \[main\]|tags: \['v\*\.\*\.\*'\])$/m, name)
    }
  })

  describe('the script itself, with a stand-in gh', () => {
    /** Runs the script; `start` is what the stand-in does when asked to start CI. */
    async function ran(branch: string, start: string, there: boolean | 'unreadable' = true) {
      const dir = mkdtempSync(join(tmpdir(), 'prowlet-try-start-'))
      try {
        const gh = `#!/bin/bash\nprintf '%s\\n' "$*" >> "$RUNNER_TEMP/asked"\n${start}\n`
        writeFileSync(join(dir, 'gh'), gh, { mode: 0o755 })
        // a bare repository stands for the one on GitHub the step asks whether the branch is still there
        const origin = join(dir, 'origin.git')
        const git = async (...args: string[]) => {
          const done = await nodeProcesses.run('git', args, {
            cwd: dir,
            env: { PATH: process.env['PATH'] ?? '', HOME: dir, GIT_CONFIG_NOSYSTEM: '1' },
            timeoutMs: 20_000,
          })
          assert.equal(done.exit.code, 0, done.stderr)
          return done.stdout.trim()
        }
        await git('init', '-q', '--bare', '-b', 'main', 'origin.git')
        if (there === 'unreadable') rmSync(origin, { recursive: true })
        else if (there) {
          const tree = await git('-C', origin, 'write-tree')
          const commit = await git(
            ...['-C', origin, '-c', 'user.name=a', '-c', 'user.email=a@example.invalid'],
            ...['commit-tree', '-m', 'one', tree],
          )
          await git('-C', origin, 'update-ref', `refs/heads/${branch}`, commit)
        }
        const result = await nodeProcesses.run('/bin/bash', ['-e', '-c', script], {
          cwd: dir,
          env: {
            PATH: `${dir}:${process.env['PATH'] ?? ''}`,
            RUNNER_TEMP: dir,
            REPO: 'acme/api',
            BRANCH: branch,
            RETRY_SECONDS: '0',
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_CONFIG_COUNT: '1',
            GIT_CONFIG_KEY_0: `url.${origin}.insteadOf`,
            GIT_CONFIG_VALUE_0: 'https://github.com/acme/api.git',
          },
          timeoutMs: 20_000,
        })
        const asked = readFileSync(join(dir, 'asked'), 'utf8').trim().split('\n')
        const left = readdirSync(dir)
          .filter((name) => name !== 'origin.git')
          .sort()
        return { code: result.exit.code, asked, left, out: result.stdout }
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }

    it('starts ci.yml on the branch once, whatever its name holds', async () => {
      const branch = 'try/x-$(touch pwned);`id`'
      // no branch can have this name, and the script asks nothing when the start works
      const r = await ran(branch, 'exit 0', false)
      assert.equal(r.code, 0)
      assert.deepEqual(r.asked, [`workflow run ci.yml --repo acme/api --ref ${branch}`])
      assert.deepEqual(r.left, ['asked', 'gh'], 'nothing in the name was run')
    })

    it('tries three times, then fails', async () => {
      const r = await ran('try/x', 'exit 1')
      assert.equal(r.code, 1)
      assert.equal(r.asked.length, 3)
    })

    it('takes a repository it cannot read for no answer, not for a branch that is gone', async () => {
      const r = await ran('try/x', 'exit 1', 'unreadable')
      assert.equal(r.code, 1)
      assert.equal(r.asked.length, 3)
      assert.doesNotMatch(r.out, /no longer exists/)
    })

    it('ends with a notice, not a failure, when the branch is gone already', async () => {
      const r = await ran('try/x', 'exit 1', false)
      assert.equal(r.code, 0)
      assert.equal(r.asked.length, 1)
      assert.match(r.out, /^::notice::try\/x no longer exists/m)
    })
  })
})

describe('release.yml', () => {
  it('runs on a pushed version tag only, with read-only permissions and one run per ref', () => {
    assert.equal(triggers(RELEASE).trim(), "push:\n    tags: ['v*.*.*']")
    assert.doesNotMatch(code(RELEASE), /pull_request|workflow_dispatch|schedule:|branches:/)
    assert.deepEqual(topPermissions(RELEASE), ['contents: read'])
    assert.match(
      RELEASE,
      /^concurrency:\n {2}group: \$\{\{ github\.workflow \}\}-\$\{\{ github\.ref \}\}\n {2}cancel-in-progress: false$/m,
    )
  })

  it('has the jobs ci-gate, release-gate, verify, publish and github-release; publish needs the first three, the release needs publish', () => {
    assert.deepEqual(jobKeys(RELEASE), [
      'ci-gate',
      'release-gate',
      'verify',
      'publish',
      'github-release',
    ])
    assert.doesNotMatch(job(RELEASE, 'release-gate'), /^ {4}needs:/m)
    assert.doesNotMatch(job(RELEASE, 'verify'), /^ {4}needs:/m)
    assert.doesNotMatch(job(RELEASE, 'ci-gate'), /^ {4}needs:/m)
    assert.match(job(RELEASE, 'publish'), /^ {4}needs: \[verify, release-gate, ci-gate\]$/m)
    assert.match(job(RELEASE, 'github-release'), /^ {4}needs: publish$/m)
    for (const key of jobKeys(RELEASE)) {
      assert.match(job(RELEASE, key), /^ {4}runs-on: ubuntu-latest/m, key)
    }
  })

  it('gives the publishing identity to publish alone, behind the release environment', () => {
    for (const key of jobKeys(RELEASE)) {
      const text = job(RELEASE, key)
      const identity = /id-token: write/.test(code(text))
      const environment = /^ {4}environment: release$/m.test(text)
      assert.equal(identity, key === 'publish', `${key}: id-token`)
      assert.equal(environment, key === 'publish', `${key}: environment`)
    }
    assert.deepEqual(permissions(job(RELEASE, 'publish')), ['id-token: write', 'contents: read'])
    hasNoPermissionsKey(job(RELEASE, 'verify'), 'verify')
    assert.equal(
      code(RELEASE).match(/id-token/g)?.length,
      1,
      'the publishing identity is named once in the whole workflow, and that is in publish',
    )
    assert.match(code(job(RELEASE, 'publish')), /id-token: write/)
  })

  it('checks the release environment in a job publish needs, so publish cannot start unless the check passed', () => {
    const gate = job(RELEASE, 'release-gate')
    assert.match(gate, /^ {10}node scripts\/check-release-gate\.mjs > "\$RUNNER_TEMP\/gate\.out"$/m)
    assert.match(
      gate,
      /grep -qx 'release-gate: the "release" environment is configured as expected' "\$RUNNER_TEMP\/gate\.out"/,
      'the step needs the success line, not only an exit code',
    )
    assert.match(gate, /^ {10}RELEASE_GATE_REPO: \$\{\{ github\.repository \}\}$/m)
    assert.match(gate, /^ {10}RELEASE_GATE_OWNER: \$\{\{ github\.repository_owner \}\}$/m)
    assert.doesNotMatch(
      code(gate),
      /\$\{\{[^}]*\}\}.*node scripts|node scripts.*\$\{\{/,
      'values go in through env',
    )
    assert.doesNotMatch(gate, /pnpm|npm |secrets\./, 'it installs nothing and uses no secret')
    assert.doesNotMatch(gate, /^ {4}environment:|id-token|contents: write/m)
    hasNoPermissionsKey(gate, 'release-gate')
    assert.match(gate, /persist-credentials: false/)
    // Nothing may let publish start past a failed or skipped gate.
    assert.doesNotMatch(code(RELEASE), /continue-on-error|\|\| true|always\(\)/)
    for (const key of ['release-gate', 'publish']) {
      assert.doesNotMatch(
        code(job(RELEASE, key)),
        /^\s*(- )?if:/m,
        `${key}: no job or step may be conditional`,
      )
    }
  })

  it('requires a passing run of each of the four CI checks on the tagged commit, in a read-only job publish needs', () => {
    const gate = job(RELEASE, 'ci-gate')
    assert.deepEqual(permissions(gate), ['checks: read', 'contents: read'])
    assert.doesNotMatch(code(gate), /actions\/checkout|\buses:|secrets\.|id-token|write/)
    assert.match(job(RELEASE, 'publish'), /^ {4}needs: \[.*\bci-gate\b.*\]$/m)
    assert.match(gate, /^ {10}SHA: \$\{\{ github\.sha \}\}$/m)
    assert.match(gate, /gh api "repos\/\$REPO\/commits\/\$SHA\/check-runs\?per_page=100"/)
    for (const name of [
      'build & test (node 22)',
      'build & test (node 24)',
      'build & test (macOS)',
      'leak scan (tracked files)',
    ]) {
      assert.ok(gate.includes(`"${name}"`), name)
    }
    assert.match(
      gate,
      /select\(\.name == \$n and \.app\.slug == "github-actions" and \.status == "completed" and \.conclusion != "cancelled"\)\] \| sort_by\(\.completed_at\) \| last/,
    )
    assert.match(gate, /if \[ "\$conclusion" != success \]; then/)
    for (const line of runScripts(code(gate))) assert.doesNotMatch(line, /\$\{\{/, line)
  })

  describe('the gate itself, over the check runs of a commit', () => {
    const script = runScripts(job(RELEASE, 'ci-gate')).join('\n')
    const MAC = 'build & test (macOS)'
    const others = ['build & test (node 22)', 'build & test (node 24)', 'leak scan (tracked files)']

    type CheckRun = { name: string; conclusion: string | null; app: { slug: string } }
    // a real, recorded answer of GitHub for a commit of main, cut to the fields the gate reads and their neighbours
    const REAL = (
      JSON.parse(
        readFileSync(join(ROOT, 'tests', 'fixtures', 'release', 'check-runs.json'), 'utf8'),
      ) as { check_runs: CheckRun[] }
    ).check_runs

    /**
     * The gate's exit code and words when macOS ended as `mac` says, in that order; `answer` replaces the whole list
     * of check runs.
     */
    async function judged(mac: (string | null)[], answer?: unknown[]) {
      const dir = mkdtempSync(join(tmpdir(), 'prowlet-ci-gate-'))
      try {
        const run = (name: string, conclusion: string | null, minute: number) => ({
          name,
          status: conclusion === null ? 'in_progress' : 'completed',
          conclusion,
          completed_at: conclusion === null ? null : `2026-01-01T00:${10 + minute}:00Z`,
          app: { slug: 'github-actions' },
        })
        const check_runs = [
          ...others.map((name) => run(name, 'success', 0)),
          ...mac.map((conclusion, at) => run(MAC, conclusion, at + 1)),
        ]
        writeFileSync(join(dir, 'answer'), JSON.stringify({ check_runs: answer ?? check_runs }))
        writeFileSync(join(dir, 'gh'), '#!/bin/bash\ncat "$RUNNER_TEMP/answer"\n', { mode: 0o755 })
        const result = await nodeProcesses.run('/bin/bash', ['-e', '-c', script], {
          cwd: dir,
          env: {
            PATH: `${dir}:${process.env['PATH'] ?? ''}`,
            RUNNER_TEMP: dir,
            REPO: 'acme/api',
            SHA: 'aaa',
          },
          timeoutMs: 20_000,
        })
        return { code: 'code' in result.exit ? result.exit.code : null, said: result.stdout }
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }

    it('passes when macOS passed, whatever cancelled runs surround it', async () => {
      for (const mac of [
        ['success'],
        ['cancelled', 'success'],
        ['success', 'cancelled'],
        ['success', null],
      ])
        assert.equal((await judged(mac)).code, 0, String(mac))
    })

    it('passes the recorded answer, whose check runs all come from GitHub Actions', async () => {
      const { code: exit, said } = await judged([], REAL)
      assert.equal(exit, 0, said)
      assert.equal(said.match(/: success$/gm)?.length, 4)
    })

    it('counts no check run of another app, whatever its name and however late it passed', async () => {
      // made up: the same names, all passing, posted by an app that is not GitHub Actions
      const forged = REAL.map((run) => ({
        ...run,
        conclusion: 'success',
        completed_at: '2030-01-01T00:00:00Z',
        app: { slug: 'some-other-app' },
      }))
      const alone = await judged([], forged)
      assert.equal(alone.code, 1)
      assert.match(alone.said, /is missing/)
      const failed = REAL.map((run) =>
        run.name === MAC && run.conclusion === 'success' ? { ...run, conclusion: 'failure' } : run,
      )
      const over = await judged([], [...failed, ...forged])
      assert.equal(over.code, 1)
      assert.match(over.said, /macOS\)\\?" is failure/)
    })

    it('refuses when macOS is missing, only cancelled, or failed last', async () => {
      const cases: [(string | null)[], RegExp][] = [
        [[], /is missing/],
        [['cancelled', 'cancelled'], /is missing/],
        [['success', 'failure'], /is failure/],
        [['failure', 'cancelled'], /is failure/],
      ]
      for (const [mac, words] of cases) {
        const { code: exit, said } = await judged(mac)
        assert.equal(exit, 1, String(mac))
        assert.match(said, words, String(mac))
      }
    })
  })

  it('keeps verify from restoring a package cache: it runs the repository code and then packs the release', () => {
    assert.match(job(RELEASE, 'verify'), /^ {10}package-manager-cache: false$/m)
  })

  it('keeps publish free of the repository: no checkout, no install, no repository script', () => {
    const publish = code(job(RELEASE, 'publish'))
    assert.doesNotMatch(
      publish,
      /actions\/checkout|pnpm|node scripts\/|npm (ci|install) (?!-g npm@)/,
    )
    assert.match(publish, /actions\/download-artifact@/)
    assert.match(publish, /sha256sum --check --strict SHA256SUMS/)
    assert.match(publish, /npm install -g npm@\d+\.\d+\.\d+$/m, 'an exact npm, not a range')
    const [, major, minor, patch] = /npm install -g npm@(\d+)\.(\d+)\.(\d+)$/m.exec(publish) ?? []
    const [a, b, c] = [major, minor, patch].map(Number) as [number, number, number]
    assert.ok(
      a > 11 || (a === 11 && (b > 5 || (b === 5 && c >= 1))),
      'trusted publishing needs npm 11.5.1 or later',
    )
  })

  it('reads the tarball manifest and refuses anything but this package at the tag, from this repository', () => {
    const publish = job(RELEASE, 'publish')
    assert.match(publish, /m\.name !== 'prowlet'/)
    assert.match(publish, /m\.private/)
    assert.match(publish, /tag !== `v\$\{m\.version\}`/)
    assert.match(publish, /404 Not Found/, 'the registry probe passes only on a clean 404')
  })

  describe('the manifest check, run as the workflow runs it', () => {
    const publish = job(RELEASE, 'publish')
    const block = /<<'NODE'\n([\s\S]*?)\n {10}NODE\n/.exec(publish)?.[1] ?? ''
    const script = block.replace(/^ {10}/gm, '')
    const EXPECTED = 'octocat/prowlet'
    let dir = ''
    before(() => {
      dir = mkdtempSync(join(tmpdir(), 'prowlet-manifest-check-'))
    })
    after(() => rmSync(dir, { recursive: true, force: true }))

    const run = async (
      env: Record<string, string | undefined>,
      url = `git+https://github.com/${EXPECTED}.git`,
    ): Promise<{ code: number | null; err: string }> => {
      const manifest = join(dir, 'manifest.json')
      writeFileSync(
        manifest,
        JSON.stringify({ name: 'prowlet', version: '1.2.3', repository: { type: 'git', url } }),
      )
      const output = join(dir, 'output')
      writeFileSync(output, '')
      const ran = await nodeProcesses.run(process.execPath, ['-', manifest], {
        cwd: dir,
        env: cleanEnv({
          PATH: process.env.PATH,
          GITHUB_REF_NAME: 'v1.2.3',
          GITHUB_OUTPUT: output,
          ...env,
        }),
        timeoutMs: 30_000,
        stdin: script,
      })
      return { code: ran.exit.code, err: ran.stderr }
    }
    const cleanEnv = (env: Record<string, string | undefined>): Record<string, string> =>
      Object.fromEntries(
        Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined),
      )
    const good = { EXPECTED_REPOSITORY: EXPECTED, GITHUB_REPOSITORY: EXPECTED }

    it('extracts the script it runs, and carries the one repository shape the identity module exports', async () => {
      assert.match(script, /^const fs = require\('node:fs'\)/)
      const { REPOSITORY_SHAPE } = (await import(
        pathToFileURL(join(ROOT, 'scripts', 'release-identity.mjs')).href
      )) as { REPOSITORY_SHAPE: RegExp }
      assert.ok(
        script.includes(`/${REPOSITORY_SHAPE.source}/`),
        'the same expression in both places',
      )
    })

    it('passes when the identity, the running repository and the tarball agree', async () => {
      assert.equal((await run(good)).code, 0)
    })

    it('fails when the workflow runs in another repository than the identity names', async () => {
      const result = await run({ ...good, GITHUB_REPOSITORY: 'someone/else' })
      assert.equal(result.code, 1)
      assert.match(result.err, /runs in someone\/else, not in octocat\/prowlet/)
    })

    it('fails when GITHUB_REPOSITORY is unset or malformed', async () => {
      for (const running of [undefined, '', 'a b', 'a/b/c', 'a//b', '/b']) {
        const result = await run({ ...good, GITHUB_REPOSITORY: running })
        assert.equal(result.code, 1, String(running))
        assert.match(result.err, /GITHUB_REPOSITORY is not owner\/name/)
      }
    })

    it('fails when the identity handed over by verify is unset or malformed', async () => {
      for (const expected of [undefined, '', 'a b', 'a/b/c']) {
        const result = await run({ ...good, EXPECTED_REPOSITORY: expected })
        assert.equal(result.code, 1, String(expected))
        assert.match(result.err, /the release identity is not owner\/name/)
      }
    })

    it('fails when the tarball names another repository, in any form', async () => {
      for (const url of [
        'git+https://github.com/someone/else.git',
        `git+https://github.com/${EXPECTED}`,
        `https://github.com/${EXPECTED}.git`,
        `git+https://github.com/${EXPECTED.toUpperCase()}.git`,
      ]) {
        const result = await run(good, url)
        assert.equal(result.code, 1, url)
        assert.match(result.err, /the tarball repository\.url is not/)
      }
    })
  })

  it('hands the identity to the publish job as a value from verify, not by reading the repository', () => {
    assert.match(
      job(RELEASE, 'verify'),
      /^ {4}outputs:\n(?: {6}.*\n)* {6}repository: \$\{\{ steps\.identity\.outputs\.repository \}\}$/m,
    )
    assert.match(
      job(RELEASE, 'verify'),
      /id: identity\n {8}run: node scripts\/release-identity\.mjs >> "\$GITHUB_OUTPUT"/,
    )
    assert.match(
      job(RELEASE, 'publish'),
      /EXPECTED_REPOSITORY: \$\{\{ needs\.verify\.outputs\.repository \}\}/,
    )
  })

  it('publishes the verified tarball with provenance and an explicit dist-tag, never latest for a suffixed version', () => {
    const publish = job(RELEASE, 'publish')
    const command = code(publish)
      .split('\n')
      .filter((line) => /\bnpm publish\b/.test(line))
    assert.equal(command.length, 1, 'one publish command')
    assert.match(
      command[0] ?? '',
      /^\s+npm publish "\$tarball" --provenance --access public --tag "\$DIST_TAG"$/,
    )
    assert.doesNotMatch(
      code(RELEASE),
      /\bnpm stage\b/,
      'the release publishes directly; nothing waits in npm staging',
    )
    assert.match(
      code(publish),
      /echo "tarball sha256: \$\(sha256sum "\$tarball" \| cut -d ' ' -f 1\)"/,
    )
    assert.doesNotMatch(
      command[0] ?? '',
      /\|/,
      'a pipe would hide the exit code: the shell has no pipefail',
    )
    assert.match(publish, /m\.version\.includes\('-'\) \? 'beta' : 'latest'/)
    assert.match(publish, /a suffixed version must not go to latest/)
    assert.doesNotMatch(code(publish), /NODE_AUTH_TOKEN|NPM_TOKEN/, 'no stored token')
    assert.match(publish, /NPM_CONFIG_PROVENANCE: true/)
  })

  it('moves latest to a beta only while latest is itself a beta, and warns instead of failing a published release', () => {
    const publish = code(job(RELEASE, 'publish'))
    const after = publish.slice(publish.indexOf('npm publish "$tarball"'))
    const tags = after
      .split('\n')
      .filter((line) => /npm dist-tag add/.test(line) && !/::warning::/.test(line))
    assert.equal(tags.length, 1, 'one tag move, after the publish')
    assert.match(tags[0] ?? '', /^\s+if npm dist-tag add "prowlet@\$VERSION" latest; then$/)
    assert.match(
      after,
      /if \[ "\$DIST_TAG" != beta \]; then\n[^\n]*\n\s+exit 0/,
      'a stable version took latest itself',
    )
    assert.match(
      after,
      /current="\$\(npm view prowlet dist-tags\.latest 2>\/dev\/null\)" \|\| current=""/,
    )
    assert.match(after, /\*-\*\) ;;/, 'only a beta latest is replaced')
    assert.match(after, /a beta never replaces it"\n\s+exit 0/, 'a stable latest is left alone')
    const commands = publish.split('\n').filter((line) => !/::warning::/.test(line))
    for (const line of commands) {
      assert.doesNotMatch(
        line,
        /npm dist-tag (rm|add (?!"prowlet@\$VERSION" latest))/,
        `no other tag change: ${line}`,
      )
    }
  })

  it('has verify check the tag, the gate with the needles required, the notes, and hand over one artifact', () => {
    const verify = job(RELEASE, 'verify')
    assert.match(verify, /\$GITHUB_REF_NAME" != "v\$version"/)
    assert.match(verify, /merge-base --is-ancestor "\$GITHUB_SHA" origin\/main/)
    assert.match(verify, /^ {6}- run: pnpm install --frozen-lockfile --ignore-scripts$/m)
    assert.match(verify, /^ {10}LEAK_SCAN_EXTRA: \$\{\{ secrets\.LEAK_SCAN_EXTRA \}\}$/m)
    const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
      scripts: { stage: string }
    }
    const check = verify.search(/^ {8}run: pnpm check$/m)
    const staged = verify.search(/^ {8}run: node scripts\/stage-package\.mjs --require-needles$/m)
    assert.ok(check > 0 && check < staged, 'the full check, then the staging gate')
    assert.equal(
      manifest.scripts.stage,
      'pnpm check && node scripts/stage-package.mjs --require-needles',
      'the two steps are what pnpm stage runs',
    )
    assert.match(
      verify,
      /- name: Scan the tracked files for private needles\n {8}env:\n {10}LEAK_SCAN_EXTRA: \$\{\{ secrets\.LEAK_SCAN_EXTRA \}\}\n {8}run: node scripts\/leak-scan\.mjs --require-needles$/m,
      'the tracked-tree scan runs in the release too, with the needles required',
    )
    assert.match(verify, /npm pack \.stage --ignore-scripts --offline --pack-destination/)
    assert.match(verify, /sha256sum -- "prowlet-\$version\.tgz" > SHA256SUMS/)
    assert.match(verify, /node scripts\/changelog-section\.mjs "\$GITHUB_REF_NAME"/)
    assert.match(verify, /retention-days: 7/)
    assert.doesNotMatch(code(verify), /npm publish/)
  })

  it('gives the secret only to the three scripts that compare with it, each refusing to run without it', () => {
    const steps = code(job(RELEASE, 'verify')).split(/^ {6}- /m)
    const withSecret = steps.filter((step) => step.includes('secrets.LEAK_SCAN_EXTRA'))
    assert.equal(withSecret.length, 3)
    for (const step of withSecret) {
      assert.match(
        step,
        /node scripts\/(leak-scan|stage-package|package-gate)\.mjs --require-needles/,
      )
      assert.doesNotMatch(step, /pnpm|npm /, 'no dev dependency runs with the secret')
    }
  })

  it('hands the tarball hash to publish as a job output, and publish refuses a file that hashes otherwise', () => {
    const verify = job(RELEASE, 'verify')
    assert.match(
      verify,
      /^ {4}outputs:\n {6}tarball_sha256: \$\{\{ steps\.pack\.outputs\.sha256 \}\}$/m,
      'the hash leaves verify as a job output, which does not travel with the artifact',
    )
    assert.match(verify, /^ {8}id: pack$/m)
    assert.match(verify, /echo "sha256=\$\(cut -d ' ' -f 1 SHA256SUMS\)" >> "\$GITHUB_OUTPUT"/)
    const publish = job(RELEASE, 'publish')
    assert.match(
      publish,
      /^ {10}EXPECTED_SHA256: \$\{\{ needs\.verify\.outputs\.tarball_sha256 \}\}$/m,
    )
    assert.match(publish, /grep -qE '\^\[0-9a-f\]\{64\}\$'/, 'an empty or malformed hash fails')
    assert.match(publish, /\[ "\$actual" != "\$EXPECTED_SHA256" \]/)
    assert.match(
      RELEASE,
      /the job output is what ties the published file to the run that scanned it/,
    )
  })

  describe('the publish job checking the downloaded folder', () => {
    const script = runScripts(job(RELEASE, 'publish').split('- uses: actions/setup-node')[0] ?? '')
      .join('\n')
      .replace(/^ {10}/gm, '')
    const TARBALL = 'prowlet-1.2.3-beta.4.tgz'
    const sha = (text: string): string => createHash('sha256').update(text).digest('hex')
    const LINE = `${sha('tarball')}  ${TARBALL}\n`

    /** The check's exit code and words on a folder as verify uploads it, changed by `change`. */
    async function checked(change: (folder: string) => void = () => {}, expected = sha('tarball')) {
      const dir = mkdtempSync(join(tmpdir(), 'prowlet-publish-check-'))
      try {
        const folder = join(dir, 'release')
        mkdirSync(folder)
        writeFileSync(join(folder, TARBALL), 'tarball')
        writeFileSync(join(folder, 'SHA256SUMS'), LINE)
        writeFileSync(join(folder, 'NOTES.md'), 'notes\n')
        change(folder)
        // an older macOS has no sha256sum; the runner of the publish job has
        writeFileSync(
          join(dir, 'sha256sum'),
          '#!/bin/bash\nPATH="$REAL_PATH"\ncommand -v sha256sum >/dev/null && exec sha256sum "$@"\nexec shasum -a 256 "$@"\n',
          { mode: 0o755 },
        )
        const real = process.env['PATH'] ?? ''
        const result = await nodeProcesses.run('/bin/bash', ['-e', '-c', script], {
          cwd: dir,
          env: {
            PATH: `${dir}:${real}`,
            REAL_PATH: real,
            RUNNER_TEMP: dir,
            GITHUB_REF_NAME: 'v1.2.3-beta.4',
            EXPECTED_SHA256: expected,
          },
          timeoutMs: 20_000,
        })
        return { code: 'code' in result.exit ? result.exit.code : null, said: result.stdout }
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }

    it('passes the folder verify uploads', async () => {
      const { code: exit, said } = await checked()
      assert.equal(exit, 0, said)
    })

    it('refuses any other file, a missing one, and a checksum file that lists anything else', async () => {
      const add =
        (name: string, text = 'x') =>
        (folder: string) =>
          writeFileSync(join(folder, name), text)
      const cases: [string, (folder: string) => void][] = [
        ['a stray file', add('extra.txt')],
        ['a hidden file', add('.npmrc')],
        ['a folder', (folder) => mkdirSync(join(folder, 'node_modules'))],
        ['no notes', (folder) => rmSync(join(folder, 'NOTES.md'))],
        [
          'a second file listed and present',
          (folder) => {
            add('.npmrc')(folder)
            add('SHA256SUMS', `${LINE}${sha('x')}  .npmrc\n`)(folder)
          },
        ],
        ['the tarball listed twice', add('SHA256SUMS', LINE + LINE)],
        ['another name listed', add('SHA256SUMS', `${sha('notes\n')}  NOTES.md\n`)],
        [
          'a tarball of another version',
          (folder) => {
            rmSync(join(folder, TARBALL))
            add('prowlet-9.9.9.tgz', 'tarball')(folder)
            add('SHA256SUMS', `${sha('tarball')}  prowlet-9.9.9.tgz\n`)(folder)
          },
        ],
        [
          'a link where the notes were',
          (folder) => {
            rmSync(join(folder, 'NOTES.md'))
            symlinkSync(TARBALL, join(folder, 'NOTES.md'))
          },
        ],
      ]
      for (const [name, change] of cases) {
        const { code: exit, said } = await checked(change)
        assert.equal(exit, 1, name)
        assert.match(said, /not exactly the tarball listed/, name)
      }
    })

    it('refuses a tarball that does not hash to what verify computed', async () => {
      const { code: exit, said } = await checked(undefined, sha('other'))
      assert.equal(exit, 1)
      assert.match(said, /not the one verify scanned/)
    })
  })

  it('runs the package gate on the unpacked tarball in verify, with the needles required, before the artifact is uploaded', () => {
    const verify = job(RELEASE, 'verify')
    const gate = verify.indexOf(
      'tar -xzf "$RUNNER_TEMP/release/prowlet-$version.tgz" -C "$RUNNER_TEMP/unpacked"',
    )
    assert.ok(gate > 0, 'the tarball is unpacked')
    assert.match(
      verify,
      /node scripts\/package-gate\.mjs --require-needles "\$RUNNER_TEMP\/unpacked\/package"/,
    )
    assert.ok(verify.indexOf('id: pack') < gate && gate < verify.indexOf('actions/upload-artifact'))
    assert.match(
      verify.slice(gate - 200, gate),
      /LEAK_SCAN_EXTRA: \$\{\{ secrets\.LEAK_SCAN_EXTRA \}\}/,
      'the step that unpacks it has the needles',
    )
  })

  it('creates the GitHub release in its own job, the only one that can write contents', () => {
    for (const key of jobKeys(RELEASE)) {
      const writes = /contents: write/.test(code(job(RELEASE, key)))
      assert.equal(writes, key === 'github-release', key)
    }
    const release = job(RELEASE, 'github-release')
    assert.deepEqual(permissions(release), ['contents: write'])
    assert.doesNotMatch(code(release), /actions\/checkout/)
    assert.match(release, /gh release create "\$GITHUB_REF_NAME"/)
    assert.match(release, /--verify-tag/)
    assert.match(release, /^\s+flags=\(\)$/m)
    assert.doesNotMatch(
      code(release),
      /--draft/,
      'the package is live when publish ends, so the release is public too',
    )
    assert.match(release, /--prerelease/)
    assert.match(release, /--notes-file "\$RUNNER_TEMP\/release\/NOTES\.md"/)
  })
})

describe('pr-text.yml', () => {
  it('runs on pull_request only, with the edited type, and never on pull_request_target', () => {
    assert.equal(
      triggers(PR_TEXT).trim(),
      'pull_request:\n    types: [opened, edited, synchronize, reopened]',
    )
    assert.doesNotMatch(
      code(PR_TEXT),
      /pull_request_target|workflow_run|workflow_dispatch|schedule:/,
    )
  })

  it('has read-only permissions and one job that reads the text through env', () => {
    assert.deepEqual(topPermissions(PR_TEXT), ['contents: read'])
    assert.deepEqual(jobKeys(PR_TEXT), ['pr-text'])
    const scan = job(PR_TEXT, 'pr-text')
    hasNoPermissionsKey(scan, 'pr-text')
    assert.match(scan, /^ {10}PR_TITLE: \$\{\{ github\.event\.pull_request\.title \}\}$/m)
    assert.match(scan, /^ {10}PR_BODY: \$\{\{ github\.event\.pull_request\.body \}\}$/m)
    assert.match(scan, /^ {10}LEAK_SCAN_EXTRA: \$\{\{ secrets\.LEAK_SCAN_EXTRA \}\}$/m)
    assert.match(scan, /^ {8}run: node scripts\/pr-text-scan\.mjs$/m)
    assert.match(scan, /persist-credentials: false/)
  })

  it('requires the needles for a pull request from this repository, so the value cannot be a constant false', () => {
    assert.match(
      PR_TEXT,
      /^ {10}REQUIRE_NEEDLES: \$\{\{ github\.event\.pull_request\.head\.repo\.full_name == github\.repository && github\.actor != 'dependabot\[bot\]' \}\}$/m,
    )
    assert.doesNotMatch(code(PR_TEXT), /REQUIRE_NEEDLES: ['"]?(false|0)/i)
  })
})

describe('codeql.yml', () => {
  it('runs on push to main, pull_request and a weekly schedule, nothing else', () => {
    assert.equal(
      triggers(CODEQL)
        .trim()
        .replace(/\n\s*#.*$/gm, ''),
      "push:\n    branches: [main]\n  pull_request:\n  schedule:\n    - cron: '23 4 * * 1'",
    )
    assert.doesNotMatch(code(CODEQL), /pull_request_target|workflow_run|workflow_dispatch/)
  })

  it('keeps the top level read-only and gives security-events: write to the analyze job alone', () => {
    assert.deepEqual(topPermissions(CODEQL), ['contents: read'])
    assert.deepEqual(jobKeys(CODEQL), ['analyze'])
    assert.deepEqual(permissions(job(CODEQL, 'analyze')), [
      'contents: read',
      'security-events: write',
      'actions: read',
    ])
    assert.doesNotMatch(code(CODEQL), /id-token|contents: write|self-hosted/)
    assert.match(job(CODEQL, 'analyze'), /persist-credentials: false/)
  })
})

describe('every workflow', () => {
  const files = readdirSync(WORKFLOWS).filter((name) => name.endsWith('.yml'))

  it('pins every action by a full commit SHA', () => {
    assert.ok(
      files.includes('ci-rerun.yml') && files.length >= 5,
      'control: the workflows are there',
    )
    for (const name of files) {
      const uses = [...code(read(name)).matchAll(/^\s*- uses: (\S+)|^\s+uses: (\S+)/gm)].map(
        (m) => m[1] ?? m[2] ?? '',
      )
      // These three run only gh, so they have no action to pin; their tests pin that they have none.
      assert.ok(
        uses.length > 0 || ['ci-rerun.yml', 'macos-start.yml', 'try-start.yml'].includes(name),
        name,
      )
      for (const action of uses)
        assert.match(action, /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/, `${name}: ${action}`)
    }
  })

  it('publishes only from the publish job of release.yml; anywhere else only with --dry-run', () => {
    const publishJob = code(job(RELEASE, 'publish'))
    const allowed = /^\s+npm publish "\$tarball" /
    const inRelease = code(RELEASE)
      .split('\n')
      .filter((line) => allowed.test(line))
    assert.equal(inRelease.length, 1, 'exactly one publish line in release.yml')
    assert.ok(publishJob.includes(inRelease[0] ?? '\0'), 'and it is in the publish job')
    for (const name of files) {
      const lines = code(read(name)).split('\n')
      lines.forEach((line, at) => {
        if (!/\b(npm|pnpm|yarn) (stage )?publish\b/.test(line)) return
        if (name === 'release.yml' && allowed.test(line)) return
        assert.match(line, /--dry-run/, `${name}:${at + 1} publishes without --dry-run`)
      })
    }
  })

  it('never uses a self-hosted runner or the runner toggle', () => {
    for (const name of files) assert.doesNotMatch(read(name), /self-hosted|CI_RUNNER/, name)
  })

  it('never uses the pull_request_target trigger, which would run with the base repository secrets', () => {
    for (const name of files) assert.doesNotMatch(code(read(name)), /pull_request_target/, name)
  })

  it('has read-only top-level permissions in every workflow, and nothing else at the top; only the three that start runs get actions: write', () => {
    const more: Record<string, string[]> = {
      'ci-rerun.yml': ['actions: write'],
      'macos-start.yml': ['actions: write', 'contents: read'],
      'try-start.yml': ['actions: write'],
    }
    for (const name of files) {
      assert.deepEqual(topPermissions(read(name)), more[name] ?? ['contents: read'], name)
    }
  })

  it('never reads the pull request title or body into a run script directly', () => {
    const lines = PR_TEXT.split('\n')
    assert.ok(
      lines.some((line) => /\$\{\{\s*github\.event\.pull_request\.title/.test(line)),
      'control: pr-text.yml reads the title',
    )
    for (const name of files) {
      const lines = read(name).split('\n')
      lines.forEach((line, i) => {
        if (!/\$\{\{\s*github\.event\.pull_request\.(title|body)/.test(line)) return
        assert.match(
          lines[i - 1] ?? '',
          /env:$|PR_(TITLE|BODY|BRANCH): /,
          `${name}:${i + 1} is passed through env`,
        )
      })
    }
  })
})
