// The README that ships on npm (docs/public/README.md where there is one, else the root README.md) is checked against the real command line:
// every `prowlet <command>` and every `--flag` it names exists in the help text, the commands a
// first-time user needs are all named, the beta facts are stated, and its table of contents lists
// every section. No shell code block in any README in the repository, or in RELEASING.md, carries a
// `#` comment.

import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, it } from 'node:test'

import { COMMANDS } from '../../src/core/commands.js'
import { help } from '../../src/core/help.js'
import { NODE_MINIMUM } from '../../src/core/nodeVersion.js'
import { DEFAULT_REPO_SETTINGS } from '../../src/core/watch-scope.js'
import { renderGfm } from '../gfm.js'

const ROOT = join(import.meta.dirname, '..', '..', '..')
const BESIDE = join(ROOT, 'docs', 'public', 'README.md')
const README = readFileSync(existsSync(BESIDE) ? BESIDE : join(ROOT, 'README.md'), 'utf8')
const HELP = help(COMMANDS)

/** Everything inside backticks and code fences. */
const code = [...README.matchAll(/```[a-z]*\n([\s\S]*?)```|`([^`\n]+)`/g)]
  .map((m) => m[1] ?? m[2] ?? '')
  .join('\n')

describe('the pictures in the READMEs', () => {
  const FOLDER = join(ROOT, 'docs', 'images')
  const WINDOW = readFileSync(join(ROOT, 'src', 'window', 'README.md'), 'utf8')
  const shown = (text: string): { alt: string; name: string }[] =>
    [...text.matchAll(/!\[([^\]]*)\]\([^)\s]*docs\/images\/([^)\s]+)\)/g)].map((m) => ({
      alt: m[1] ?? '',
      name: m[2] ?? '',
    }))

  it('are all there, each with words for who cannot see it, and none lies unused', () => {
    const used = [...shown(README), ...shown(WINDOW)]
    assert.ok(shown(README).length >= 5, 'control: the README shows pictures')
    for (const { alt, name } of used) {
      assert.ok(existsSync(join(FOLDER, name)), `docs/images/${name} is missing`)
      assert.ok(alt.length > 30, `${name} has no description: "${alt}"`)
    }
    const names = new Set(used.map((u) => u.name))
    assert.deepEqual(
      readdirSync(FOLDER).filter((name) => !names.has(name)),
      [],
    )
  })
})

describe('the public README against the command line', () => {
  it('names only commands that exist, and subcommands the command accepts', () => {
    const named = [...code.matchAll(/\bprowlet ([a-z][a-z-]*)(?: ([a-z][a-z-]*))?/g)]
    assert.ok(named.length >= 10, 'control: the README names commands')
    for (const [, first, second] of named) {
      const command = COMMANDS.find((c) => c.name === first)
      assert.ok(command, `prowlet ${first} is not a command`)
      assert.ok(HELP.includes(`prowlet ${command.synopsis}`), `help lists prowlet ${first}`)
      if (command.choices !== undefined && second !== undefined && /^[a-z][a-z-]*$/.test(second)) {
        const asSubcommand = command.choices.includes(second)
        const asWord = ['once'].includes(second) // "service install once" in prose is not a subcommand
        assert.ok(asSubcommand || asWord, `prowlet ${first} ${second}`)
      }
    }
  })

  it('names only flags the help text lists', () => {
    const flags = [...code.matchAll(/(?<![\w-])--[a-z][a-z-]*/g)].map((m) => m[0])
    assert.ok(flags.length >= 3, 'control: the README names flags')
    for (const flag of flags) assert.ok(HELP.includes(flag), `${flag} is not in the help`)
  })

  it('names every command a first-time user needs', () => {
    for (const name of [
      'init',
      'doctor',
      'status',
      'queue',
      'log',
      'pause',
      'resume',
      'start',
      'service',
      'review',
      'restart',
      'tui',
    ]) {
      assert.ok(new RegExp(`\\bprowlet ${name}\\b`).test(code), `the README names prowlet ${name}`)
    }
  })

  it('names the per-repository note setting with its default in the settings table', () => {
    const row = README.split('\n').find((line) => line.startsWith('| `[repos."owner/name"]`'))
    assert.ok(row !== undefined, 'control: the settings table has the per-repository row')
    assert.match(row, /`note_aside_holds_approval` \(`true`\)/)
    assert.equal(DEFAULT_REPO_SETTINGS.noteAsideHoldsApproval, true, 'the table says the default')
  })

  it('states the beta facts', () => {
    const minor = NODE_MINIMUM.replace(/\.0$/, '')
    for (const [what, re] of [
      ['the install command', /npm i -g prowlet@beta/],
      ['macOS only', /macOS only/],
      ['no support', /no support during the beta/],
      ['the Node minimum', new RegExp(`Node ${minor.replace('.', '\\.')} or newer`)],
      ['the budget key', /review_budget_usd/],
      ['the daily cap key', /max_reviews_per_day/],
      ['pending drafts', /private pending draft/],
      ['approval is opt-in', /approves only on repositories you opt in/],
      ['how to remove it', /npm rm -g prowlet/],
    ] as [string, RegExp][]) {
      assert.ok(re.test(README), `the README states ${what}`)
    }
  })
})

// macOS's default zsh leaves `interactivecomments` off, so a pasted `# ...` is passed on as arguments
// (npm reads them as a usage error) rather than skipped. A fence that is untagged or tagged as a shell
// holds commands someone pastes; `text`, `toml` and the like hold output, diagrams or config, where `#`
// is fine. The blocks are read from a GitHub-flavoured Markdown rendering (micromark, as in tests/gfm.ts),
// so the check sees exactly the code blocks GitHub shows: any fence length, `~~~`, lists, blockquotes, a
// fence-like line inside another block. An indented (unfenced) code block renders untagged and counts as
// commands too.
const SHELL_TAGS = new Set(['', 'bash', 'sh', 'zsh', 'shell'])

