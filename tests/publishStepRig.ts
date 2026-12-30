// The rig the publish step's tests share: a scripted GitHub that answers the reads, a recording writer
// and the setup that wires them into a `PublishStepInput`.

import { DECISION_WORDS } from '../src/core/history.js'
import { DEFAULT_REQUEST_LEVELS } from '../src/core/changeRequest.js'
import type { RequestLevels } from '../src/core/changeRequest.js'
import type { Finding } from '../src/core/findings.js'
import type { ClearResult, ClearWhy } from '../src/core/changeRequests.js'
import type { PrState } from '../src/core/prState.js'
import { publishStep } from '../src/core/publishStep.js'
import type { PublishStepInput, PublishStepResult } from '../src/core/publishStep.js'
import type { StoredChangeRequest, StoredDismissal } from '../src/core/watch-ports.js'
import type { ApprovalMode, OwnPullRequests, PublishMode } from '../src/core/watch-scope.js'
import type { ReviewJob } from '../src/core/watch-types.js'
import { FakeGithub, json } from './fake-github.js'
import { finding } from './findingFixtures.js'
import { fakeWriter } from './fakeWriter.js'
import type { WriteResult } from '../src/core/review-writer-types.js'
import { panelRun } from './panelFixtures.js'
import type { PanelRun, PanelRunSpec } from './panelFixtures.js'
import { OWNER, TEAM_CORE, pullJson, sha } from './fixtures/github.js'
import type { PullOptions } from './fixtures/github.js'

export const HEAD = sha(0xa1)
export const NOW = 5_000_000
export const PULL = '/repos/acme/api/pulls/1$'
export const COMMITS = '/repos/acme/api/pulls/1/commits'
export const REVIEWS = '/repos/acme/api/pulls/1/reviews'

export const WORKFLOW_DIFF = [
  'diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml',
  'index 111..222 100644',
  '--- a/.github/workflows/ci.yml',
  '+++ b/.github/workflows/ci.yml',
  '@@ -1,2 +1,3 @@',
  ' name: ci',
  '+on: push',
  ' jobs:',
  '',
].join('\n')

/** A change to a file outside the ordinary source, test and documentation files. */
export const NOT_ORDINARY_DIFF = [
  'diff --git a/config/app.yml b/config/app.yml',
  'index 111..222 100644',
  '--- a/config/app.yml',
  '+++ b/config/app.yml',
  '@@ -1,2 +1,3 @@',
  ' name: app',
  '+mode: fast',
  ' end: true',
  '',
].join('\n')

export const JOB: ReviewJob = {
  jobId: 1,
  repo: { owner: 'acme', name: 'api' },
  number: 1,
  headSha: HEAD,
  baseSha: sha(0xb1),
  baseRef: 'main',
  title: 'a title',
  author: 'sam-author',
  via: 'user',
  asked: 0,
  defaultBranch: 'main',
}

export const outcomeOf = (o: PanelRunSpec = {}): PanelRun => panelRun({ ...o, head: HEAD })

/** A failure to answer a read with: a thrown error, a status, or a status with headers. */
export type Flaky = 'throws' | number | { status: number; headers: Record<string, string> }

