import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  DEFAULT_REPO_SETTINGS,
  DEFAULT_WATCH_CONFIG,
  ownPullRequestsFor,
  parseWatchConfig,
  resolveRepo,
  scopeOf,
  scopesOf,
  watchesNothing,
} from '../../src/core/watch-scope.js'
import type { WatchConfig } from '../../src/core/watch-scope.js'

function ok(raw: unknown): WatchConfig {
  const parsed = parseWatchConfig(raw)
  assert.ok(parsed.ok, parsed.ok ? '' : parsed.error)
  return parsed.config
}

function error(raw: unknown): string {
  const parsed = parseWatchConfig(raw)
  assert.ok(!parsed.ok, 'expected the configuration to be refused')
  return parsed.error
}

describe('the allow-list', () => {
  it('is empty by default: nothing is watched, for any repository', () => {
    for (const config of [DEFAULT_WATCH_CONFIG, ok(undefined), ok({})]) {
      assert.equal(watchesNothing(config), true)
      assert.equal(resolveRepo(config, 'acme/api').allowed, false)
      assert.equal(resolveRepo(config, 'octocat/anything').allowed, false)
    }
  })

  it('in list mode watches exactly the listed repositories and owner wildcards, in any case', () => {
    const config = ok({ repos: { 'Acme/API': {}, 'globex/*': {} } })
    assert.equal(watchesNothing(config), false)
    assert.equal(resolveRepo(config, 'acme/api').allowed, true)
    assert.equal(resolveRepo(config, 'globex/docs').allowed, true)
    assert.equal(resolveRepo(config, 'acme/web').allowed, false)
    assert.equal(resolveRepo(config, 'globex2/docs').allowed, false)
  })

  it('in all mode watches every repository where a review is requested, and keeps per-repository settings', () => {
    const config = ok({ watch: { allow: 'all' }, repos: { 'acme/api': { teams: false } } })
    assert.equal(watchesNothing(config), false)
    assert.equal(resolveRepo(config, 'anything/goes').allowed, true)
    assert.deepEqual(resolveRepo(config, 'anything/goes').settings, DEFAULT_REPO_SETTINGS)
    assert.equal(resolveRepo(config, 'acme/api').settings.teams, false)
  })

  it('lets an exact entry override its owner wildcard, and leaves approval off unless a repository turns it on', () => {
    const config = ok({
      repos: { 'acme/*': { teams: false }, 'acme/api': { teams: true, approve: true } },
    })
    assert.deepEqual(resolveRepo(config, 'acme/api').settings, {
      teams: true,
      approve: true,
      acceptStaleApproval: false,
      holdForOthers: true,
      publish: 'draft',
      approveRequiresFullRead: true,
      loweredHoldsApproval: false,
      noteAsideHoldsApproval: true,
      refutedHoldsApproval: 'lens',
      approvalMode: 'balanced',
      sensitiveFiles: 'post',
      unusualFiles: 'post',
      topup: 'for_approval',
      readDocsAndTests: true,
      firstReviewWaitMinutes: 5,
      requestChanges: false,
      requestLevels: { security: 'major', intent: 'blocker', other: 'blocker' },
    })
    assert.deepEqual(resolveRepo(config, 'acme/web').settings, {
      teams: false,
      approve: false,
      acceptStaleApproval: false,
      holdForOthers: true,
      publish: 'draft',
      approveRequiresFullRead: true,
      loweredHoldsApproval: false,
      noteAsideHoldsApproval: true,
      refutedHoldsApproval: 'lens',
      approvalMode: 'balanced',
      sensitiveFiles: 'post',
      unusualFiles: 'post',
      topup: 'for_approval',
      readDocsAndTests: true,
      firstReviewWaitMinutes: 5,
      requestChanges: false,
      requestLevels: { security: 'major', intent: 'blocker', other: 'blocker' },
    })
    assert.equal(DEFAULT_REPO_SETTINGS.approve, false)
    assert.equal(DEFAULT_REPO_SETTINGS.acceptStaleApproval, false)
    assert.equal(DEFAULT_REPO_SETTINGS.holdForOthers, true)
  })

  it('accept_stale_approval is the repository’s own key: false until it says true, and an exact entry repeats it', () => {
    const config = ok({
      repos: {
        'acme/*': { publish: 'post' },
        'acme/api': { approve: true },
        'acme/web': { accept_stale_approval: true },
      },
    })
    assert.equal(resolveRepo(config, 'acme/docs').settings.acceptStaleApproval, false)
    assert.equal(resolveRepo(config, 'acme/docs').settings.publish, 'post')
    assert.equal(
      resolveRepo(config, 'acme/api').settings.acceptStaleApproval,
      false,
      'an exact entry replaces the wildcard as a whole',
    )
    assert.equal(resolveRepo(config, 'acme/web').settings.acceptStaleApproval, true)
    assert.equal(
      resolveRepo(config, 'acme/web').settings.approve,
      false,
      'it does not turn approving on',
    )
    assert.equal(
      resolveRepo(ok({ watch: { allow: 'all' } }), 'x/y').settings.acceptStaleApproval,
      false,
    )
  })

  it('hold_for_others is on unless a named repository turns it off; true is allowed on a wildcard, false is not', () => {
    const config = ok({
      repos: {
        'acme/api': { approve: true, hold_for_others: false },
        'acme/web': { approve: true },
      },
    })
    assert.equal(resolveRepo(config, 'acme/api').settings.holdForOthers, false)
    assert.equal(resolveRepo(config, 'acme/web').settings.holdForOthers, true)
    assert.equal(resolveRepo(ok({ watch: { allow: 'all' } }), 'x/y').settings.holdForOthers, true)
    assert.equal(
      resolveRepo(ok({ repos: { 'acme/*': { hold_for_others: true } } }), 'acme/z').settings
        .holdForOthers,
      true,
    )
    assert.match(
      error({ repos: { 'acme/*': { hold_for_others: false } } }),
      /hold_for_others' is not allowed on an owner\/\* entry/,
    )
    assert.match(
      error({ repos: { 'acme/api': { hold_for_others: 'no' } } }),
      /repos\.acme\/api\.hold_for_others' must be true or false/,
    )
  })

  it('refuses approve = true and accept_stale_approval on an owner/* entry: approval is a choice for one named repository', () => {
    assert.match(
      error({ repos: { 'acme/*': { approve: true } } }),
      /'repos\.acme\/\*\.approve' is not allowed on an owner\/\* entry/,
    )
    for (const v of [true, false]) {
      assert.match(
        error({ repos: { 'acme/*': { accept_stale_approval: v } } }),
        /accept_stale_approval' is not allowed on an owner\/\* entry/,
      )
    }
    // what stays allowed on a wildcard: teams, publish, and approve = false
    const ok2 = ok({ repos: { 'acme/*': { teams: false, publish: 'post', approve: false } } })
    assert.equal(resolveRepo(ok2, 'acme/api').settings.publish, 'post')
    assert.equal(resolveRepo(ok2, 'acme/api').settings.approve, false)
    // and an exact entry may approve
    assert.equal(
      resolveRepo(ok({ repos: { 'acme/api': { approve: true } } }), 'acme/api').settings.approve,
      true,
    )
  })

  it('posts only where a repository says publish = "post"; absent means draft', () => {
    assert.equal(DEFAULT_REPO_SETTINGS.publish, 'draft')
    const config = ok({
      repos: {
        'acme/*': { publish: 'post' },
        'acme/api': { publish: 'draft' },
        'acme/web': { teams: false },
        'globex/docs': { publish: 'post' },
        'initech/x': {},
      },
    })
    // the wildcard sets it for the owner's other repositories
    assert.equal(resolveRepo(config, 'acme/cli').settings.publish, 'post')
    // the exact entry wins, even when it says draft
    assert.equal(resolveRepo(config, 'acme/api').settings.publish, 'draft')
    // an exact entry that does not name the key does not inherit it from the wildcard
    assert.equal(resolveRepo(config, 'acme/web').settings.publish, 'draft')
    assert.equal(resolveRepo(config, 'globex/docs').settings.publish, 'post')
    assert.equal(resolveRepo(config, 'initech/x').settings.publish, 'draft')
    // all mode with no entry for the repository: draft
    const all = ok({ watch: { allow: 'all' }, repos: { 'acme/api': { publish: 'post' } } })
    assert.equal(resolveRepo(all, 'acme/api').settings.publish, 'post')
    assert.equal(resolveRepo(all, 'other/thing').settings.publish, 'draft')
  })

  it('refuses two entries that name one repository in different case', () => {
    assert.match(
      error({ repos: { 'Acme/API': { publish: 'post' }, 'acme/api': {} } }),
      /'acme\/api' is listed twice: repository names ignore case/,
    )
    assert.match(error({ repos: { 'acme/*': {}, 'ACME/*': {} } }), /listed twice/)
    // distinct repositories, and a wildcard beside an exact entry, are fine
    assert.ok(ok({ repos: { 'acme/api': {}, 'acme/web': {}, 'acme/*': {} } }))
    assert.equal(ok({ repos: { 'Acme/API': {} } }).repos[0]?.pattern, 'acme/api')
  })

  it('has no top-level default for publish', () => {
    assert.match(error({ publish: 'post' }), /unknown setting 'publish'/)
    assert.match(error({ watch: { publish: 'post' } }), /watch\.publish/)
  })

  it('always skips the no-ai-review label, whatever labels are added', () => {
    assert.deepEqual(ok({ skip: { labels: ['WIP'] } }).skipLabels, ['no-ai-review', 'wip'])
    assert.deepEqual(DEFAULT_WATCH_CONFIG.skipLabels, ['no-ai-review'])
  })

  it('names the entry that covers a repository, as the scope a first listing can cover', () => {
    const list = ok({ repos: { 'acme/api': {}, 'globex/*': {} } })
    assert.equal(scopeOf(list, 'acme/api'), 'acme/api')
    assert.equal(scopeOf(list, 'globex/docs'), 'globex/*')
    assert.equal(scopeOf(list, 'initech/x'), null)
    assert.deepEqual(scopesOf(list), ['acme/api', 'globex/*'])
    const all = ok({ watch: { allow: 'all' } })
    assert.equal(scopeOf(all, 'anything/at-all'), '*')
    assert.deepEqual(scopesOf(all), ['*'])
  })

  it('refuses what it does not understand instead of guessing', () => {
    assert.match(error('all'), /table/)
    assert.match(error({ watchh: {} }), /unknown setting 'watchh'/)
    assert.match(error({ watch: { allow: 'everything' } }), /allow/)
    assert.match(error({ watch: { allow: 'all', extra: 1 } }), /watch\.extra/)
    assert.match(error({ watch: { safety_net_search_minutes: 0 } }), /1 or more/)
    assert.match(error({ watch: { safety_net_search_minutes: 2.5 } }), /whole number/)
    const wide = parseWatchConfig({ watch: { safety_net_search_minutes: 100_000 } })
    assert.ok(wide.ok && wide.config.safetyNetMinutes === 100_000, 'no upper ceiling')
    assert.match(error({ repos: { '*/*': {} } }), /not a repository/)
    assert.match(error({ repos: { acme: {} } }), /not a repository/)
    assert.match(error({ repos: { 'acme/api': { approve: 'yes' } } }), /true or false/)
    for (const bad of ['yes', 'true', 1, 0, null, [true]]) {
      assert.match(
        error({ repos: { 'acme/api': { accept_stale_approval: bad } } }),
        /repos\.acme\/api\.accept_stale_approval' must be true or false/,
        String(bad),
      )
    }
    assert.match(error({ repos: { 'acme/api': { lane: 'draft' } } }), /repos\.acme\/api\.lane/)
    for (const bad of ['approve', 'POST', 'Draft', '', true, false, 1, null, ['post']]) {
      assert.match(
        error({ repos: { 'acme/api': { publish: bad } } }),
        /repos\.acme\/api\.publish' must be "post" or "draft"/,
        String(bad),
      )
    }
    assert.match(error({ skip: { labels: 'wip' } }), /list/)
  })

  it('reads approve_requires_full_read and topup per repository, true and for_approval by default', () => {
    const config = ok({
      repos: {
        'acme/api': { approve_requires_full_read: false, topup: 'never' },
        'acme/web': { topup: 'always' },
        'acme/*': { approve_requires_full_read: true },
      },
    })
    const api = resolveRepo(config, 'acme/api').settings
    assert.deepEqual([api.approveRequiresFullRead, api.topup], [false, 'never'])
    const web = resolveRepo(config, 'acme/web').settings
    assert.deepEqual([web.approveRequiresFullRead, web.topup], [true, 'always'])
    const other = resolveRepo(config, 'acme/other').settings
    assert.deepEqual([other.approveRequiresFullRead, other.topup], [true, 'for_approval'])
    assert.equal(DEFAULT_REPO_SETTINGS.approveRequiresFullRead, true)
    assert.equal(DEFAULT_REPO_SETTINGS.topup, 'for_approval')
  })

  it('reads read_docs_and_tests per repository, true by default, and allows both values on an owner wildcard', () => {
    const config = ok({
      repos: {
        'acme/api': { read_docs_and_tests: false },
        'acme/web': { read_docs_and_tests: true },
        'acme/*': { read_docs_and_tests: false },
      },
    })
    assert.equal(resolveRepo(config, 'acme/api').settings.readDocsAndTests, false)
    assert.equal(resolveRepo(config, 'acme/web').settings.readDocsAndTests, true)
    assert.equal(resolveRepo(config, 'acme/other').settings.readDocsAndTests, false)
    assert.equal(resolveRepo(ok({}), 'acme/api').settings.readDocsAndTests, true)
    assert.equal(DEFAULT_REPO_SETTINGS.readDocsAndTests, true)
    assert.equal(ok({ repos: { 'acme/*': { read_docs_and_tests: true } } }).allow, 'list')
  })

  it('rejects a read_docs_and_tests that is not true or false', () => {
    for (const bad of ['yes', 'false', 1, 0, null]) {
      assert.match(
        error({ repos: { 'acme/api': { read_docs_and_tests: bad } } }),
        /repos\.acme\/api\.read_docs_and_tests' must be true or false/,
        String(bad),
      )
    }
  })

  it('reads lowered_holds_approval per repository, false by default, and takes either value on an owner wildcard', () => {
    const config = ok({
      repos: {
        'acme/api': { lowered_holds_approval: true },
        'acme/web': { lowered_holds_approval: false },
        'acme/*': { lowered_holds_approval: true },
      },
    })
    assert.equal(resolveRepo(config, 'acme/api').settings.loweredHoldsApproval, true)
    assert.equal(resolveRepo(config, 'acme/web').settings.loweredHoldsApproval, false)
    assert.equal(resolveRepo(config, 'acme/other').settings.loweredHoldsApproval, true)
    assert.equal(resolveRepo(ok({}), 'acme/api').settings.loweredHoldsApproval, false)
    assert.equal(DEFAULT_REPO_SETTINGS.loweredHoldsApproval, false)
    for (const bad of ['yes', 'true', 1, 0, null]) {
      assert.match(
        error({ repos: { 'acme/api': { lowered_holds_approval: bad } } }),
        /repos\.acme\/api\.lowered_holds_approval' must be true or false/,
        String(bad),
      )
    }
    const wide = ok({ repos: { 'acme/*': { lowered_holds_approval: false } } })
    assert.equal(resolveRepo(wide, 'acme/api').settings.loweredHoldsApproval, false)
  })

  it('reads note_aside_holds_approval per repository, true by default, and refuses false on an owner wildcard', () => {
    const config = ok({
      repos: {
        'acme/api': { note_aside_holds_approval: false },
        'acme/web': { note_aside_holds_approval: true },
        'acme/*': { note_aside_holds_approval: true },
      },
    })
    assert.equal(resolveRepo(config, 'acme/api').settings.noteAsideHoldsApproval, false)
    assert.equal(resolveRepo(config, 'acme/web').settings.noteAsideHoldsApproval, true)
    assert.equal(resolveRepo(config, 'acme/other').settings.noteAsideHoldsApproval, true)
    assert.equal(resolveRepo(ok({}), 'acme/api').settings.noteAsideHoldsApproval, true)
    assert.equal(DEFAULT_REPO_SETTINGS.noteAsideHoldsApproval, true)
    for (const bad of ['yes', 'true', 1, 0, null]) {
      assert.match(
        error({ repos: { 'acme/api': { note_aside_holds_approval: bad } } }),
        /repos\.acme\/api\.note_aside_holds_approval' must be true or false/,
        String(bad),
      )
    }
    assert.match(
      error({ repos: { 'acme/*': { note_aside_holds_approval: false } } }),
      /'repos\.acme\/\*\.note_aside_holds_approval' is not allowed on an owner\/\* entry/,
    )
  })

  it('reads approval_mode per repository, "balanced" by default, and allows only "strict" on an owner wildcard', () => {
    const config = ok({
      repos: {
        'acme/api': { approval_mode: 'strict' },
        'acme/web': { approval_mode: 'balanced' },
        'acme/*': { approval_mode: 'strict' },
      },
    })
    assert.equal(resolveRepo(config, 'acme/api').settings.approvalMode, 'strict')
    assert.equal(resolveRepo(config, 'acme/web').settings.approvalMode, 'balanced')
    assert.equal(resolveRepo(config, 'acme/other').settings.approvalMode, 'strict')
    // An exact entry decides for its repository; a pattern is not inherited by it.
    assert.equal(
      resolveRepo(
        ok({ repos: { 'acme/*': { approval_mode: 'strict' }, 'acme/api': {} } }),
        'acme/api',
      ).settings.approvalMode,
      'balanced',
    )
    for (const loose of ['balanced', 'lenient']) {
      assert.match(
        error({ repos: { 'acme/*': { approval_mode: loose } } }),
        /repos\.acme\/\*\.approval_mode' can only be "strict" on an owner\/\* entry/,
      )
    }
    assert.equal(resolveRepo(ok({}), 'acme/api').settings.approvalMode, 'balanced')
    assert.equal(DEFAULT_REPO_SETTINGS.approvalMode, 'balanced')
    for (const bad of ['Strict', 'relaxed', '', true, 1, ['strict']]) {
      assert.match(
        error({ repos: { 'acme/api': { approval_mode: bad } } }),
        /repos\.acme\/api\.approval_mode' must be "strict", "balanced" or "lenient"/,
      )
    }
  })

  it('reads refuted_holds_approval per repository, "lens" by default, and allows both values on an owner wildcard', () => {
    const config = ok({
      repos: {
        'acme/api': { refuted_holds_approval: 'all' },
        'acme/web': { refuted_holds_approval: 'lens' },
        'acme/*': { refuted_holds_approval: 'all' },
      },
    })
    assert.equal(resolveRepo(config, 'acme/api').settings.refutedHoldsApproval, 'all')
    assert.equal(resolveRepo(config, 'acme/web').settings.refutedHoldsApproval, 'lens')
    assert.equal(resolveRepo(config, 'acme/other').settings.refutedHoldsApproval, 'all')
    assert.equal(resolveRepo(ok({}), 'acme/api').settings.refutedHoldsApproval, 'lens')
    assert.equal(DEFAULT_REPO_SETTINGS.refutedHoldsApproval, 'lens')
    for (const bad of ['trace', 'All', '', true, false, 1, null]) {
      assert.match(
        error({ repos: { 'acme/api': { refuted_holds_approval: bad } } }),
        /repos\.acme\/api\.refuted_holds_approval' must be "lens" or "all"/,
        String(bad),
      )
    }
  })

  it('reads sensitive_files and unusual_files per repository, "post" by default, and allows both values on an owner wildcard', () => {
    const config = ok({
      repos: {
        'acme/api': { sensitive_files: 'hold', unusual_files: 'post' },
        'acme/web': { unusual_files: 'hold' },
        'acme/*': { sensitive_files: 'hold' },
      },
    })
    assert.equal(resolveRepo(config, 'acme/api').settings.sensitiveFiles, 'hold')
    assert.equal(resolveRepo(config, 'acme/api').settings.unusualFiles, 'post')
    assert.equal(resolveRepo(config, 'acme/web').settings.sensitiveFiles, 'post')
    assert.equal(resolveRepo(config, 'acme/web').settings.unusualFiles, 'hold')
    assert.equal(resolveRepo(config, 'acme/other').settings.sensitiveFiles, 'hold')
    assert.equal(resolveRepo(ok({}), 'acme/api').settings.sensitiveFiles, 'post')
    assert.equal(DEFAULT_REPO_SETTINGS.sensitiveFiles, 'post')
    assert.equal(DEFAULT_REPO_SETTINGS.unusualFiles, 'post')
    for (const key of ['sensitive_files', 'unusual_files']) {
      for (const bad of ['Hold', 'draft', '', true, false, 1, null, ['hold']]) {
        assert.match(
          error({ repos: { 'acme/api': { [key]: bad } } }),
          new RegExp(`repos\\.acme/api\\.${key}' must be "post" or "hold"`),
          String(bad),
        )
      }
    }
  })

  it('rejects a bad approve_requires_full_read or topup, and a loosened guard on an owner wildcard', () => {
    for (const bad of ['yes', 'false', 1, 0, null]) {
      assert.match(
        error({ repos: { 'acme/api': { approve_requires_full_read: bad } } }),
        /repos\.acme\/api\.approve_requires_full_read' must be true or false/,
        String(bad),
      )
    }
    for (const bad of ['Always', 'sometimes', '', true, false, 1, null, ['never']]) {
      assert.match(
        error({ repos: { 'acme/api': { topup: bad } } }),
        /repos\.acme\/api\.topup' must be "for_approval", "always" or "never"/,
        String(bad),
      )
    }
    assert.match(
      error({ repos: { 'acme/*': { approve_requires_full_read: false } } }),
      /not allowed on an owner\/\* entry/,
    )
  })
})