const unescapeHtml = (s: string): string =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')

function shellBlocks(markdown: string): string[] {
  const blocks = renderGfm(markdown).matchAll(
    /<pre><code(?: class="language-([^"]*)")?>([\s\S]*?)<\/code><\/pre>/g,
  )
  return [...blocks]
    .filter((m) => SHELL_TAGS.has((m[1] ?? '').toLowerCase()))
    .map((m) => unescapeHtml(m[2] ?? ''))
}

function pastedComments(markdown: string): string[] {
  return shellBlocks(markdown)
    .flatMap((block) => block.split('\n'))
    .filter((line) => /(^|\s)#/.test(line))
    .map((line) => line.trim())
}

/** Every README.md in the repository, skipping folders that are not the project. */
function readmes(dir: string, found: string[] = []): string[] {
  const skip = new Set([
    'node_modules',
    '.git',
    '.worktrees',
    '.scratch',
    'dist',
    '.test-dist',
    '.stage',
  ])
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory() && !skip.has(entry.name)) readmes(join(dir, entry.name), found)
    else if (entry.isFile() && entry.name === 'README.md') found.push(join(dir, entry.name))
  }
  return found
}

describe('command blocks paste into a default shell', () => {
  const fence = (tag: string, body: string): string => '```' + tag + '\n' + body + '\n```\n'

  it('flags an inline comment, a full-line comment and one after a tab', () => {
    assert.deepEqual(pastedComments(fence('bash', 'prowlet pause  # stop')), [
      'prowlet pause  # stop',
    ])
    assert.deepEqual(pastedComments(fence('', '# a note\nprowlet start')), ['# a note'])
    assert.deepEqual(pastedComments(fence('sh', 'prowlet log\t# what it did')), [
      'prowlet log\t# what it did',
    ])
  })

  it('leaves a # inside a word alone', () => {
    assert.deepEqual(pastedComments(fence('bash', 'prowlet review owner/repo#123')), [])
  })

  it('skips text and config fences but stays in step after them', () => {
    const md =
      fence('toml', '# a TOML comment') +
      fence('text', 'PR #12') +
      fence('bash', 'prowlet pause  # x')
    assert.deepEqual(pastedComments(md), ['prowlet pause  # x'])
  })

  it('reads code blocks as GitHub does', () => {
    const inner = 'text\n  ```diff\n- a\n'
    assert.deepEqual(
      pastedComments('```' + inner + '```\n' + fence('bash', 'prowlet pause  # x')),
      ['prowlet pause  # x'],
    )
    assert.deepEqual(pastedComments('~~~bash\nprowlet log  # y\n~~~\n'), ['prowlet log  # y'])
    assert.deepEqual(pastedComments('> ```sh\n> prowlet start  # z\n> ```\n'), [
      'prowlet start  # z',
    ])
    assert.deepEqual(pastedComments('````text\nPR #12\n````\n'), [])
    assert.deepEqual(pastedComments(fence('TOML', '# a TOML comment')), [])
  })

  it('reads an indented fence and a space before the tag', () => {
    assert.deepEqual(pastedComments('   ``` bash\n   prowlet start  # first\n   ```\n'), [
      'prowlet start  # first',
    ])
  })

  it('finds none in the public README', () => {
    assert.ok(shellBlocks(README).length >= 2, 'control: the public README has command blocks')
    assert.deepEqual(pastedComments(README), [])
  })

  it('finds none in any README in the repository, or in RELEASING.md', () => {
    const files = [...readmes(ROOT), join(ROOT, 'RELEASING.md')]
    assert.ok(files.length >= 5, 'control: the repository has READMEs')
    for (const file of files) {
      assert.deepEqual(pastedComments(readFileSync(file, 'utf8')), [], relative(ROOT, file))
    }
  })
})

describe('the public README table of contents', () => {
  const headings = [...README.matchAll(/^## (.+)$/gm)].map((m) => m[1] ?? '')
  const slug = (heading: string): string =>
    heading
      .toLowerCase()
      .replace(/[^a-z0-9 -]/g, '')
      .replace(/ /g, '-')
  const toc = /^## Table of contents\n\n((?:- \[[^\]]+\]\(#[^)]+\)\n)+)/m.exec(README)?.[1] ?? ''
  const entries = [...toc.matchAll(/- \[([^\]]+)\]\(#([^)]+)\)/g)].map((m) => ({
    text: m[1] ?? '',
    anchor: m[2] ?? '',
  }))

  it('has one, and it lists every other section in order', () => {
    assert.ok(toc !== '', 'a "## Table of contents" list of links')
    const others = headings.filter((h) => h !== 'Table of contents')
    assert.ok(others.length >= 8, 'control: the README has sections')
    assert.deepEqual(
      entries.map((e) => e.text),
      others,
    )
  })

  it('links each entry to the anchor its heading gets', () => {
    for (const entry of entries) assert.equal(entry.anchor, slug(entry.text), entry.text)
  })
})