export type Setup = {
  /** `[publishing] fix_first`. */
  fixFirst?: boolean
  /** The pull request as first read, and as read again right before writing. */
  pull?: PullOptions | 'throws' | 'missing' | 'junk'
  after?: PullOptions | 'throws' | 'gone' | undefined
  /** The pull request as read for the third time, right before a Comment is submitted; default what `after` says. */
  recheck?: PullOptions
  commits?: unknown
  reviews?: unknown
  /** The pull request's timeline; a number is a status. Default: nothing happened. */
  timeline?: unknown[] | number
  /** The reviews list from the first read after the write on (a lookup after a failed post); default what `reviews` says. The reads before it are the review's own look, and with requests on, the look for a request no record has. */
  reviewsLater?: unknown
  /** With requests on: the reviews list at the read right before the request is written (the look for a request no record has); default what `reviews` says. */
  reviewsAtOrphanLook?: unknown
  /** A `Link` header on that read: one that names a next page that cannot be followed cuts the list for a reason other than its length. */
  orphanLookLink?: string
  /** The reviews list from the second read after the write on (the second lookup, after a wait); default what `reviewsLater` says. */
  reviewsFinally?: unknown
  /** The pull request's own commit count; default the number of messages given (1 when none). */
  commitCount?: number | null
  /** Answers given, in order, to the first reads of the pull request (a status, or 'throws') before it answers normally. */
  pullFlaky?: Flaky[]
  /** The same, for the re-read right before writing. */
  afterFlaky?: Flaky[]
  commitsFlaky?: Flaky[]
  outcome?: PanelRun
  /** The text the panel's reviewer read, when it differs from what the publish step reads. */
  panelText?: { body: string; commitMessages: string[] }
  /** The title the queued job carries, which is the title the panel read. */
  jobTitle?: string
  /** How many times the owner asked for this head to be reviewed again; default 0. */
  asked?: number
  login?: string | null
  teamIds?: number[] | null
  paused?: boolean
  via?: ReviewJob['via']
  dry?: boolean
  /** The repository's `publish` setting at the start of the turn; default draft. */
  publish?: PublishMode
  /** What the state reader gives: a state, or a throw. Default: a state with nothing to say. */
  prState?: PrState | 'throws'
  /** What the pause switch and the configuration file say right before a Comment is submitted. */
  pausedLater?: boolean | 'throws'
  /** Whether the findings the review set aside as dismissed are still dismissed right before an approval is written; absent means the review set none aside. */
  dismissalsStand?: boolean | 'throws'
  publishLater?: PublishMode | null
  /** The skip lists the configuration has right before a Comment is posted; the defaults are the built-in label and no author. */
  skipLabelsLater?: string[]
  skipAuthorsLater?: string[]
  /** The repository's `approve` setting at the start of the turn, and in the configuration read right before writing. */
  approve?: boolean
  approveLater?: boolean
  /** The repository's `accept_stale_approval` at the start, and in the configuration read right before writing. */
  acceptStale?: boolean
  /** `footer_files`; null (the default) names every file. */
  footerFiles?: number | null
  footerStyle?: PublishStepInput['footerStyle']
  /** `fold_duplicates`; true (the default) posts findings the examiner linked as one entry. */
  foldDuplicates?: boolean
  /** `fold_nits`; true by default. */
  foldNits?: boolean
  /** `nit_detail`; "title" by default. */
  nitDetail?: 'short' | 'title' | 'full'
  /** `diagrams`; true by default. */
  diagrams?: boolean
  acceptStaleLater?: boolean
  /** The repository's `hold_for_others` (default on), at the start of the turn and as read again right before writing. */
  holdForOthers?: boolean
  holdForOthersLater?: boolean
  /** The repository's `approve_requires_full_read` when the review was decided (absent counts as true). */
  requireFullRead?: boolean
  /** The repository's `approve_requires_full_read` as the last look reads it again (default true). */
  requireFullReadLater?: boolean
  /** The repository's `lowered_holds_approval` when the review was decided (absent counts as false). */
  loweredHoldsApproval?: boolean
  /** The repository's `note_aside_holds_approval` when the review was decided (absent counts as true). */
  noteAsideHoldsApproval?: boolean
  /** The same setting as the last look reads it again; default what `noteAsideHoldsApproval` says. */
  noteAsideHoldsApprovalLater?: boolean
  /** The ids of the owner's notes as the last look reads them: default the notes the review set findings aside by; null or `throws` cannot be read. */
  noteIds?: readonly string[] | null | 'throws'
  /** The repository's `approval_mode` when the review was decided (absent counts as "balanced"). */
  approvalMode?: ApprovalMode
  /** The repository's `sensitive_files` and `unusual_files` when the review was decided (absent counts as "post"). */
  sensitiveFiles?: 'post' | 'hold'
  unusualFiles?: 'post' | 'hold'
  /** The owner's `prowlet approvals` switch at the start of the turn (default on), and right before writing. */
  ownerSwitch?: boolean
  ownerSwitchLater?: boolean | 'throws'
  /** The repository's pinned id (default the fixture's 5001); null for none. */
  pin?: string | null
  /** The repository's pinned id as read again at the last look; default what `pin` says, `throws` cannot be read. */
  pinLater?: string | null | 'throws'
  /** The state the reader gives from its second read on (the approval's last look); default what `prState` says. */
  prStateLater?: PrState | 'throws'
  /** What the approval record answers: the first time, or an earlier attempt's record; `throws` cannot be written. */
  logged?: 'logged' | 'already' | 'throws'
  /** Whether an approval record exists for the head when a found APPROVED review is claimed; default: only when `logged` is `already`. */
  approvalLogged?: boolean
  /** Replaces the code switch for the decision and the last look; default untouched, so approving is off. */
  approvalSwitch?: boolean
  /** The pull request's live ledger row (`throws`: the ledger cannot be read); absent: the step has no ledger at all. */
  requestRow?: StoredChangeRequest | null | 'throws'
  /** The review ids of PRowlet's own requests; default the live row's review id. */
  requestIds?: readonly number[]
  /** The look at whether the request is still on GitHub fails. */
  refreshFails?: boolean
  /** The owner dismissed PRowlet's request on GitHub by hand and has not asked for a review since. */
  ownerDismissed?: boolean | 'throws'
  /** What taking the request back answers; default `cleared`. A `cleared` answer leaves no row behind. */
  clearAnswer?: ClearResult
  /** The repository's `request_changes` in the configuration read right before writing (default off). */
  requestChanges?: boolean
  /** The repository's `request_changes` at the start of the turn; default what `requestChanges` says. */
  requestsEnabled?: boolean
  /** The levels the entry sets at the start of the turn, and as the last look reads them again (default the defaults). */
  requestLevels?: RequestLevels
  requestLevelsLater?: RequestLevels
  /** The owner's `prowlet request-changes` switch at the start of the turn (default on), and right before writing. */
  requestSwitch?: boolean
  requestSwitchLater?: boolean | 'throws'
  /** What the request's ledger row answers: the first time, or an earlier attempt's row; `throws` cannot be written. */
  requestLogged?: 'logged' | 'already' | 'throws'
  /** What settling the row of a request that was never made answers; defaults to true. */
  notMade?: boolean | 'throws'
  /** Whether a request in this repository could not be taken back; `throws` cannot be read. */
  requestStuck?: boolean | 'throws'
  /** Whether the owner was already told the pull request has more reviews than PRowlet reads. */
  cutToldBefore?: boolean
  /** Every sentence asked about was already told for this pull request. */
  toldBefore?: boolean
  /** Whether the owner was told of the review asked about; `throws` cannot be read. */
  told?: boolean | 'throws'
  /** The owner's dismissals as read right before the request is written; `throws` cannot be read. */
  dismissalsNow?: readonly StoredDismissal[] | 'throws'
  /** What the request call answers; default review 4242. */
  requestAnswer?: WriteResult<{ reviewId: number }>
  /** Builds the step without the request writer. */
  noRequestWriter?: boolean
  /** The queued job's author; the pull request's own is `pull.author`. */
  author?: string
  /** What `own_pull_requests` says for the repository at the start of the turn, and as read again right before writing. */
  ownPulls?: OwnPullRequests
  ownPullsLater?: OwnPullRequests
  /** The slug GitHub gives for the owner's requested team (a made-up value, to prove it is cleaned). */
  teamSlug?: unknown
  /** Replaces the pull request's `requested_teams` outright. */
  requestedTeams?: unknown
}

