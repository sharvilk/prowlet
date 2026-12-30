// Reads the stream one `claude -p --output-format stream-json --verbose` run printed: one JSON
// object per line, the model's tool calls as they happen, and a last `result` line that is the
// envelope the engine has always read. A call to a lookup tool the pass was given (lookups.ts) is counted, not forbidden.
//
//   {"type":"system","subtype":"init",...}
//   {"type":"assistant","message":{"content":[{"type":"tool_use","id":"t1","name":"Read","input":{...}}]}}
//   {"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1","is_error":false,...}]}}
//   ... more assistant and user lines ...
//   {"type":"result","subtype":"success","is_error":false,"result":"<answer>","total_cost_usd":0.2}
//
// The stream is read whole, line by line, and fails closed: a line that is not a JSON object fails
// the run (`not-json`), and so does a stream with more than one `result` line or one that does not
// end on it. A call to a tool outside Read, Grep and Glob is recorded and flagged; the sandbox
// leaves the model no other tool, so one that was refused (its tool result is an error) is only
// counted, while one that was not refused, or has no result at all, fails the run as
// `forbidden-tool`, decided once the whole stream is read. A call to a name that is no tool at all (`json`),
// answered "No such tool available", is a slip: recorded, never forbidden. The last `result` line goes through the
// same checks a lone envelope always did. What is kept from the rest is one record per tool call
// (which tool, which path, for Read the window asked for, and whether the call worked) and nothing
// the tool returned: file text never leaves this function. A Glob's `pattern` is kept as well (a path
// can hide in it), like a Grep's `path`; a Grep's search pattern is a regular expression and is not kept. A stream fails closed as `not-json` when a
// `tool_use` id repeats, when a `tool_result` names an id with no earlier `tool_use`, when one call
// has two results, and when a result's `is_error` is present but not true or false. A Read's path is
// kept up to PATH_MAX characters; a longer one is recorded as too long and covers nothing. Neither
// tool names nor paths are ever logged.
//
// A usage limit is read only from text claude itself wrote: the result line's own text and error,
// `system` lines, plus stderr. A raw line on stdout that is not JSON is never read: nothing proves it
// is not file text. Never from `assistant` lines
// (the model's words, which a pull request can steer) nor from `user` lines (tool results, which
// hold the pull request's files).

import { noResult, parseResultObject, ranFailure } from './envelope.js'
import type { Envelope } from './envelope.js'
import { fail } from './engineTypes.js'
import { promptSavedToFile } from './limitSignals.js'
import type { Result } from './engineTypes.js'
import type { Ran } from './ports.js'
import { isSlipName } from './refusedTools.js'

/** The tools the sandbox allows, and so the only ones a stream may call. */
export const STREAM_TOOLS = ['Read', 'Grep', 'Glob'] as const
export type StreamTool = (typeof STREAM_TOOLS)[number]

/**
 * The most of each output stream kept for a streamed pass. A stream carries every file the model
 * read, so the 1 MiB default would fail any pass that reads a few large files; this is the cap that
 * replaces it for these passes only.
 */
export const STREAM_OUTPUT_CAP = 32 * 1024 * 1024

/** The longest tool name kept in a record. */
const TOOL_NAME_MAX = 40

/** The longest path kept in a record. A longer one is recorded as too long and is never taken to cover a file. */
export const PATH_MAX = 512

/**
 * The longest Glob pattern kept in a record. A pattern may name many files at once (`tests/{a,b,...}.ts` with twenty
 * names passes 500 characters), and one too long to keep cannot be judged, so the tripwire has to take it for a way out.
 */
export const PATTERN_MAX = 8_192

/** What a run is told when a call to a tool outside the sandbox's tools was not refused. */
export const FORBIDDEN_UNREFUSED_DETAIL =
  'the stream shows a call to a tool the sandbox does not allow that was not refused'

