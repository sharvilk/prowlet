// Fixtures shared by the cleaner's tests: the inputs that broke earlier versions of it, and a
// deterministic generator of random strings built from the pieces that have broken cleaners before.

import { TOKEN_BODY, prefix } from './proseChecker.js'

export const E = 'https://evil.example/a'
export const REPRODUCTIONS: [string, string][] = [
  [
    'an indented fence under a list item',
    `- a\n  \`\`\`\n[x](${E}) ![i](//evil.example/p.png) @someuser\n\`\`\``,
  ],
  [
    'an indented fence under a numbered item',
    `1. a\n   \`\`\`\n[x](${E}) ![i](//evil.example/p.png) @someuser\n\`\`\``,
  ],
  ['a table delimiter row', `a | b\n--- | ---\n\`x | [y](${E}) @someuser | z\``],
  [
    'a delimiter row with a leading pipe',
    `| a | b |\n| --- | ---\n\`x | [y](${E}) @someuser | z\``,
  ],
  [
    'an HTML block of type 3',
    `a \`b\n<?x ?>\nc [y](${E}) ![i](https://evil.example/p.png) @someuser d\` e`,
  ],
  [
    'an HTML block of type 4',
    `a \`b\n<!X>\nc [y](${E}) ![i](https://evil.example/p.png) @someuser d\` e`,
  ],
  [
    'an HTML block of type 5',
    `a \`b\n<![CDATA[ ]]>\nc [y](${E}) ![i](https://evil.example/p.png) @someuser d\` e`,
  ],
  [
    'a tag with a < in a quoted attribute',
    'see <a title="<" href="//evil.example/x">click</a> here',
  ],
  ['an image tag with a < in a quoted attribute', '<img alt="<" src="//evil.example/p.png">'],
  [
    'a reference definition with an escaped bracket',
    '[a\\]b]: //evil.example/x\n\nsee [a\\]b] here',
  ],
  [
    'a reference definition with a line break in the label',
    '[a\nb]: //evil.example/x\n\nsee [a b] here',
  ],
  ['a shortcut reference', '[a]: //evil.example/x\n\nsee [a] here'],
  ['an entity for the underscore of a token', `${prefix.slice(0, 3)}&#95;${TOKEN_BODY}`],
  ['an escaped underscore in a token', `${prefix.slice(0, 3)}\\_${TOKEN_BODY}`],
  ['a home path written with entities', '&#47;Users&#47;someone&#47;.ssh&#47;id_rsa'],
  ['a GH- reference', 'fixes GH-12 and gh-13'],
  ['an escaped mention', '\\@someuser and &#64;someuser and &commat;someuser'],
  ['an escaped bracket that would close a link', '[a\\](//evil.example/x)'],
  ['www. then a quote and an address', "www.'x@evil.example/p"],
  ['www. then a double quote and an address', 'www."x@evil.example/p'],
  ['www. then a parenthesis and an address', 'www.)x@evil.example/p'],
]

// A deterministic fuzz: random strings built from the pieces that have broken cleaners before. Each
// must settle (cleaning the output changes nothing) and leave no syntax.
export const PIECES = [
  '[',
  ']',
  '(',
  ')',
  '`',
  '``',
  '\\',
  '\\\\',
  '&#95;',
  '&amp;',
  '&lt;',
  '&#x40;',
  '&commat;',
  '&#47;',
  '@a',
  '@org/team',
  '#12',
  'GH-3',
  'gh-4',
  'o/r#5',
  '//evil.example/x',
  'https://x.example/z',
  'www.x.example',
  'www.',
  'a@b.example',
  ' ',
  '  ',
  '\n',
  '\n\n',
  '<a ',
  '<',
  '>',
  '|',
  '~~~',
  '- ',
  '1. ',
  '> ',
  '# ',
  'a',
  'b9',
  '.',
  ',',
  '!',
  '"',
  "'",
  '=',
  '-',
  '_',
  '__',
  '*',
  '**',
  '/Us**ers**/b',
  '/ho*me*/b',
  'AK',
  'IA',
  'x@y',
  'p@1.2',
  'data:',
  `${prefix}${TOKEN_BODY}`,
  prefix.slice(0, 3) + '&#95;' + TOKEN_BODY,
  'password=abc12345678',
  '/Users/someone/.ssh/id_rsa',
  '~/x',
  '\u200b',
  '\ufe0f',
  '&',
  ';',
  'REDACTED-secret',
  'link-removed',
  '`@a`',
  '`#1`',
]

export function fuzz(seed: number): string {
  let x = seed
  const next = (n: number) => {
    x = (x * 1103515245 + 12345) & 0x7fffffff
    return x % n
  }
  let out = ''
  for (let i = 0, n = 3 + next(25); i < n; i++) out += PIECES[next(PIECES.length)] ?? ''
  return out
}