describe('request_changes and its levels', () => {
  const on = (over: Record<string, unknown> = {}) => ({
    repos: { 'acme/api': { publish: 'post', request_changes: true, ...over } },
  })
  const parsedOn = (raw: unknown): WatchConfig => {
    const parsed = parseWatchConfig(raw)
    assert.ok(parsed.ok, parsed.ok ? '' : parsed.error)
    return parsed.config
  }
  const refusedOn = (raw: unknown): string => {
    const parsed = parseWatchConfig(raw)
    assert.ok(!parsed.ok, 'expected the configuration to be refused')
    return parsed.error
  }
  const settings = (config: WatchConfig) => resolveRepo(config, 'acme/api').settings

  it('is off, with the default levels, when nothing says otherwise', () => {
    assert.equal(DEFAULT_REPO_SETTINGS.requestChanges, false)
    assert.deepEqual(DEFAULT_REPO_SETTINGS.requestLevels, {
      security: 'major',
      intent: 'blocker',
      other: 'blocker',
    })
    assert.equal(settings(ok({ repos: { 'acme/api': { publish: 'post' } } })).requestChanges, false)
  })

  it('request_changes = true is accepted on an exact entry that posts, and false stays accepted', () => {
    assert.equal(settings(ok(on())).requestChanges, true)
    assert.equal(
      settings(ok({ repos: { 'acme/api': { request_changes: false } } })).requestChanges,
      false,
    )
  })

  it('an exact entry that posts accepts true and its levels', () => {
    const config = parsedOn(
      on({
        request_changes_security: 'blocker',
        request_changes_intent: 'major',
        request_changes_other: 'never',
      }),
    )
    assert.equal(settings(config).requestChanges, true)
    assert.deepEqual(settings(config).requestLevels, {
      security: 'blocker',
      intent: 'major',
      other: 'never',
    })
    assert.deepEqual(settings(parsedOn(on())).requestLevels, DEFAULT_REPO_SETTINGS.requestLevels)
    assert.deepEqual(
      settings(parsedOn(on({ request_changes_intent: 'never' }))).requestLevels,
      { security: 'major', intent: 'never', other: 'blocker' },
      'a level that is not given keeps its default',
    )
  })

  it('refuses a request_changes that is not true or false', () => {
    for (const bad of ['true', 'yes', 1, 0, null, ['true']]) {
      assert.equal(
        refusedOn(on({ request_changes: bad })),
        "'repos.acme/api.request_changes' must be true or false",
        String(bad),
      )
    }
  })

  it('refuses request_changes = true without publish = "post" in the same entry, a missing publish counting as draft', () => {
    const sentence =
      '\'repos.acme/api.request_changes\' = true needs publish = "post" in the same entry'
    assert.equal(refusedOn(on({ publish: 'draft' })), sentence)
    assert.equal(refusedOn({ repos: { 'acme/api': { request_changes: true } } }), sentence)
    // the wildcard does not lend its publish to an exact entry
    assert.equal(
      refusedOn({
        repos: { 'acme/*': { publish: 'post' }, 'acme/api': { request_changes: true } },
      }),
      sentence,
    )
    // false never needs it
    assert.equal(
      settings(parsedOn({ repos: { 'acme/api': { request_changes: false } } })).requestChanges,
      false,
    )
  })

  it('refuses a level that is not major, blocker or never, for each kind', () => {
    for (const key of [
      'request_changes_security',
      'request_changes_intent',
      'request_changes_other',
    ]) {
      for (const bad of [
        'minor',
        'nit',
        'MAJOR',
        'Blocker',
        '',
        'always',
        1,
        0,
        true,
        false,
        null,
        ['major'],
      ]) {
        assert.equal(
          refusedOn(on({ [key]: bad })),
          `'repos.acme/api.${key}' must be "major", "blocker" or "never": a level below major is not allowed`,
          `${key} ${String(bad)}`,
        )
      }
      for (const good of ['major', 'blocker', 'never']) {
        assert.ok(parseWatchConfig(on({ [key]: good })).ok, `${key} ${good}`)
      }
    }
  })

  it('accepts levels while request_changes is off or absent, and keeps them', () => {
    const config = parsedOn({
      repos: { 'acme/api': { request_changes_other: 'major', request_changes: false } },
    })
    assert.equal(settings(config).requestChanges, false)
    assert.equal(settings(config).requestLevels.other, 'major')
    assert.equal(
      settings(ok({ repos: { 'acme/api': { request_changes_security: 'blocker' } } })).requestLevels
        .security,
      'blocker',
    )
  })

  it('on an owner/* entry only request_changes = false is accepted: true and every level key are refused', () => {
    assert.equal(
      settings(parsedOn({ repos: { 'acme/*': { request_changes: false } } })).requestChanges,
      false,
    )
    assert.equal(
      refusedOn({ repos: { 'acme/*': { publish: 'post', request_changes: true } } }),
      "'repos.acme/*.request_changes' is not allowed on an owner/* entry: requesting changes is a choice for one named repository",
    )
    for (const key of [
      'request_changes_security',
      'request_changes_intent',
      'request_changes_other',
    ]) {
      for (const level of ['major', 'blocker', 'never']) {
        assert.equal(
          refusedOn({ repos: { 'acme/*': { [key]: level } } }),
          `'repos.acme/*.${key}' is not allowed on an owner/* entry: requesting changes is a choice for one named repository`,
          `${key} ${level}`,
        )
      }
    }
    // with the constant off, the wildcard sentence still comes first
    assert.match(
      error({ repos: { 'acme/*': { request_changes: true } } }),
      /not allowed on an owner\/\* entry/,
    )
  })

  it('an exact entry replaces a wildcard whole, levels included', () => {
    const config = parsedOn({
      repos: {
        'acme/*': { request_changes: false },
        'acme/api': { request_changes_other: 'never' },
      },
    })
    assert.equal(resolveRepo(config, 'acme/docs').settings.requestLevels.other, 'blocker')
    assert.equal(resolveRepo(config, 'acme/api').settings.requestLevels.other, 'never')
  })

  it('the four keys are known and any other request_ key is not', () => {
    assert.match(
      error({ repos: { 'acme/api': { request_changes_minor: 'major' } } }),
      /unknown setting/,
    )
    assert.match(error({ repos: { 'acme/api': { request_change: true } } }), /unknown setting/)
  })
})