export type ToolCall = {
  /** Read, Grep or Glob; for a forbidden call, its name cut to a short plain identifier. */
  tool: string
  /** `file_path` of a Read, `path` of a Grep or Glob; null when the call named none, or named one over PATH_MAX characters. */
  path: string | null
  /** The call named a path longer than PATH_MAX characters: it is not kept and covers nothing. Only set when true. */
  pathTooLong?: true
  /** A Glob's `pattern`, kept up to PATTERN_MAX characters; only set on a Glob call that gave one. A longer one is recorded as `patternTooLong`. */
  pattern?: string
  /** The Glob named a pattern longer than PATTERN_MAX characters: it is not kept. Only set when true. */
  patternTooLong?: true
  /** A Read's first line (1-based), when the call gave one. */
  offset: number | null
  /** A Read's line count, when the call gave one. */
  limit: number | null
  /** Whether the matching tool result says the call worked; null when the stream holds no result for it. */
  ok: boolean | null
  /** The call is to a tool outside Read, Grep and Glob. Only set when true; no path or arguments are kept. */
  forbidden?: true
  /** The call is to one of the lookup tools this pass was given. Only set when true; its arguments are not kept. */
  lookup?: true
  /** A Read gave an offset or limit that is present but not a usable number: it covers nothing. Only set when true. */
  invalidWindow?: true
  /**
   * The lines a Read returned from its offset, when Claude Code says that is less than it was asked for; 0 is none
   * that can be counted. Only set then.
   */
  shown?: number
  /** A Read that opened the file and returned none of its lines: it counts for no changed line. */
  noLines?: true
  /**
   * A call to a name that is no tool (`json`), which Claude Code answered with "No such tool available". Not
   * forbidden and not refused: it is only counted. Only set when true.
   */
  slip?: true
}

export type StreamRun = Envelope & {
  toolCalls: ToolCall[]
  /** Calls to a forbidden tool whose tool result was an error: the sandbox refused them. */
  forbiddenRefused: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function contentOf(line: Record<string, unknown>): Record<string, unknown>[] {
  const message = line.message
  if (!isRecord(message) || !Array.isArray(message.content)) return []
  return message.content.filter(isRecord)
}

type Field = { value: number | null; invalid: boolean }

/** Claude Code's own opening words for a Read that returned only a first part of a file. */
const PARTIAL_VIEW = '[Truncated: PARTIAL view \u2014 '
/** Its words, in place of the file, for a Read that began past the file's end. */
const PAST_THE_END =
  '<system-reminder>Warning: the file exists but is shorter than the provided offset'
const SHOWN_LINES =
  /: showing lines 1-([0-9]{1,7}) of [0-9]{1,7} total \([0-9]+ tokens, [^\n]*\)\. Call /

/** The lines the banner says were shown, or 0 when they cannot be read from it exactly. */
function bannerLines(banner: string): number {
  // the file's own name stands before the words read here, so words that stand twice cannot be told apart
  if (banner.split(': showing lines ').length !== 2) return 0
  return Number(SHOWN_LINES.exec(banner)?.[1] ?? 0)
}

/** What a Read returned of what it was asked for; `'none'` when it succeeded and showed no line of the file. */
type Shown = number | 'none' | null

/**
 * How many lines a Read returned when Claude Code says it returned less than it was asked for, `'none'` when its
 * answer is not the file's lines at all (a structured `tool_use_result` of another type than `text`, such as a
 * notebook's cells), else null. Two places say that less came back: the structured result, and the very start of
 * the result's text. A file's own text never stands at that start, since every line of it follows its line number,
 * so a file that holds these words says nothing.
 */
function linesShown(content: unknown, output: unknown): Shown {
  const text = resultText(content)
  if (text.startsWith(PAST_THE_END)) return 0
  if (output !== undefined && !(isRecord(output) && output.type === 'text')) return 'none'
  const said: number[] = []
  if (text.startsWith(PARTIAL_VIEW)) said.push(bannerLines(text.split('\n', 1)[0] as string))
  if (output !== undefined) {
    const file = isRecord(output) && isRecord(output.file) ? output.file : {}
    const lines = file.numLines
    const counted = typeof lines === 'number' && Number.isSafeInteger(lines) && lines > 0
    // the last line of a page that was cut may be cut off itself
    if (file.truncatedByTokenCap === true) said.push(counted ? lines - 1 : 0)
    else if (counted) said.push(lines)
    // an empty file, or no number: the file was opened and no line of it is known to have come back
    else return 'none'
  }
  return said.length === 0 ? null : Math.min(...said)
}

/**
 * One window field of a Read: absent is `null` and valid; present is valid only as a whole number
 * of at least `min`; anything else present (a string, a fraction, a negative, `null`) is invalid.
 */
function windowField(input: Record<string, unknown>, key: string, min: number): Field {
  if (!(key in input) || input[key] === undefined) return { value: null, invalid: false }
  const value = input[key]
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= min) {
    return { value, invalid: false }
  }
  return { value: null, invalid: true }
}

