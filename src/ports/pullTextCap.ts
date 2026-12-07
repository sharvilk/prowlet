// The owner's optional caps on the pull request's own text before the intent lens reads it
// (`[limits]` `prompt_body_chars`, `prompt_commit_chars`, `prompt_commits_total_chars`); with none set, the lens
// gets all of it. Each cut ends with one fixed line that says where the text stops and how much was left
// out, so the lens never takes the text it was given for all of it.
//
//   description         ─► at most `prompt_body_chars` characters, then a cut line
//   each commit message ─► at most `prompt_commit_chars` characters, then a cut line
//   all messages        ─► at most `prompt_commits_total_chars` characters together; the message that crosses
//                          the line is cut there and the messages after it are replaced by one line counting them
//
// The pre-trust scan never sees the capped text: it is given the full text the caps were made from.

import type { Limits } from '../core/limits.js'

/** The caps in force; null leaves that text whole. */
export type PullTextCaps = Pick<
  Limits,
  'promptBodyChars' | 'promptCommitChars' | 'promptCommitsTotalChars'
>

const cutLine = (left: number): string =>
  `\n[PRowlet cut this text here: ${left} more characters were left out and were not checked.]`

/** The first `max` code units of `text`, stepping back one when that would end in half of a surrogate pair. */
export function headOf(text: string, max: number): string {
  if (text.length <= max) return text
  const last = text.charCodeAt(max - 1)
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max)
}

function cut(text: string, max: number): { text: string; cut: boolean } {
  if (text.length <= max) return { text, cut: false }
  const kept = headOf(text, max)
  return { text: kept + cutLine(text.length - kept.length), cut: true }
}

export function capPullText(
  body: string,
  commitMessages: readonly string[],
  caps: PullTextCaps,
): { body: string; commitMessages: string[]; bodyCut: boolean; commitsCut: boolean } {
  const messages: string[] = []
  let commitsCut = false
  let used = 0
  for (const [index, message] of commitMessages.entries()) {
    const room = (caps.promptCommitsTotalChars ?? Infinity) - used
    if (room <= 0) {
      const rest = commitMessages.slice(index)
      const chars = rest.reduce((sum, text) => sum + text.length, 0)
      commitsCut = true
      messages.push(
        `[PRowlet left out ${rest.length} more commit messages (${chars} characters): they were not checked.]`,
      )
      break
    }
    const kept = headOf(headOf(message, caps.promptCommitChars ?? Infinity), room)
    used += kept.length
    if (kept.length === message.length) {
      messages.push(message)
    } else {
      commitsCut = true
      messages.push(kept + cutLine(message.length - kept.length))
    }
  }
  const capped = cut(body, caps.promptBodyChars ?? Infinity)
  return { body: capped.text, commitMessages: messages, bodyCut: capped.cut, commitsCut }
}