describe('own_pull_requests', () => {
  const list = (watch: object, repos: object): WatchConfig => ok({ watch, repos })

  it('is off when no file or table says otherwise', () => {
    assert.equal(ownPullRequestsFor(DEFAULT_WATCH_CONFIG, 'acme/api'), 'off')
    assert.equal(ownPullRequestsFor(list({}, { 'acme/api': {} }), 'acme/api'), 'off')
  })

  it('takes each of the three values from [watch]', () => {
    for (const value of ['off', 'private', 'post'] as const) {
      const config = list({ own_pull_requests: value }, { 'acme/api': {} })
      assert.equal(ownPullRequestsFor(config, 'acme/api'), value)
    }
  })

  it("lets a repository's own entry win, in both directions", () => {
    const config = list(
      { own_pull_requests: 'private' },
      { 'acme/api': { own_pull_requests: 'post' }, 'acme/web': { own_pull_requests: 'off' } },
    )
    assert.equal(ownPullRequestsFor(config, 'acme/api'), 'post')
    assert.equal(ownPullRequestsFor(config, 'acme/web'), 'off')
  })

  it('reads an owner/* entry, and an exact entry without the key falls back to [watch]', () => {
    const config = list({}, { 'acme/*': { own_pull_requests: 'post' }, 'acme/api': {} })
    assert.equal(ownPullRequestsFor(config, 'acme/web'), 'post')
    assert.equal(ownPullRequestsFor(config, 'acme/api'), 'off')
  })

  it('is off for a repository the owner does not list', () => {
    const config = list({ own_pull_requests: 'post' }, { 'acme/api': {} })
    assert.equal(ownPullRequestsFor(config, 'other/repo'), 'off')
  })

  it('refuses any other value, naming the key', () => {
    for (const raw of [
      { watch: { own_pull_requests: 'draft' } },
      { watch: { own_pull_requests: true } },
      { repos: { 'acme/api': { own_pull_requests: 'yes' } } },
    ]) {
      const result = parseWatchConfig(raw)
      assert.equal(result.ok, false)
      assert.match(
        result.ok ? '' : result.error,
        /own_pull_requests' must be "off", "private" or "post"/,
      )
    }
  })
})
