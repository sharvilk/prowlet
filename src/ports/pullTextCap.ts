// Caps on the pull request's own text before the intent lens reads it. The description and the commit
// messages are the author's words and have no size limit of their own: 250 commits of 10 KB would be a
// 2.5 MB prompt. Each cut ends with one fixed line that says where the text stops and how much was left
// out, so the lens never takes the text it was given for all of it. The caps bound the prompt's size,
// not what a review costs or how many run.
//
//   description        ─► at most 20,000 characters, then a cut line
//   each commit message ─► at most 2,000 characters, then a cut line
//   all messages        ─► at most 60,000 characters together; the message that crosses the line is
//                          cut there and the messages after it are replaced by one line counting them
//
// The pre-trust scan never sees the capped text: it is given the full text the caps were made from.

export const MAX_BODY_CHARS = 20_000
export const MAX_COMMIT_CHARS = 2_000
export const MAX_COMMITS_TOTAL_CHARS = 60_000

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
): { body: string; commitMessages: string[]; bodyCut: boolean; commitsCut: boolean } {
  const messages: string[] = []
  let commitsCut = false
  let used = 0
  for (const [index, message] of commitMessages.entries()) {
    const room = MAX_COMMITS_TOTAL_CHARS - used
    if (room <= 0) {
      const rest = commitMessages.slice(index)
      const chars = rest.reduce((sum, text) => sum + text.length, 0)
      commitsCut = true
      messages.push(
        `[PRowlet left out ${rest.length} more commit messages (${chars} characters): they were not checked.]`,
      )
      break
    }
    const kept = headOf(headOf(message, MAX_COMMIT_CHARS), room)
    used += kept.length
    if (kept.length === message.length) {
      messages.push(message)
    } else {
      commitsCut = true
      messages.push(kept + cutLine(message.length - kept.length))
    }
  }
  const capped = cut(body, MAX_BODY_CHARS)
  return { body: capped.text, commitMessages: messages, bodyCut: capped.cut, commitsCut }
}
