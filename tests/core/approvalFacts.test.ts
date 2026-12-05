import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { readApprovalFacts } from '../../src/core/approvalFacts.js'

const repo = (owner: string, name: string, id: number, fork = false): Record<string, unknown> => ({
  id,
  name,
  full_name: `${owner}/${name}`,
  fork,
  owner: { login: owner },
})

const pull = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  number: 7,
  author_association: 'MEMBER',
  head: { sha: 'a'.repeat(40), ref: 'topic', repo: repo('Acme', 'Widgets', 1001) },
  base: { sha: 'b'.repeat(40), ref: 'main', repo: repo('Acme', 'Widgets', 1001) },
  ...over,
})

const FAILED = { ok: false, reason: 'unreadable' }

describe('approval facts', () => {
  it('reads a same-repository pull request', () => {
    assert.deepEqual(readApprovalFacts(pull()), {
      ok: true,
      facts: {
        authorAssociation: 'MEMBER',
        fork: false,
        headRepository: 'Acme/Widgets',
        baseRepositoryId: '1001',
      },
    })
  })

  it('compares owner and name without regard to case', () => {
    const r = readApprovalFacts(pull({ head: { repo: repo('acme', 'widgets', 1001) } }))
    assert.equal(r.ok && r.facts.fork, false)
  })

  it('calls a fork pull request a fork', () => {
    const r = readApprovalFacts(
      pull({
        author_association: 'CONTRIBUTOR',
        head: { repo: repo('stranger', 'Widgets', 2002, true) },
      }),
    )
    assert.deepEqual(r, {
      ok: true,
      facts: {
        authorAssociation: 'CONTRIBUTOR',
        fork: true,
        headRepository: 'stranger/Widgets',
        baseRepositoryId: '1001',
      },
    })
  })

  it('calls a head repository with a different id a fork even when the names match', () => {
    const facts = readApprovalFacts(
      pull({ head: { sha: 'a'.repeat(40), ref: 'topic', repo: repo('Acme', 'Widgets', 2002) } }),
    )
    assert.equal(facts.ok && facts.facts.fork, true)
  })

  it('calls a flagged fork a fork even when the names match', () => {
    const r = readApprovalFacts(pull({ head: { repo: repo('Acme', 'Widgets', 1001, true) } }))
    assert.equal(r.ok && r.facts.fork, true)
  })

  it('calls a deleted head repository a fork', () => {
    const r = readApprovalFacts(pull({ head: { sha: 'a'.repeat(40), repo: null } }))
    assert.deepEqual(r, {
      ok: true,
      facts: {
        authorAssociation: 'MEMBER',
        fork: true,
        headRepository: null,
        baseRepositoryId: '1001',
      },
    })
  })

  it('is a fork when it is unsure about the head', () => {
    for (const head of [
      undefined,
      'x',
      { repo: { id: 1, full_name: 'Acme/Widgets' } },
      { repo: { ...repo('Acme', 'Widgets', 1001), fork: 'no' } },
      { repo: { ...repo('Acme', 'Widgets', 1001), owner: null } },
      { repo: { ...repo('Acme', 'Widgets', 1001), full_name: '' } },
    ]) {
      const r = readApprovalFacts(pull({ head }))
      assert.equal(r.ok && r.facts.fork, true, JSON.stringify(head))
    }
  })

  it('is a fork when the base was renamed since the head was made', () => {
    const r = readApprovalFacts(
      pull({
        base: { repo: repo('NewOwner', 'Widgets', 1001) },
        head: { repo: repo('Acme', 'Widgets', 1001) },
      }),
    )
    assert.equal(r.ok && r.facts.fork, true)
    assert.equal(r.ok && r.facts.baseRepositoryId, '1001')
  })

  it('reads an association it does not know as unknown', () => {
    for (const value of ['SUPERUSER', 'member', 7, null, undefined]) {
      const r = readApprovalFacts(pull({ author_association: value }))
      assert.equal(r.ok && r.facts.authorAssociation, 'unknown', String(value))
    }
    const all = [
      'OWNER',
      'COLLABORATOR',
      'FIRST_TIMER',
      'FIRST_TIME_CONTRIBUTOR',
      'MANNEQUIN',
      'NONE',
    ]
    for (const value of all) {
      const r = readApprovalFacts(pull({ author_association: value }))
      assert.equal(r.ok && r.facts.authorAssociation, value)
    }
  })

  it('fails when the base repository id is missing, a string, or not a positive integer', () => {
    for (const id of [undefined, '1001', 0, -3, 1.5, null, Number.MAX_VALUE]) {
      const base = { repo: { ...repo('Acme', 'Widgets', 1), id } }
      assert.deepEqual(readApprovalFacts(pull({ base })), FAILED, String(id))
    }
  })

  it('fails when the base repository or its name cannot be read', () => {
    assert.deepEqual(readApprovalFacts(pull({ base: { repo: null } })), FAILED)
    assert.deepEqual(readApprovalFacts(pull({ base: undefined })), FAILED)
    assert.deepEqual(
      readApprovalFacts(pull({ base: { repo: { id: 5, owner: { login: 'Acme' } } } })),
      FAILED,
    )
  })

  it('fails on anything that is not an object', () => {
    for (const value of [null, undefined, 'pull', 4, [], true]) {
      assert.deepEqual(readApprovalFacts(value), FAILED)
    }
  })
})