function toolNameOf(name: unknown): string {
  const text = typeof name === 'string' ? name : ''
  const cut = text.slice(0, TOOL_NAME_MAX).replace(/[^A-Za-z0-9_.:-]/g, '?')
  return cut === '' ? '?' : cut
}

/** The text claude itself wrote in `system` lines, for the usage-limit reader. */
function claudeText(parsed: readonly (Record<string, unknown> | undefined)[]): string {
  const out: string[] = []
  for (const row of parsed) {
    if (row === undefined || row.type !== 'system') continue
    for (const key of ['result', 'error', 'message']) {
      const value = row[key]
      if (typeof value === 'string') out.push(value)
    }
  }
  return out.join('\n')
}

function isStreamTool(name: unknown): name is StreamTool {
  return typeof name === 'string' && (STREAM_TOOLS as readonly string[]).includes(name)
}

/** The record of one `tool_use` block: a Read, Grep or Glob with its path (and pattern), or a forbidden call with only its name. */
function callOf(block: Record<string, unknown>, allowed: readonly string[]): ToolCall {
  let call: ToolCall
  if (isStreamTool(block.name)) {
    const input = isRecord(block.input) ? block.input : {}
    const path = block.name === 'Read' ? input.file_path : input.path
    call = {
      tool: block.name,
      path: typeof path === 'string' && path.length <= PATH_MAX ? path : null,
      offset: null,
      limit: null,
      ok: null,
    }
    if (typeof path === 'string' && path.length > PATH_MAX) call.pathTooLong = true
    if (block.name === 'Glob' && typeof input.pattern === 'string') {
      if (input.pattern.length <= PATTERN_MAX) call.pattern = input.pattern
      else call.patternTooLong = true
    }
    if (block.name === 'Read') {
      const offset = windowField(input, 'offset', 0)
      const limit = windowField(input, 'limit', 1)
      call.offset = offset.value
      call.limit = limit.value
      if (offset.invalid || limit.invalid) call.invalidWindow = true
    }
  } else {
    const name = toolNameOf(block.name)
    const given = typeof block.name === 'string' && allowed.includes(block.name)
    call = {
      tool: name,
      path: null,
      offset: null,
      limit: null,
      ok: null,
      ...(given ? { lookup: true as const } : { forbidden: true as const }),
    }
  }
  return call
}

/** The text of a tool result, which Claude Code writes as a string or as text blocks. */
function resultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(isRecord)
    .map((block) => (typeof block.text === 'string' ? block.text : ''))
    .join('')
}

/** Whether a result is Claude Code's own answer that it has no tool of this name. */
function saysNoSuchTool(result: Record<string, unknown>, name: unknown): boolean {
  if (result.is_error !== true || typeof name !== 'string') return false
  const text = resultText(result.content)
    .trim()
    .replace(/^<tool_use_error>\s*/, '')
  const said = `Error: No such tool available: ${name}`
  return text.startsWith(said) && /^($|[.<\n])/.test(text.slice(said.length))
}