/** A pull request whose state has nothing to report. */
export const CLEAR_STATE: PrState = {
  headSha: HEAD,
  baseRef: 'main',
  state: 'open',
  draft: false,
  conflicts: 'clean',
  behind: false,
  requiresUpToDate: 'no',
  checks: 'passing',
  mergeGates: false,
  requiredWorkflow: null,
  checkUnclassified: false,
  staleApprovalRule: 'on',
  changeRequestedBy: [],
}

export function build(over: Setup = {}) {
  const gh = new FakeGithub()
  const cleared: { row: StoredChangeRequest; why: ClearWhy }[] = []
  const refreshed = { count: 0 }
  const fixedNoted: { row: StoredChangeRequest; keys: readonly string[] }[] = []
  const order: string[] = []
  const recorded: number[] = []
  const notMades: string[] = []
  const requestLogs: { repositoryId: string; findingKeys: readonly string[]; headSha?: string }[] =
    []
  let stuckReads = 0
  const tookBackLines: string[] = []
  let gone = false
  const w = fakeWriter()
  w.changeWith(() => {
    order.push('request written')
    return over.requestAnswer ?? { ok: true, reviewId: 4242 }
  })
  const built = { writers: 0 }
  let reads = 0
  const first = over.pull ?? { head: HEAD }
  const sleeps: number[] = []
  const logs: string[] = []
  let stateReads = 0
  const flaky = (list: Flaky[] | undefined) => {
    const next = list?.shift()
    if (next === 'throws') throw new Error('boom')
    if (next === undefined) return undefined
    return typeof next === 'number'
      ? json(next, { message: 'x' })
      : json(next.status, { message: 'x' }, next.headers)
  }
  const given = Array.isArray(over.commits) ? over.commits.length : 1
  const count = over.commitCount === undefined ? given : over.commitCount
  gh.on(PULL, () => {
    const failed = flaky(reads > 0 ? over.afterFlaky : over.pullFlaky)
    if (failed !== undefined) return failed
    const nth = reads++
    const later = over.after ?? first
    const wanted = nth === 0 ? first : nth === 1 ? later : (over.recheck ?? later)
    if (wanted === 'throws') throw new Error('boom')
    if (wanted === 'missing' || wanted === 'gone') return json(404, { message: 'Not Found' })
    if (wanted === 'junk') return json(200, { nothing: 'useful' })
    const body = pullJson({ head: HEAD, ...wanted }) as Record<string, unknown>
    if (over.requestedTeams !== undefined) body['requested_teams'] = over.requestedTeams
    if (over.teamSlug !== undefined) {
      body['requested_teams'] = [{ id: TEAM_CORE, slug: over.teamSlug, name: 'Core' }]
    }
    if (count === null) delete body['commits']
    else body['commits'] = count
    return json(200, body)
  })
  gh.on(COMMITS, (path) => {
    const failed = flaky(over.commitsFlaky)
    if (failed !== undefined) return failed
    const all = over.commits ?? [{ commit: { message: 'a change' } }]
    if (!Array.isArray(all)) return json(200, all)
    const page = Number(/[?&]page=(\d+)/.exec(path)?.[1] ?? 1)
    return json(200, all.slice((page - 1) * 100, page * 100))
  })
  gh.on('/repos/acme/api/issues/', () =>
    typeof over.timeline === 'number'
      ? json(over.timeline, { message: 'x' })
      : json(200, over.timeline ?? []),
  )
  let reviewReads = 0
  gh.on(REVIEWS, (path) => {
    // the pages of one list belong to one read
    const nth =
      /[?&]page=(\d+)/.exec(path)?.[1] === '1' ? reviewReads++ : Math.max(0, reviewReads - 1)
    // The last look of an approval or a request reads the reviews once more (the owner's own words), and a request
    // once more after that (the look for a request no record has), so the lists that follow the write start later.
    const asking = over.requestChanges === true
    const before = asking ? 3 : over.approve === true ? 2 : 1
    const listed =
      (asking && nth === 2 ? over.reviewsAtOrphanLook : undefined) ??
      (nth >= before + 1 ? over.reviewsFinally : undefined) ??
      (nth >= before ? over.reviewsLater : undefined) ??
      over.reviews
    const link = asking && nth === 2 ? over.orphanLookLink : undefined
    return json(200, listed ?? [], link === undefined ? undefined : { link })
  })
  const input: PublishStepInput = {
    // the goldens built on this rig are the names alone; the fuller footer has its own tests
    footerStyle: over.footerStyle ?? 'names',
    footerFiles: over.footerFiles ?? null,
    foldDuplicates: over.foldDuplicates ?? true,
    foldNits: over.foldNits ?? true,
    ...(over.fixFirst === undefined ? {} : { fixFirst: over.fixFirst }),
    nitDetail: over.nitDetail ?? 'title',
    diagrams: over.diagrams ?? true,
    job: {
      ...JOB,
      via: over.via ?? 'user',
      asked: over.asked ?? 0,
      ...(over.author === undefined ? {} : { author: over.author }),
      ...(over.jobTitle === undefined ? {} : { title: over.jobTitle }),
    },
    ...(over.outcome ?? outcomeOf()),
    ...(over.panelText === undefined ? {} : { pullText: over.panelText }),
    dry: over.dry ?? false,
    publish: over.publish ?? 'draft',
    ...(over.ownPulls === undefined ? {} : { ownPulls: over.ownPulls }),
    readState: () => {
      const wanted = stateReads++ === 0 ? over.prState : (over.prStateLater ?? over.prState)
      return wanted === 'throws'
        ? Promise.reject(new Error('boom'))
        : Promise.resolve(wanted ?? CLEAR_STATE)
    },
    approval: {
      approve: over.approve ?? false,
      repositoryPin: over.pin === undefined ? '5001' : over.pin,
      acceptStaleApproval: over.acceptStale ?? false,
      holdForOthers: over.holdForOthers ?? true,
      ...(over.requireFullRead === undefined ? {} : { requireFullRead: over.requireFullRead }),
      ...(over.loweredHoldsApproval === undefined
        ? {}
        : { loweredHoldsApproval: over.loweredHoldsApproval }),
      ...(over.noteAsideHoldsApproval === undefined
        ? {}
        : { noteAsideHoldsApproval: over.noteAsideHoldsApproval }),
      ...(over.approvalMode === undefined ? {} : { approvalMode: over.approvalMode }),
      ...(over.sensitiveFiles === undefined ? {} : { sensitiveFiles: over.sensitiveFiles }),
      ...(over.unusualFiles === undefined ? {} : { unusualFiles: over.unusualFiles }),
      ownerSwitch: over.ownerSwitch ?? true,
      pinNow: () => {
        if (over.pinLater === 'throws') throw new Error('the state cannot be read')
        return over.pinLater === undefined
          ? over.pin === undefined
            ? '5001'
            : over.pin
          : over.pinLater
      },
      ownerSwitchNow: () => {
        if (over.ownerSwitchLater === 'throws') throw new Error('the state cannot be read')
        return over.ownerSwitchLater ?? over.ownerSwitch ?? true
      },
      logApproval: () => {
        if (over.logged === 'throws') throw new Error('the state cannot be written')
        logs.push('logged')
        return over.logged ?? 'logged'
      },
      approvalLogged: () => over.approvalLogged ?? over.logged === 'already',
      ...(over.approvalSwitch === undefined ? {} : { switchOverride: over.approvalSwitch }),
    },
    ...(over.requestRow === undefined &&
    over.requestsEnabled === undefined &&
    over.requestChanges === undefined
      ? {}
      : {
          requests: {
            enabled: over.requestsEnabled ?? over.requestChanges ?? false,
            levels: over.requestLevels ?? DEFAULT_REQUEST_LEVELS,
            ownerSwitch: over.requestSwitch ?? true,
            ownerSwitchNow: () => {
              if (over.requestSwitchLater === 'throws') throw new Error('the state cannot be read')
              return over.requestSwitchLater ?? over.requestSwitch ?? true
            },
            stuck: () => {
              stuckReads++
              if (over.requestStuck === 'throws') throw new Error('the ledger cannot be read')
              return over.requestStuck === true
            },
            toldBefore: () => over.cutToldBefore === true || over.toldBefore === true,
            told: () => {
              if (over.told === 'throws') throw new Error('the notices cannot be read')
              return over.told === true
            },
            dismissalsNow: () => {
              if (over.dismissalsNow === 'throws') throw new Error('the dismissals cannot be read')
              return over.dismissalsNow ?? []
            },
            log: (row: {
              repositoryId: string
              findingKeys: readonly string[]
              headSha?: string
            }) => {
              if (over.requestLogged === 'throws') throw new Error('the state cannot be written')
              order.push('request logged')
              requestLogs.push(row)
              return over.requestLogged ?? 'logged'
            },
            record: (reviewId: number) => {
              order.push('request recorded')
              recorded.push(reviewId)
              return true
            },
            notMade: () => {
              if (over.notMade === 'throws') throw new Error('the ledger cannot be written')
              notMades.push('settled')
              return over.notMade ?? true
            },
            tookBack: (event: string) => {
              tookBackLines.push(event)
            },
            live: () => {
              if (over.requestRow === 'throws') throw new Error('the ledger cannot be read')
              return gone ? null : over.requestRow === undefined ? null : over.requestRow
            },
            rowForHead: () => {
              if (over.requestLogged === 'throws') throw new Error('the ledger cannot be used')
              return over.requestLogged === 'already'
            },
            ids: () => {
              if (over.requestRow === 'throws') throw new Error('the ledger cannot be read')
              const row = over.requestRow
              return (
                over.requestIds ??
                (row === null || row === undefined || row.reviewId === null ? [] : [row.reviewId])
              )
            },
            refresh: () => {
              refreshed.count++
              return over.refreshFails === true
                ? Promise.reject(new Error('the reviews cannot be read'))
                : Promise.resolve()
            },
            dismissedByOwner: () => {
              if (over.ownerDismissed === 'throws') throw new Error('the ledger cannot be read')
              return over.ownerDismissed === true
            },
            noteFixed: (row: StoredChangeRequest, keys: readonly string[]) => {
              fixedNoted.push({ row, keys })
            },
            clear: (row: StoredChangeRequest, why: ClearWhy) => {
              cleared.push({ row, why })
              const answer: ClearResult = over.clearAnswer ?? { kind: 'cleared' }
              if (answer.kind === 'cleared') gone = true
              return Promise.resolve(answer)
            },
          },
        }),
    ...(over.dismissalsStand === undefined
      ? {}
      : {
          dismissalsStandNow: () => {
            if (over.dismissalsStand === 'throws') throw new Error('the dismissals cannot be read')
            return over.dismissalsStand === true
          },
        }),
    noteIdsNow: () => {
      if (over.noteIds === 'throws') return Promise.reject(new Error('the notes cannot be read'))
      if (over.noteIds === null) return Promise.resolve(null)
      const given = (over.outcome ?? outcomeOf()).panel.noteAside ?? []
      return Promise.resolve(new Set(over.noteIds ?? given.map((one) => one.noteId)))
    },
    pausedNow: () => {
      if (over.pausedLater === 'throws') throw new Error('the state cannot be read')
      return over.pausedLater ?? false
    },
    readPostSettings: () =>
      Promise.resolve(
        over.publishLater === null
          ? null
          : {
              publish: over.publishLater ?? over.publish ?? 'draft',
              approve: over.approveLater ?? over.approve ?? false,
              acceptStaleApproval: over.acceptStaleLater ?? over.acceptStale ?? false,
              holdForOthers: over.holdForOthersLater ?? over.holdForOthers ?? true,
              approveRequiresFullRead: over.requireFullReadLater ?? true,
              loweredHoldsApproval: false,
              noteAsideHoldsApproval:
                over.noteAsideHoldsApprovalLater ?? over.noteAsideHoldsApproval ?? true,
              refutedHoldsApproval: 'lens',
              approvalMode: over.approvalMode ?? 'balanced',
              requestChanges: over.requestChanges ?? false,
              requestLevels:
                over.requestLevelsLater ?? over.requestLevels ?? DEFAULT_REQUEST_LEVELS,
              skipLabels: over.skipLabelsLater ?? ['no-ai-review'],
              skipAuthors: over.skipAuthorsLater ?? [],
              ownPullRequests: over.ownPullsLater ?? over.ownPulls ?? 'off',
            },
      ),
    state: {
      login: over.login === undefined ? OWNER : over.login,
      teamIds: over.teamIds === undefined ? [TEAM_CORE] : over.teamIds,
      paused: over.paused ?? false,
      ownAsks: {},
    },
    notified: { jobId: 1, repo: 'acme/api', number: 1, headSha: HEAD, title: 'a title' },
    now: NOW,
    clock: { now: () => NOW },
    http: gh,
    writer: () => {
      built.writers++
      return w.writer
    },
    ...(over.noRequestWriter === true ? {} : { requestWriter: () => w.writer }),
    sleep: (ms) => {
      sleeps.push(ms)
      return Promise.resolve()
    },
  }
  return {
    input,
    gh,
    w,
    built,
    sleeps,
    logs,
    cleared,
    fixedNoted,
    refreshed,
    order,
    recorded,
    notMades,
    requestLogs,
    stuckReads: () => stuckReads,
    tookBackLines,
    step: () => publishStep(input),
  }
}

/** The decision's reason, read back from the clause that ends a step's note. */
export const reasonOf = (step: PublishStepResult): string | undefined => {
  const why = step.note.split('; ').at(-1)
  return Object.entries(DECISION_WORDS).find(([, words]) => words === why)?.[0]
}
export const blocker = (id = 'b1'): Finding => finding(id, { severity: 'blocker' })
export const nit = (id = 'n1'): Finding => finding(id, { severity: 'nit' })
export const major = (id = 'm1'): Finding => finding(id, { severity: 'major' })

export const DELETION_DIFF = [
  'diff --git a/old.txt b/old.txt',
  'deleted file mode 100644',
  '--- a/old.txt',
  '+++ /dev/null',
  '@@ -1 +0,0 @@',
  '-gone',
  '',
].join('\n')
