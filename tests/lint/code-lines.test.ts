// The shared stripper behind the call lint and the capability gate: it must drop real comments and nothing else.
// Beside the cases below, every source file under src is checked against TypeScript's own scanner: the text that
// is left, ignoring white space, is exactly the file minus the comments the compiler finds.

import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import ts from 'typescript'

import { codeLines, stripComments } from './code-lines.js'

const SRC = join(import.meta.dirname, '..', '..', '..', 'src')

/** The lines of `code` that still name the guarded call after the comments are gone. */
const namesForbiddenCall = (_file: string, code: string): string[] =>
  codeLines(code).filter((l) => /\bcreateChangesReview\b/.test(l))
const O = join('core', 'other.ts')

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? sources(join(dir, entry.name))
      : /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(entry.name)
        ? [join(dir, entry.name)]
        : [],
  )
}

const squeeze = (s: string): string => s.replace(/\s+/g, '')

/** The file minus every comment the compiler's parser finds. */
function withoutCompilerComments(name: string, text: string): string {
  const file = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true)
  const ranges: [number, number][] = []
  const visit = (node: ts.Node): void => {
    if (node.getChildCount(file) === 0 || ts.isToken(node)) {
      for (const r of ts.getLeadingCommentRanges(text, node.getFullStart()) ?? [])
        ranges.push([r.pos, r.end])
      for (const r of ts.getTrailingCommentRanges(text, node.getEnd()) ?? [])
        ranges.push([r.pos, r.end])
    }
    node.getChildren(file).forEach(visit)
  }
  visit(file)
  let out = ''
  let at = 0
  for (const [from, to] of [...new Set(ranges.map((r) => r.join(':')))]
    .map((r) => r.split(':').map(Number) as [number, number])
    .sort((a, b) => a[0] - b[0])) {
    if (from < at) continue
    out += text.slice(at, from)
    at = to
  }
  return out + text.slice(at)
}

describe('the shared comment stripper', () => {
  it('keeps code that a string, a template or a regular expression makes look like a comment', () => {
    for (const code of [
      'const a = "/*"; writer.createChangesReview(x); const b = "*/"',
      'const s = " // "; writer.createChangesReview(x)',
      'const s = `\n// ${await writer.createChangesReview(x)}\n`',
      "const g = 'src/**/*.ts'; writer.createChangesReview(x)",
      'const re = /\\/*/; writer.createChangesReview(x)',
      'const re = /[/*]/; writer.createChangesReview(x)',
      'const t = `a${`b${"/*"}`}c`; writer.createChangesReview(x)',
      "const q = 'it\\'s // here'; writer.createChangesReview(x)",
      'const d = a / b; writer.createChangesReview(x) // note',
      'if (url) /\\//.test(url) && writer.createChangesReview(x)',
      'while (url) /\\/*/.test(url) && writer.createChangesReview(x)',
      'for (;;) /[/*]/.test(url) && writer.createChangesReview(x)',
      'for await (const x of y) /\\//.test(x) && writer.createChangesReview(x)',
    ]) {
      assert.equal(namesForbiddenCall(O, code).length, 1, code)
    }
  })

  it('drops a real comment wherever it sits', () => {
    for (const [code, kept] of [
      ['a // b', 'a'],
      ['a /* b */ c', 'a   c'],
      ['/* x\ny */ a', ' \n a'],
      ['"s" // "t"', '"s"'],
      ['`${a /* b */}` // c', '`${a  }`'],
      ['x = /re/g // c', 'x = /re/g'],
      ['x = a / b // c', 'x = a / b'],
      ['return /re/ // c', 'return /re/'],
      ['if (a) /re/.test(b) // c', 'if (a) /re/.test(b)'],
      ['f(a) / b // c', 'f(a) / b'],
      ['if (a) b = f(c) / d // e', 'if (a) b = f(c) / d'],
      ['(a + b) / 2 // c', '(a + b) / 2'],
      ['x.if(a) / 2 // c', 'x.if(a) / 2'],
    ] as const) {
      assert.equal(stripComments(code).trimEnd(), kept, code)
    }
    for (const fine of [
      '// writer.createChangesReview(x)',
      '/* writer.createChangesReview(x) */',
      'const a = 1 // writer.createChangesReview(x)',
      'const s = "x"; /* "writer.createChangesReview(x)" */',
    ]) {
      assert.deepEqual(namesForbiddenCall(O, fine), [], fine)
    }
  })

  it('keeps the line count of a block comment', () => {
    assert.equal(codeLines('a /*\n\n*/ b').length, 3)
  })

  it('leaves exactly the compiler-found non-comment text for every file under src', () => {
    const files = sources(SRC)
    assert.ok(files.length > 50, 'the walk found the source files')
    for (const file of files) {
      const text = readFileSync(file, 'utf8')
      assert.equal(
        squeeze(stripComments(text)),
        squeeze(withoutCompilerComments(file, text)),
        `${file.slice(SRC.length + 1)}`,
      )
    }
  })
})
