// The last step before a prompt goes to Claude.
//
// Claude Code reads `@path` in a prompt as "add this file", and a prompt quotes text other people wrote. The engine's
// environment switches that off (engineEnv.ts); this holds where a Claude Code does not know the switch. An invisible
// character after the `@` ends the mention, and nothing else of the text changes. The cleaners take that character out
// of every answer (`stripHidden`), so a quoted line comes back as it was written.
//
//   See @/etc/hosts          a mention, broken
//   import x from '@/lib/x'  an import, untouched
//   @riley, @Injectable()    a name, untouched

/** Ends a mention; it renders as nothing and holds no meaning of its own. */
const WORD_JOINER = String.fromCodePoint(0x2060)

/**
 * An `@` that starts a word and is followed by what a path outside the checkout starts with: a slash, `~`, a dot, a
 * backslash or a quote. After a letter, a digit or a quote it is an address or an import.
 */
const FILE_MENTION = /(?<![\p{L}\p{N}_'"`])@(?=["'~/\\.\u201c])/gu

/** The prompt with every mention of a file ended. */
export const withoutFileMentions = (prompt: string): string =>
  prompt.replace(FILE_MENTION, `@${WORD_JOINER}`)
