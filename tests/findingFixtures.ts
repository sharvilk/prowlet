import type { Finding } from '../src/core/findings.js'
import { NO_SIGNALS, scrubText } from '../src/core/findings.js'
import type { TextKind } from '../src/core/findings.js'

/** A small diff: a.ts changed in two hunks (new lines 10-15 and 40-42), and a new file b.ts (1-3). */
export const SMALL_DIFF = [
  'diff --git a/src/a.ts b/src/a.ts',
  'index 111..222 100644',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -10,4 +10,6 @@ function f() {',
  ' keep',
  '-old',
  '+new one',
  '+new two',
  ' keep',
  ' keep',
  '+tail',
  '@@ -38,2 +40,3 @@',
  ' ctx',
  '+added',
  ' ctx',
  'diff --git a/src/b.ts b/src/b.ts',
  'new file mode 100644',
  '--- /dev/null',
  '+++ b/src/b.ts',
  '@@ -0,0 +1,3 @@',
  '+one',
  '+two',
  '+three',
  '',
].join('\n')

export const rawFinding = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  severity: 'major',
  category: 'correctness',
  path: 'src/a.ts',
  line: 11,
  title: `title ${id}`,
  body: `body ${id}`,
  ...over,
})

/** The verifier's "no" to "must this be fixed before merging?": a minor that carries it lets a balanced approval pass. */
export const FOLLOWS = { must: false, why: '' } as const

export const finding = (id: string, over: Partial<Finding> = {}): Finding => ({
  id,
  severity: 'major',
  category: 'correctness',
  path: 'src/a.ts',
  line: 11,
  endLine: null,
  title: `title ${id}`,
  body: `body ${id}`,
  evidence: null,
  suggestion: null,
  diagram: null,
  claim: false,
  anchor: 'inline',
  source: { pass: 'reviewer', lens: 'correctness' },
  signals: NO_SIGNALS,
  ...over,
})

/** scrubText for a text that must settle: throws when it would not. */
export function scrubbed(
  text: string,
  kind: TextKind,
): { text: string; signals: Finding['signals'] } {
  const done = scrubText(text, kind)
  if (done === null) throw new Error(`text did not settle: ${JSON.stringify(text)}`)
  return done
}
