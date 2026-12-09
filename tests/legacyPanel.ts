// A panel runner for the specs that script the lenses, the cross-examination and the verifier one reply at a time.
// The trace pass is left out (it has its own specs), and the security lens, which runs on every review, is
// answered with nothing off to the side so it takes no scripted reply and shows in no call list.

import { DEFAULT_PANEL_OPTIONS, runPanel as runPanelOn } from '../src/core/panel.js'
import type { PanelDeps, PanelOptions, PanelRequest, PanelReviewResult } from '../src/core/panel.js'
import type { Ran } from '../src/core/ports.js'

export const SECURITY_PROMPT_START = 'You are reviewing one pull request for security'

const QUIET_STREAM = [
  { type: 'system', subtype: 'init' },
  {
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: '{"findings":[]}',
    total_cost_usd: 0,
  },
]
  .map((line) => JSON.stringify(line))
  .join('\n')

export const quietSecurity = (): Ran => ({
  exit: { code: 0, signal: null },
  stdout: QUIET_STREAM,
  stderr: '',
  timedOut: false,
  aborted: false,
  killed: false,
  truncated: false,
})

export function runPanelWithoutTrace(
  deps: PanelDeps,
  request: PanelRequest,
  options: PanelOptions = DEFAULT_PANEL_OPTIONS,
): Promise<PanelReviewResult> {
  const inner = deps.processes
  const processes = {
    ...inner,
    run: async (...args: Parameters<typeof inner.run>) => {
      if ((args[2].stdin ?? '').startsWith(SECURITY_PROMPT_START)) return quietSecurity()
      return inner.run(...args)
    },
  }
  return runPanelOn({ ...deps, processes }, request, { ...options, trace: options.trace ?? false })
}
