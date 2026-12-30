// Which pass asked for a tool it may not use, and which tool: what a review's record, its history line and the
// pull request page say about it. Only a name is ever kept, never the call's arguments. The name comes from the
// model, so it is looked up in a fixed list: anything else is said as `another tool`. None of it is posted.

import type { PassName } from './budget.js'
import { listed } from './lensLine.js'

/** The most tools one review names. */
export const REFUSED_TOOLS_KEPT = 5

export const OTHER_TOOL = 'another tool'

/** The tools of Claude Code that a pass is not given. */
const KNOWN_TOOLS: ReadonlySet<string> = new Set([
  'AskUserQuestion',
  'Agent',
  'Bash',
  'BashOutput',
  'Edit',
  'ExitPlanMode',
  'KillShell',
  'LS',
  'Monitor',
  'MultiEdit',
  'NotebookEdit',
  'NotebookRead',
  'Skill',
  'SlashCommand',
  'Task',
  'TodoWrite',
  'ToolSearch',
  'WebFetch',
  'WebSearch',
  'Write',
])

const PASS_WORDS: Readonly<Record<PassName, string>> = {
  trace: 'trace',
  'deep-trace': 'second trace',
  correctness: 'correctness',
  intent: 'intent',
  security: 'security',
  scrutiny: 'scrutiny',
  'top-up': 'top-up',
  followup: 'follow-up',
  cross: 'cross-examination',
  verifier: 'verifier',
  tiebreak: 'tie-break',
  reading: 'reading',
  diagnosis: 'diagnosis',
  lighter: 'tests and documents',
  skimmed: 'skimmed files',
  across: 'across-the-parts',
}

/** One tool that was refused, and the passes that asked for it. */
export type RefusedTool = { tool: string; passes: PassName[] }

export const toolLabel = (name: string): string => (KNOWN_TOOLS.has(name) ? name : OTHER_TOOL)

const KNOWN_ANY_CASE: ReadonlySet<string> = new Set(
  [...KNOWN_TOOLS, 'Read', 'Grep', 'Glob'].map((name) => name.toLowerCase()),
)

/** Words that name a form of an answer, not a tool. */
const ANSWER_WORDS: ReadonlySet<string> = new Set([
  'json',
  'xml',
  'yaml',
  'text',
  'answer',
  'output',
])

/**
 * Whether a tool name Claude Code said it does not have is a slip of the model's pen (`json`, `},{`) rather than a
 * tool it reached for. Every run of letters and digits in it has to be harmless: shorter than three characters or a
 * word for the form of an answer, and never a known tool. Anything else may be a tool this version does not know.
 */
export function isSlipName(name: string, maxLength: number): boolean {
  if (name.length > maxLength || name.toLowerCase().startsWith('mcp__')) return false
  return (name.toLowerCase().match(/[a-z0-9_]+/g) ?? []).every(
    (word) => !KNOWN_ANY_CASE.has(word) && (word.length < 3 || ANSWER_WORDS.has(word)),
  )
}

const isPass = (value: unknown): value is PassName =>
  typeof value === 'string' && Object.hasOwn(PASS_WORDS, value)

/** Each tool once, in the order it was first asked for, with each pass once. */
export function refusedTools(
  records: readonly { pass: PassName; refusedTools?: readonly string[] | undefined }[],
): RefusedTool[] {
  const byTool = new Map<string, Set<PassName>>()
  for (const { pass, refusedTools: names = [] } of records) {
    for (const name of names) {
      const tool = toolLabel(name)
      const passes = byTool.get(tool)
      if (passes !== undefined) passes.add(pass)
      else if (byTool.size < REFUSED_TOOLS_KEPT) byTool.set(tool, new Set([pass]))
    }
  }
  return [...byTool].map(([tool, passes]) => ({ tool, passes: [...passes] }))
}

/** The stored list, checked again: a record is data, and one made before the names were kept has none. */
export function readRefusedTools(stored: unknown): RefusedTool[] {
  if (!Array.isArray(stored)) return []
  return refusedTools(
    stored.flatMap((entry: unknown) => {
      const { tool, passes } = (entry ?? {}) as { tool?: unknown; passes?: unknown }
      if (typeof tool !== 'string' || !Array.isArray(passes)) return []
      return passes.filter(isPass).map((pass) => ({ pass, refusedTools: [tool] }))
    }),
  )
}

/** One clause for each tool: `the correctness pass asked for a tool it may not use: Bash`. */
export function refusedToolClauses(list: readonly RefusedTool[]): string[] {
  return list.map(({ tool, passes }) => {
    const names = listed(passes.map((pass) => PASS_WORDS[pass]))
    const [noun, who] = passes.length === 1 ? ['pass', 'it'] : ['passes', 'they']
    return `the ${names} ${noun} asked for a tool ${who} may not use: ${tool}`
  })
}

/** The same as whole sentences. */
export const refusedToolSentences = (list: readonly RefusedTool[]): string[] =>
  refusedToolClauses(list).map((clause) => `T${clause.slice(1)}.`)
