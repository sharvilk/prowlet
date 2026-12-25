// The drawing on a real terminal: a command is run on a pseudo-terminal (opened by Python, which macOS and Linux both
// have) and stopped with Ctrl-C while its list is up.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import { nodeLiveTerminal } from '../../src/ports/liveTerminal.js'
import { nodeProcesses } from '../../src/ports/process.js'
import { fakeLive } from '../liveScreen.js'

const ENTRY = fileURLToPath(new URL('../liveEntry.js', import.meta.url))
const GUARDED = fileURLToPath(new URL('../guardEntry.js', import.meta.url))

const guarded = (how: string): ReturnType<typeof nodeProcesses.run> =>
  nodeProcesses.run(process.execPath, [GUARDED, how], {
    cwd: process.cwd(),
    env: { PATH: process.env['PATH'] },
    timeoutMs: 15_000,
    stdin: '',
    group: true,
  })

// Plays steps on a command's terminal, each once its text has been drawn (after the step before): a key to type or a
// signal to send. Reports how the process ended and what it wrote.
const DRIVER = `
import json, os, pty, select, signal, sys, time
steps, argv = json.loads(sys.argv[1]), sys.argv[2:]
pid, fd = pty.fork()
if pid == 0:
    os.execv(argv[0], argv)
out, seen, end = b'', 0, time.time() + 30
while time.time() < end:
    if select.select([fd], [], [], 0.1)[0]:
        try:
            chunk = os.read(fd, 65536)
        except OSError:
            break
        if not chunk:
            break
        out += chunk
    if steps and steps[0][0].encode() in out[seen:]:
        until, kind, value = steps.pop(0)
        seen = len(out)
        time.sleep(0.2)
        if kind == 'key':
            os.write(fd, bytes([value]))
        else:
            os.kill(pid, getattr(signal, value))
else:
    os.kill(pid, signal.SIGKILL)
status = os.waitpid(pid, 0)[1]
print(json.dumps({'signal': os.WTERMSIG(status) if os.WIFSIGNALED(status) else 0,
                  'code': os.WEXITSTATUS(status) if os.WIFEXITED(status) else None,
                  'left': len(steps), 'out': out.decode('utf-8', 'replace')}))
`

type Played = { signal: number; code: number | null; left: number; out: string }
type Keyed = [until: string, kind: 'key' | 'signal', value: number | string]

async function onTerminal(
  run: string,
  steps: readonly Keyed[],
  entry: string = ENTRY,
): Promise<Played> {
  const ran = await nodeProcesses.run(
    'python3',
    ['-I', '-c', DRIVER, JSON.stringify(steps), process.execPath, entry, run],
    {
      cwd: process.cwd(),
      env: { PATH: process.env['PATH'], TERM: 'xterm' },
      timeoutMs: 45_000,
      stdin: '',
      group: true,
    },
  )
  assert.equal(ran.exit.code, 0, ran.stderr)
  const report = JSON.parse(ran.stdout) as Played
  assert.equal(report.left, 0, report.out)
  return report
}

const screenOf = (out: string): ReturnType<typeof fakeLive> => {
  const screen = fakeLive(80)
  screen.write(out.replaceAll('\r\n', '\n'))
  return screen
}

describe('nodeLiveTerminal', () => {
  it('leaves no listener behind once its timer and guard are let go', () => {
    const count = (): number[] => [
      process.stdout.listenerCount('resize'),
      process.listenerCount('exit'),
      process.listenerCount('SIGINT'),
      process.listenerCount('SIGTERM'),
      process.listenerCount('SIGHUP'),
      process.listenerCount('SIGQUIT'),
      process.listenerCount('SIGTSTP'),
      process.listenerCount('SIGCONT'),
    ]
    const before = count()
    const terminal = nodeLiveTerminal()
    const stop = terminal.every(10, () => undefined)
    const unguard = terminal.guard(() => undefined, {
      suspend: () => undefined,
      resume: () => undefined,
    })
    assert.notDeepEqual(count(), before)
    stop()
    unguard()
    assert.deepEqual(count(), before)
  })

  for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT']) {
    it(`gives the terminal back on ${name} and lets it end the process`, async () => {
      const ran = await guarded(name)
      assert.equal(ran.stdout, 'restored\n')
      assert.equal(ran.exit.signal, name)
    })
  }

  it('gives the terminal back when the process exits or an error is thrown', async () => {
    const exited = await guarded('exit')
    assert.deepEqual([exited.exit.code, exited.stdout], [3, 'restored\n'])
    const thrown = await guarded('throw')
    assert.deepEqual([thrown.exit.code, thrown.stdout], [1, 'restored\n'])
  })

  it('leaves a signal to a command that listens for it', async () => {
    const ran = await guarded('listens')
    assert.equal(ran.exit.code, 0, ran.stderr)
    // once: the guard neither gives the terminal back nor sends the signal again
    assert.equal(ran.stdout, 'the command heard it\nrestored\n')
  })

  it('does not keep the process running with its timer', async () => {
    const ran = await guarded('idle')
    assert.deepEqual([ran.exit.code, ran.timedOut, ran.stdout], [0, false, 'idle\n'])
  })

  it("knows whether it is in the terminal's foreground group", async () => {
    const front = await onTerminal('front', [], GUARDED)
    assert.ok(front.out.includes('front:true'), front.out)
    // a process group of its own, which no terminal has in front
    const behind = await guarded('front')
    assert.equal(behind.stdout, 'front:false\n', behind.stderr)
  })

  it('gives the terminal back on Ctrl-C in the middle, and the process still ends by that signal', async () => {
    const report = await onTerminal('doctor-hang', [['GitHub and Claude', 'key', 3]])
    assert.equal(report.signal, 2, report.out)
    const screen = screenOf(report.out)
    assert.ok(screen.cursorShown(), report.out)
    assert.ok(screen.text().includes('Checking that PRowlet is well'))
    assert.ok(screen.text().endsWith('○   Menu bar\n'), screen.text())
  })

  it('takes the list off on Ctrl-Z, draws it once anew when it goes on, and ends on Ctrl-\\', async () => {
    // this terminal has no shell with job control, so the stop is discarded and the drawing goes on by itself
    const report = await onTerminal('doctor-hang', [
      ['GitHub and Claude', 'key', 26],
      ['\u001b[?25l', 'key', 28],
    ])
    assert.equal(report.signal, 3, report.out)
    const screen = screenOf(report.out)
    assert.ok(screen.cursorShown(), report.out)
    assert.equal(screen.text().split('Checking that PRowlet is well').length, 2, screen.text())
  })

  for (const [name, key, code] of [
    ['Ctrl-C', 3, 130],
    ['Ctrl-D', 4, 1],
  ] as const) {
    it(`ends init at a question on ${name}, with exit code ${code}`, async () => {
      const report = await onTerminal('init-ask', [['Repositories to review', 'key', key]])
      assert.deepEqual([report.signal, report.code], [0, code], report.out)
      assert.ok(
        report.out.includes('prowlet: stopped at a question. Nothing was written.'),
        report.out,
      )
      assert.ok(screenOf(report.out).cursorShown())
    })
  }
})