/**
 * Turns a forbidden call into a slip when Claude Code said there is no such tool and the name is no tool's. The one
 * place this is decided, for every reader of a stream: whoever counts `forbidden` calls never sees a slip.
 */
function markSlip(call: ToolCall, name: unknown, result: Record<string, unknown>): void {
  if (call.forbidden !== true || !saysNoSuchTool(result, name)) return
  if (!isSlipName(name as string, TOOL_NAME_MAX)) return
  delete call.forbidden
  call.slip = true
}

/**
 * The tool calls of a stream that did not parse cleanly, as far as they can be read: lines that are not JSON
 * objects are skipped (a stream cut by a time limit ends in half a line), a repeated id keeps both calls, and a
 * result for an unknown id is ignored. A call with no result stays `ok: null`. Only the tripwire reads these.
 */
function lenientCalls(stdout: string, allowed: readonly string[]): ToolCall[] {
  const calls: ToolCall[] = []
  // Per tool id, fail closed: every call with the id counts as worked if ANY result said it worked, as refused only if
  // EVERY result refused, and has no result (which trips) if none came, before or after the call.
  const byId = new Map<string, { calls: ToolCall[]; worked: boolean; refused: boolean }>()
  const names = new Map<ToolCall, unknown>()
  const verdict = (e: { worked: boolean; refused: boolean }): boolean | null =>
    e.worked ? true : e.refused ? false : null
  for (const row of stdout.split('\n')) {
    let line: unknown
    try {
      line = JSON.parse(row.trim())
    } catch {
      continue
    }
    if (!isRecord(line)) continue
    for (const block of contentOf(line)) {
      if (line.type === 'assistant' && block.type === 'tool_use') {
        const call = callOf(block, allowed)
        calls.push(call)
        names.set(call, block.name)
        if (typeof block.id === 'string') {
          const entry = byId.get(block.id) ?? { calls: [], worked: false, refused: false }
          entry.calls.push(call)
          call.ok = verdict(entry)
          byId.set(block.id, entry)
        }
      } else if (line.type === 'user' && block.type === 'tool_result') {
        const entry =
          typeof block.tool_use_id === 'string' ? byId.get(block.tool_use_id) : undefined
        if (entry === undefined) continue
        if (block.is_error === true) entry.refused = true
        else entry.worked = true
        for (const call of entry.calls) {
          call.ok = verdict(entry)
          if (!entry.worked) markSlip(call, names.get(call), block)
        }
      }
    }
  }
  return calls
}

/**
 * Reads the stream of one run. A failure carries `toolCalls`, the calls the pass made before it failed, when it
 * made any: a pass that read outside the checkout and then timed out, overflowed or errored is still seen by the
 * tripwire.
 */
export function parseStream(
  ran: Ran,
  /** The tools beyond Read, Grep and Glob this run was given, by their full names; a call to any other is forbidden. */
  allowed: readonly string[] = [],
): Result<StreamRun> {
  // A prompt the model could not take whole is deterministic: whatever else the run did, the review is
  // partial and is sent to the owner, never retried. The panel turns it into `forbidden-tool` instead when the
  // stream also holds a forbidden call the sandbox did not refuse.
  const parsed = promptSavedToFile(ran.stdout)
    ? fail(
        'prompt-too-large',
        'the pull request was too large to send to the model in full, so the answer would be partial',
      )
    : parseStreamStrict(ran, allowed)
  if (parsed.ok) return parsed
  const toolCalls = lenientCalls(ran.stdout, allowed)
  return toolCalls.length === 0 ? parsed : { ok: false, failure: { ...parsed.failure, toolCalls } }
}

