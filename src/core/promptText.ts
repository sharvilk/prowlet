// The last step before a prompt goes to Claude.
//
// Claude Code reads `@path` in a prompt as "add this file", and a prompt quotes text other people wrote. The engine's
// environment switches that off (engineEnv.ts); this holds for a path that leads out of the checkout where a Claude
// Code does not know the switch. Only an `@` at the start of a word is taken, so an invisible character before it is
// enough, wherever the path leads, and nothing else of the text changes. The cleaners take that character out of every
// answer (`stripHidden`), so a quoted line comes back as it was written.
//
//   See @/etc/hosts          a mention that leads out: ended
//   See @src/a.ts            a file of the checkout, which a pass may open anyway: untouched
//   import x from '@/lib/x'  an import: untouched
//   @riley, @Injectable()    a name: untouched

/** It renders as nothing, and an `@` after it is inside a word. */
const WORD_JOINER = String.fromCodePoint(0x2060)

/**
 * An `@` at the start of a word (after white space, the start of the text or one of four full-width marks) whose path
 * starts at the root, the home folder or a quote, or holds a step up.
 */
const FILE_MENTION = /(?<![^\s\u3001\u3002\uff01\uff1f])@(?=["/~]|\.\.|\S*[/\\]\.\.)/gu

/** The prompt with no mention of a file outside the checkout. */
export const withoutFileMentions = (prompt: string): string =>
  prompt.replace(FILE_MENTION, `${WORD_JOINER}@`)
