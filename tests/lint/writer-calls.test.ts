// PRowlet writes a private draft, a Comment where the owner says so, and (behind every gate) an approval, and
// takes its own approval back; nothing else. Each guarded name is written only where it must be, and the test
// reads code, not comments, so a sentence that explains why is fine.
//
//   submitReview                        nowhere: the call no longer exists
//   deletePendingReview                 the writer and its type only
//   createApprovalReview                + the publisher (the approval), approvalHolds.ts (a held approval), and the port that hands it out
//   createChangesReview                 + the publisher (the one request for changes) and the port that hands it out; no
//                                       other file: not the ledger, the head-move pass, the publish step or the draft post
//   requestWriter                       the port type and the port (the separate object that carries the request call,
//                                       which no holder of the approval path's writer can reach), command-turn.ts (the one
//                                       file that builds the publish step's input and so asks the port for it),
//                                       publishStep.ts (which only carries it to the publisher, beside the approval path's
//                                       draft and Comment calls) and the publisher (which receives it). Nothing else names
//                                       it. This lint cannot see the writer carried under another name (for example
//                                       `deps.w`), so the review of a change that hands it on checks it
//   dismissReview                       + the withdrawal (core/withdraw.ts),                 + the port that hands it out
//   submitPendingReview                 the writer and its type, the port that hands it out, and the owner's post
//                                       action (core/postDraft.ts)
//   submitWriter                        the port type, the port, and the post action
//   postHeldApproval                    approvalHolds.ts only (it defines it and its pass uses it)
//   postDraftCommand                    postDraft.ts (it defines it), command-window.ts (the window's button) and
//                                       command-ui.ts (the P key of `prowlet tui`): both ask the owner first. Registering
//                                       it as a command line command, which asks nobody, would trip the test
//   approvalWriter                    the port type, the port, and the two commands that give it to the publish step and the pass
//
// Lexical limits, stated so nobody mistakes this for a proof: it matches the plain word on a line of code. It does
// not see a name built from pieces (`writer['create' + 'ApprovalReview']`), `Reflect.get(writer, name)`, a name read
// from `Object.keys` or `Object.values`, or a call reached through a function that was handed in under another name.
// The scan covers `src` only: not `tests`, `scripts` or `bin`, and a symlinked folder inside `src` is not followed.
// A re-export that names the original (`export { postHeldApproval as ok }`), a destructuring rename and an alias of the
// writer (`const w = writer; w.dismissReview`) do show the name and are caught. The real guards for those are the
// narrow types (`ApprovalWriter`, `PassWriter`) the code is given and the review of a change that adds a writer call.

import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { codeLines } from './code-lines.js'

const SRC = join(import.meta.dirname, '..', '..', '..', 'src')

const WRITER_FILES = [
  join('ports', 'githubWriter.ts'),
  join('core', 'review-writer-types.ts'),
  // the last look wraps the writer and passes each call through
  join('core', 'lastLook.ts'),
]

/** Each guarded call and the files that may name it. */
export const GUARDED: Record<string, ReadonlySet<string>> = {
  submitReview: new Set(),
  submitPendingReview: new Set([
    ...WRITER_FILES,
    join('core', 'postDraft.ts'),
    join('ports', 'app.ts'),
  ]),
  submitWriter: new Set([
    join('core', 'ports.ts'),
    join('ports', 'app.ts'),
    join('core', 'postDraft.ts'),
  ]),
  deletePendingReview: new Set(WRITER_FILES),
  createApprovalReview: new Set([
    ...WRITER_FILES,
    join('core', 'publisher.ts'),
    join('core', 'approvalHolds.ts'),
    join('ports', 'app.ts'),
  ]),
  createChangesReview: new Set([
    ...WRITER_FILES,
    join('core', 'publisher.ts'),
    join('ports', 'app.ts'),
  ]),
  requestWriter: new Set([
    join('core', 'ports.ts'),
    join('ports', 'app.ts'),
    join('core', 'command-turn.ts'),
    join('core', 'publishStep.ts'),
    join('core', 'publisher.ts'),
  ]),
  dismissReview: new Set([...WRITER_FILES, join('core', 'withdraw.ts'), join('ports', 'app.ts')]),
  postHeldApproval: new Set([join('core', 'approvalHolds.ts')]),
  postDraftCommand: new Set([
    join('core', 'postDraft.ts'),
    join('core', 'command-window.ts'),
    join('core', 'command-ui.ts'),
  ]),
  approvalWriter: new Set([
    join('core', 'ports.ts'),
    join('ports', 'app.ts'),
    join('core', 'command-turn.ts'),
    join('core', 'command-start.ts'),
  ]),
}

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? sources(join(dir, entry.name))
      : /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(entry.name)
        ? [join(dir, entry.name)]
        : [],
  )
}