function parseStreamStrict(ran: Ran, allowed: readonly string[]): Result<StreamRun> {
  const early = ranFailure(ran)
  if (early !== null) return early

  // Every row is parsed once; the usage-limit reader and the checks below share the result.
  const lines: Record<string, unknown>[] = []
  const parsedRows: (Record<string, unknown> | undefined)[] = []
  const ownRows: string[] = []
  let firstBad = 0
  const rows = ran.stdout.split('\n')
  for (let i = 0; i < rows.length; i++) {
    const row = (rows[i] ?? '').trim()
    if (row === '') continue
    let parsed: unknown
    try {
      parsed = JSON.parse(row)
    } catch {
      parsed = undefined
    }
    if (!isRecord(parsed)) {
      if (firstBad === 0) firstBad = i + 1
      parsedRows.push(undefined)
      continue
    }
    parsedRows.push(parsed)
    lines.push(parsed)
    if (parsed.type === 'system' || parsed.type === 'result' || parsed.type === 'rate_limit_event')
      ownRows.push(row)
  }
  // A failure's tail and signals come from claude's own lines (system, rate_limit_event and result): the `user`
  // lines carry file text.
  const own = ownRows.join('\n')
  let scanned: string | null = null
  const scanOf = (): string => (scanned ??= claudeText(parsedRows))
  if (firstBad > 0) {
    return noResult(ran, `line ${firstBad} of the output was not a JSON object`, scanOf(), own)
  }
  if (lines.length === 0) return noResult(ran, 'the output was empty', '', own)

  const toolCalls: ToolCall[] = []
  const callIndex = new Map<string, number>()
  const names: unknown[] = []
  const answered = new Set<string>()
  for (const line of lines) {
    if (line.type === 'assistant') {
      for (const block of contentOf(line)) {
        if (block.type !== 'tool_use') continue
        const call = callOf(block, allowed)
        if (typeof block.id === 'string' && callIndex.has(block.id)) {
          return noResult(ran, 'the stream has two tool calls with one id', scanOf(), own)
        }
        toolCalls.push(call)
        names.push(block.name)
        if (typeof block.id === 'string') callIndex.set(block.id, toolCalls.length - 1)
      }
    } else if (line.type === 'user') {
      for (const block of contentOf(line)) {
        if (block.type !== 'tool_result') continue
        const at =
          typeof block.tool_use_id === 'string' ? callIndex.get(block.tool_use_id) : undefined
        const call = at === undefined ? undefined : toolCalls[at]
        if (call === undefined || typeof block.tool_use_id !== 'string') {
          return noResult(
            ran,
            'the stream has a tool result for a tool call it never made',
            scanOf(),
            own,
          )
        }
        if (answered.has(block.tool_use_id)) {
          return noResult(ran, 'the stream has two tool results for one tool call', scanOf(), own)
        }
        answered.add(block.tool_use_id)
        if (block.is_error !== undefined && typeof block.is_error !== 'boolean') {
          return noResult(
            ran,
            'a tool result has an is_error that is not true or false',
            scanOf(),
            own,
          )
        }
        call.ok = block.is_error !== true
        const shown = call.tool === 'Read' ? linesShown(block.content, line.tool_use_result) : null
        if (shown === 'none') call.noLines = true
        else if (shown !== null) call.shown = shown
        markSlip(call, names[at as number], block)
      }
    }
  }

  const results = lines.filter((line) => line.type === 'result')
  const scan = scanOf()
  if (results.length === 0) return noResult(ran, 'the stream has no result line', scan, own)
  if (results.length > 1)
    return noResult(ran, 'the stream has more than one result line', scan, own)
  if (lines[lines.length - 1]?.type !== 'result') {
    return noResult(ran, 'the result line is not the last line of the stream', scan, own)
  }

  const forbidden = toolCalls.filter((call) => call.forbidden === true)
  if (forbidden.some((call) => call.ok !== false)) {
    return fail('forbidden-tool', FORBIDDEN_UNREFUSED_DETAIL)
  }
  const envelope = parseResultObject(results[0], ran, scan, own)
  if (!envelope.ok) return envelope
  return { ok: true, value: { ...envelope.value, toolCalls, forbiddenRefused: forbidden.length } }
}
