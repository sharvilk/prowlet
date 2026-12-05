// The facts about a pull request that the publication policy needs and `PullFacts` does not carry,
// read from the REST pull-request JSON. The publish step reads every pull request through it. It fails closed: a field that is
// missing or the wrong shape is never replaced by a default that looks trusted. Where the answer
// is "unsure", the fork flag says fork and the association says unknown.

import { asciiLower } from './marker.js'

export type AuthorAssociation =
  | 'OWNER'
  | 'MEMBER'
  | 'COLLABORATOR'
  | 'CONTRIBUTOR'
  | 'FIRST_TIME_CONTRIBUTOR'
  | 'FIRST_TIMER'
  | 'MANNEQUIN'
  | 'NONE'
  | 'unknown'

export type ApprovalFacts = {
  /** GitHub's `author_association`; `unknown` for anything else, including a missing field. */
  authorAssociation: AuthorAssociation
  /** True when the head is not plainly a branch of the base repository (and when unsure). */
  fork: boolean
  /** The head repository's `owner/name` as GitHub spelled it; null when it is deleted or unreadable. */
  headRepository: string | null
  /** The base repository's numeric id, as a string (the form the policy compares). */
  baseRepositoryId: string
}

/** `unreadable`: the base repository or its id could not be read, so nothing can be compared. */
export type ApprovalFactsResult =
  { ok: true; facts: ApprovalFacts } | { ok: false; reason: 'unreadable' }

const ASSOCIATIONS: ReadonlySet<string> = new Set<AuthorAssociation>([
  'OWNER',
  'MEMBER',
  'COLLABORATOR',
  'CONTRIBUTOR',
  'FIRST_TIME_CONTRIBUTOR',
  'FIRST_TIMER',
  'MANNEQUIN',
  'NONE',
])

type Obj = Record<string, unknown>

function asObj(value: unknown): Obj | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Obj)
    : null
}

function nonEmpty(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null
}

function ownerOf(repo: Obj): string | null {
  const owner = asObj(repo.owner)
  return owner === null ? null : nonEmpty(owner.login)
}

export function readApprovalFacts(pull: unknown): ApprovalFactsResult {
  const root = asObj(pull)
  const base = asObj(root?.base)
  const baseRepo = asObj(base?.repo)
  if (baseRepo === null) return { ok: false, reason: 'unreadable' }

  const id = baseRepo.id
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) {
    return { ok: false, reason: 'unreadable' }
  }
  const baseName = nonEmpty(baseRepo.full_name)
  if (baseName === null) return { ok: false, reason: 'unreadable' }

  const association = root?.author_association
  const authorAssociation: AuthorAssociation =
    typeof association === 'string' && ASSOCIATIONS.has(association)
      ? (association as AuthorAssociation)
      : 'unknown'

  const headRepo = asObj(asObj(root?.head)?.repo)
  const headName = headRepo === null ? null : nonEmpty(headRepo.full_name)
  let fork = true
  if (headRepo !== null && headName !== null && headRepo.fork === false) {
    const headOwner = ownerOf(headRepo)
    const baseOwner = ownerOf(baseRepo)
    fork =
      headOwner === null ||
      baseOwner === null ||
      headRepo.id !== baseRepo.id ||
      asciiLower(headOwner) !== asciiLower(baseOwner) ||
      asciiLower(headName) !== asciiLower(baseName)
  }

  return {
    ok: true,
    facts: {
      authorAssociation,
      fork,
      headRepository: headName,
      baseRepositoryId: String(id),
    },
  }
}