export function namesForbiddenCall(relative: string, source: string): string[] {
  return codeLines(source).filter((line) =>
    Object.entries(GUARDED).some(
      ([call, files]) => !files.has(relative) && new RegExp(`\\b${call}\\b`).test(line),
    ),
  )
}

describe('no code but the writer and its one user each names submit, dismiss, delete or approve', () => {
  it('holds for every file under src', () => {
    for (const file of sources(SRC)) {
      const relative = file.slice(SRC.length + 1)
      assert.deepEqual(
        namesForbiddenCall(relative, readFileSync(file, 'utf8')),
        [],
        `${relative} names a review call that only the writer may name`,
      )
    }
  })

  it('catches every way of naming one in an ordinary file', () => {
    for (const bad of [
      'await writer.submitReview({ reviewId: 1, event: "COMMENT" })',
      'await postHeldApproval(input)',
      'const w = deps.approvalWriter()',
      'const f = writer.dismissReview',
      "writer['deletePendingReview'](x)",
      'const { submitReview } = writer',
      'await writer.createApprovalReview(input)',
      "writer['createApprovalReview']",
      'await writer.createChangesReview(input)',
      "writer['createChangesReview']",
      'const { createChangesReview } = writer',
    ]) {
      assert.equal(namesForbiddenCall('core/other.ts', bad).length, 1, bad)
    }
  })

  it('lets the approval and the withdrawal be named only by their own files', () => {
    assert.deepEqual(
      namesForbiddenCall(join('core', 'publisher.ts'), 'await writer.createApprovalReview(x)'),
      [],
    )
    assert.equal(
      namesForbiddenCall(join('core', 'publisher.ts'), 'await writer.dismissReview(x)').length,
      1,
    )
    assert.deepEqual(
      namesForbiddenCall(join('core', 'withdraw.ts'), 'await writer.dismissReview(x)'),
      [],
    )
    assert.equal(
      namesForbiddenCall(join('core', 'withdraw.ts'), 'await writer.createApprovalReview(x)')
        .length,
      1,
    )
    assert.equal(
      namesForbiddenCall(join('core', 'headMovePass.ts'), 'await postHeldApproval(x)').length,
      1,
    )
    assert.deepEqual(
      namesForbiddenCall(join('core', 'approvalHolds.ts'), 'await postHeldApproval(x)'),
      [],
    )
    for (const file of [join('core', 'headMovePass.ts'), join('core', 'publishStep.ts')]) {
      assert.equal(namesForbiddenCall(file, 'writer.createApprovalReview(x)').length, 1, file)
      assert.equal(namesForbiddenCall(file, 'writer.dismissReview(x)').length, 1, file)
    }
  })

  it('lets only the publisher and the port name the request for changes call, and one more step hand its writer on', () => {
    const call = 'await writer.createChangesReview(x)'
    assert.deepEqual(namesForbiddenCall(join('core', 'publisher.ts'), call), [])
    // the writer that carries the call: the port builds it, the turn asks for it, the publish step carries it, the publisher receives it
    for (const file of [
      join('ports', 'app.ts'),
      join('core', 'ports.ts'),
      join('core', 'command-turn.ts'),
      join('core', 'publishStep.ts'),
      join('core', 'publisher.ts'),
    ]) {
      assert.deepEqual(namesForbiddenCall(file, 'const w = deps.requestWriter(gate)'), [], file)
    }
    for (const file of [
      join('core', 'headMovePass.ts'),
      join('core', 'command-start.ts'),
      join('core', 'postDraft.ts'),
      join('core', 'requestPass.ts'),
      join('core', 'changeRequests.ts'),
    ]) {
      assert.equal(namesForbiddenCall(file, 'const w = deps.requestWriter(gate)').length, 1, file)
    }
    assert.deepEqual(namesForbiddenCall(join('ports', 'app.ts'), call), [])
    for (const file of [
      join('core', 'changeRequests.ts'),
      join('core', 'requestPass.ts'),
      join('core', 'headMovePass.ts'),
      join('core', 'publishStep.ts'),
      join('core', 'postDraft.ts'),
      join('core', 'withdraw.ts'),
      join('core', 'approvalHolds.ts'),
      join('core', 'command-turn.ts'),
    ]) {
      assert.equal(namesForbiddenCall(file, call).length, 1, file)
    }
    // the clearing goes through withdraw.ts alone: the ledger, the pass, the publish step and the draft post never name it
    for (const file of [
      join('core', 'changeRequests.ts'),
      join('core', 'requestPass.ts'),
      join('core', 'headMovePass.ts'),
      join('core', 'publishStep.ts'),
      join('core', 'postDraft.ts'),
    ]) {
      assert.equal(namesForbiddenCall(file, 'writer.dismissReview(x)').length, 1, file)
    }
    assert.deepEqual(namesForbiddenCall(join('core', 'withdraw.ts'), 'writer.dismissReview(x)'), [])
    assert.equal(
      namesForbiddenCall(join('core', 'publisher.ts'), 'await writer.dismissReview(x)').length,
      1,
    )
  })

  it('lets only the post action and the port name the submit call and its writer', () => {
    for (const call of ['writer.submitPendingReview(x)', 'deps.submitWriter(gate)']) {
      for (const file of [join('core', 'other.ts'), join('core', 'publisher.ts')]) {
        assert.equal(namesForbiddenCall(file, `await ${call}`).length, 1, `${file}: ${call}`)
      }
      assert.equal(
        namesForbiddenCall(join('ports', 'githubWriter.ts'), `await ${call}`).length,
        call.includes('submitWriter') ? 1 : 0,
        call,
      )
    }
    assert.equal(
      namesForbiddenCall(join('core', 'publisher.ts'), 'await writer.submitPendingReview(x)')
        .length,
      1,
    )
    assert.deepEqual(
      namesForbiddenCall(join('core', 'postDraft.ts'), 'await writer.submitPendingReview(x)'),
      [],
    )
    for (const call of ['writer.createApprovalReview(x)', 'writer.dismissReview(x)']) {
      assert.equal(namesForbiddenCall(join('core', 'postDraft.ts'), call).length, 1, call)
    }
  })

  it('lets the post command be named by the two actions that ask first, not by a command-line registry', () => {
    const registration = '  post: postDraftCommand,'
    assert.equal(namesForbiddenCall(join('core', 'commands.ts'), registration).length, 1)
    assert.equal(
      namesForbiddenCall(
        join('core', 'cli.ts'),
        "import { postDraftCommand } from './postDraft.js'",
      ).length,
      1,
    )
    assert.deepEqual(namesForbiddenCall(join('core', 'command-window.ts'), registration), [])
    assert.deepEqual(namesForbiddenCall(join('core', 'command-ui.ts'), registration), [])
    assert.equal(namesForbiddenCall(join('core', 'command-review.ts'), registration).length, 1)
  })

  it('leaves honest code, comments and the two allowed files alone', () => {
    for (const fine of [
      'await writer.createPendingReview(input)',
      '// never calls submitReview or deletePendingReview',
      '/* dismissReview is not used */',
      'const submitted = 1',
      'const approval = pick(writer, x)',
    ]) {
      assert.deepEqual(namesForbiddenCall('core/other.ts', fine), [], fine)
    }
    assert.deepEqual(
      namesForbiddenCall(join('ports', 'githubWriter.ts'), 'deletePendingReview(input) {}'),
      [],
    )
    assert.deepEqual(
      namesForbiddenCall(join('core', 'review-writer-types.ts'), 'deletePendingReview(i): X'),
      [],
    )
  })

  it('finds every guarded call where it is allowed, so the allow-list is not vacuous', () => {
    for (const [call, files] of Object.entries(GUARDED)) {
      for (const name of files) {
        assert.ok(
          new RegExp(`\\b${call}\\b`).test(readFileSync(join(SRC, name), 'utf8')),
          `${name} names ${call}`,
        )
      }
    }
  })
})

