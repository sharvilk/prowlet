// The drawing on a real terminal: a command is run on a pseudo-terminal (opened by Python, which macOS and Linux both
// have) and stopped with Ctrl-C while its list is up.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import { nodeLiveTerminal } from '../../src/ports/liveTerminal.js'
import { nodeProcesses } from '../../src/ports/process.js'
import { fakeLive } from '../liveScreen.js'

const ENTRY = fileURLToPath(new URL('../liveEntry.js', import.meta.url))

// Sends Ctrl-C once the text given has been drawn, and reports how the process ended and what it wrote.
const DRIVER = `
import json, os, pty, select, signal, sys, time
until, argv = sys.argv[1].encode(), sys.argv[2:]
pid, fd = pty.fork()
if pid == 0:
    os.execv(argv[0], argv)
out, sent, end = b'', False, time.time() + 30
while time.time() < end:
    if select.select([fd], [], [], 0.1)[0]:
        try:
            chunk = os.read(fd, 65536)
        except OSError:
            break
        if not chunk:
            break
        out += chunk
    if not sent and until in out:
        os.write(fd, bytes([3]))
        sent = True
else:
    os.kill(pid, signal.SIGKILL)
status = os.waitpid(pid, 0)[1]
print(json.dumps({'signal': os.WTERMSIG(status) if os.WIFSIGNALED(status) else 0,
                  'out': out.decode('utf-8', 'replace')}))
`

describe('nodeLiveTerminal', () => {
  it('leaves no listener behind once its timer and guard are let go', () => {
    const count = (): number[] => [
      process.stdout.listenerCount('resize'),
      process.listenerCount('exit'),
      process.listenerCount('SIGINT'),
      process.listenerCount('SIGTERM'),
      process.listenerCount('SIGHUP'),
    ]
    const before = count()
    const terminal = nodeLiveTerminal()
    const stop = terminal.every(10, () => undefined)
    const unguard = terminal.guard(() => undefined)
    assert.notDeepEqual(count(), before)
    stop()
    unguard()
    assert.deepEqual(count(), before)
  })

  it('gives the terminal back on Ctrl-C in the middle, and the process still ends by that signal', async () => {
    const ran = await nodeProcesses.run(
      'python3',
      ['-I', '-c', DRIVER, 'GitHub and Claude', process.execPath, ENTRY, 'doctor-hang'],
      {
        cwd: process.cwd(),
        env: { PATH: process.env['PATH'], TERM: 'xterm' },
        timeoutMs: 45_000,
        stdin: '',
        group: true,
      },
    )
    assert.equal(ran.exit.code, 0, ran.stderr)
    const report = JSON.parse(ran.stdout) as { signal: number; out: string }
    assert.equal(report.signal, 2, report.out)
    const screen = fakeLive(80)
    screen.write(report.out.replaceAll('\r\n', '\n'))
    assert.ok(screen.cursorShown(), report.out)
    assert.ok(screen.text().includes('Checking that PRowlet is well'))
    assert.ok(screen.text().endsWith('○   Menu bar\n'), screen.text())
  })
})