describe('only claimAndReview closes a reviewed job', () => {
  it('names the store call that closes a job in one file only: the turn that shares run and start', () => {
    const callers: string[] = []
    for (const file of sources(SRC)) {
      if (codeLines(readFileSync(file, 'utf8')).some((l) => /\.finish\(/.test(l))) {
        callers.push(file.slice(SRC.length + 1))
      }
    }
    assert.deepEqual(callers, [join('core', 'command-turn.ts')])
  })
})

describe('no code can get a writer that skips the last look', () => {
  it('is built in the port that hands writers out and nowhere else, inside `lastLook`', () => {
    for (const file of sources(SRC)) {
      const relative = file.slice(SRC.length + 1)
      if (relative === join('ports', 'githubWriter.ts')) continue
      const code = codeLines(readFileSync(file, 'utf8'))
        .filter((line) => !/^\s*import\b|makeWriter\?: typeof githubWriter/.test(line))
        .join('\n')
      const uses = code.match(/\bgithubWriter\b/g)?.length ?? 0
      if (relative !== join('ports', 'app.ts')) {
        assert.equal(uses, 0, `${relative} builds a writer of its own`)
        continue
      }
      assert.equal(uses, 1)
      assert.match(code, /lastLook\(\s*\(deps\.makeWriter \?\? githubWriter\)\(/)
    }
  })
})
