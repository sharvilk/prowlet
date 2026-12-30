// The watcher's memory: a SQLite file (default ~/.prowlet/state.db, owner-only) holding the
// queue, what was decided about each pull request and a few small values. Schema changes are
// numbered migrations tracked in `PRAGMA user_version`; a file from a newer PRowlet is refused.

import { REVIEW_STARTED, requestedAt } from '../core/rowFigures.js'
import type { ReviewRunJob } from '../core/watch-ports.js'
import { OWN_DISMISSED_SINCE, OWN_IDLE_SUMMARIES } from '../core/ownWords.js'
import { chmodSync, closeSync, mkdirSync, openSync } from 'node:fs'
import { dirname } from 'node:path'

import {
  ASK_TURNS_SHOWN,
  FAILURE_EXPIRED,
  FAILURE_RESTART,
  MAX_TURNS_JSON_CHARS,
} from '../core/chatTurns.js'
import type {
  ChatTurn,
  NewChatTurn,
  TurnAskedFrom,
  TurnOutcome,
  TurnStage,
  TurnState,
} from '../core/chatTurns.js'
import { SEVERITIES } from '../core/findings.js'
import {
  droppedSentence,
  INTERRUPTED_GIVE_UP,
  INTERRUPTED_REASON,
  wasInterrupted,
} from '../core/history.js'
import type { ReviewVerdict } from '../core/publication-types.js'
import { MODEL_NAME_MAX, byPassName } from '../core/usage.js'
import type { ModelUsage } from '../core/usage.js'
import type {
  NewNotification,
  NotificationCondition,
  StoredNotification,
  WaitingNotification,
} from '../core/notifications.js'
import { REQUEST_PREFIX } from '../core/notifications.js'
import type { NotifyKind } from '../core/notifyEvent.js'
import {
  CHANGE_REQUEST_SETTLED,
  HELD_MINORS_MAX_CHARS,
  REQUEST_ADOPTED_EPISODE,
} from '../core/watch-ports.js'
import type {
  KeptCoverage,
  KeptFinding,
  KeptLens,
  LeftAlone,
  NewJob,
  NewOutcome,
  NewReviewRecord,
  NoteUse,
  NotificationCounts,
  OutcomeKind,
  PostedKind,
  PullRetention,
  PullState,
  RecordedRepositoryIds,
  RepoPin,
  SaveResult,
  StoredApprovalHold,
  StoredChangeRequest,
  StoredDismissal,
  StoredOutcome,
  StoredReviewRecord,
  WatchStore,
} from '../core/watch-ports.js'
import {
  INITIAL_WATCH_STATE,
  NEWER_SCHEMA_CODE,
  REREVIEW_PASSES,
  UNDECIDED_SKIPS,
} from '../core/watch-types.js'
import type {
  AttemptOutcome,
  EventKind,
  HistoryEvent,
  PendingCheck,
  QueueState,
  QueuedJob,
  RepoKey,
  Source,
  StoredCheck,
  StoredEvent,
  StoredPassUsage,
  WatchState,
} from '../core/watch-types.js'
import { asciiLower } from '../core/marker.js'
import { KEPT_CHARS_IN_ALL, KEPT_PASSES_IN_ALL, KEPT_PASSES_PER_PULL } from '../core/keptPasses.js'
import { IN_INBOX, sweepRetention } from './retentionSweep.js'
import { DIR_MODE, FILE_MODE } from './state.js'
import { loadSqlite } from './sqlite.js'

export class StoreError extends Error {
  /** A short fixed code (`sqlite-<number>`) when SQLite refused to open the file; never a path. */
  readonly code: string | undefined

  constructor(message: string, code?: string) {
    super(message)
    this.name = 'StoreError'
    this.code = code
  }
}

export const STATE_DB_NAME = 'state.db'

/** Migration n is `MIGRATIONS[n - 1]`; the file's `user_version` is how many have run. */
export const MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);

  CREATE TABLE pr_checks (
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    seen_updated_at TEXT,
    verdict TEXT NOT NULL CHECK (verdict IN ('accepted', 'skipped', 'pending')),
    reason TEXT,
    baseline INTEGER NOT NULL DEFAULT 0,
    first_seen_at INTEGER NOT NULL,
    checked_at INTEGER NOT NULL,
    PRIMARY KEY (repo, number)
  );

  CREATE TABLE jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    head_sha TEXT NOT NULL,
    base_sha TEXT NOT NULL,
    base_ref TEXT NOT NULL,
    title TEXT NOT NULL,
    author TEXT NOT NULL,
    via TEXT NOT NULL CHECK (via IN ('user', 'team', 'both')),
    state TEXT NOT NULL CHECK (state IN ('queued', 'backlog', 'reviewing', 'done', 'failed', 'superseded')),
    source TEXT NOT NULL CHECK (source IN ('notification', 'search')),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (repo, number, head_sha)
  );
  CREATE INDEX jobs_by_state ON jobs (state, created_at, id);
  `,
  // Version 2: what a pending check needs to be read later and classified, what a decision depended on, how often reading a
  // pending pull request failed, and, on a job, how often claiming it failed, why it was given up on
  // and the `dropped` state. SQLite cannot change a CHECK, so the jobs table is rebuilt. Existing
  // rows keep their meaning: a pending row of version 1 was listed by the first-start search.
  `
  ALTER TABLE pr_checks ADD COLUMN source TEXT NOT NULL DEFAULT 'search' CHECK (source IN ('notification', 'search'));
  ALTER TABLE pr_checks ADD COLUMN listed INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE pr_checks ADD COLUMN request_at TEXT;
  ALTER TABLE pr_checks ADD COLUMN event_at TEXT;
  ALTER TABLE pr_checks ADD COLUMN fingerprint TEXT;
  ALTER TABLE pr_checks ADD COLUMN detail TEXT;
  ALTER TABLE pr_checks ADD COLUMN read_attempts INTEGER NOT NULL DEFAULT 0;
  UPDATE pr_checks SET listed = baseline WHERE verdict = 'pending';

  CREATE TABLE jobs_v2 (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    head_sha TEXT NOT NULL,
    base_sha TEXT NOT NULL,
    base_ref TEXT NOT NULL,
    title TEXT NOT NULL,
    author TEXT NOT NULL,
    via TEXT NOT NULL CHECK (via IN ('user', 'team', 'both')),
    state TEXT NOT NULL CHECK (state IN ('queued', 'backlog', 'reviewing', 'done', 'failed', 'superseded', 'dropped')),
    source TEXT NOT NULL CHECK (source IN ('notification', 'search')),
    attempts INTEGER NOT NULL DEFAULT 0,
    failure TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (repo, number, head_sha)
  );
  INSERT INTO jobs_v2 (id, repo, number, head_sha, base_sha, base_ref, title, author, via, state, source, created_at, updated_at)
    SELECT id, repo, number, head_sha, base_sha, base_ref, title, author, via, state, source, created_at, updated_at FROM jobs;
  DROP TABLE jobs;
  ALTER TABLE jobs_v2 RENAME TO jobs;
  CREATE INDEX jobs_by_state ON jobs (state, created_at, id);
  `,
  // Version 3: how many reviews were started on each local day, for the daily cap. One small row
  // per day; nothing prunes them.
  `
  CREATE TABLE review_days (
    day TEXT PRIMARY KEY,
    started INTEGER NOT NULL DEFAULT 0 CHECK (started >= 0)
  );
  `,
  // Version 4: how many findings a finished review kept, whether the owner asked for a job (so it
  // stays asked-for if its head moves), and the history that `prowlet log` shows (the newest
  // `history_rows_kept` rows when that is set, all of them otherwise). The pause switch lives in `kv` with the other small values.
  `
  ALTER TABLE jobs ADD COLUMN findings INTEGER;
  ALTER TABLE jobs ADD COLUMN promoted INTEGER NOT NULL DEFAULT 0;

  CREATE TABLE events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    kind TEXT NOT NULL,
    repo TEXT,
    number INTEGER,
    head_sha TEXT,
    detail TEXT NOT NULL
  );
  `,
  // Version 5: when a job last failed (or was given back by the circuit breaker), so the queue
  // can send it behind the others, and whether the review that finished it was a dry run.
  `
  ALTER TABLE jobs ADD COLUMN last_failed_at INTEGER;
  ALTER TABLE jobs ADD COLUMN dry INTEGER NOT NULL DEFAULT 0;
  `,
  // Version 6: how many times in a row the circuit breaker gave a job back with no success of that
  // job between, so a job that keeps tripping it still runs out of attempts.
  `
  ALTER TABLE jobs ADD COLUMN gave_back INTEGER NOT NULL DEFAULT 0;
  `,
  // Version 7: the notification outbox. One row per thing the owner is to be told, written with the
  // outcome that caused it, and carrying what the one-reminder rule needs. `episode` is unique so a
  // condition is raised once per episode; with `notifications_kept` set, the oldest handled rows are removed past it.
  `
  CREATE TABLE notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id INTEGER,
    kind TEXT NOT NULL CHECK (kind IN ('draft_ready', 'needs_you', 'no_findings', 'approved', 'failed', 'reminder')),
    repo TEXT,
    number INTEGER,
    head_sha TEXT,
    title TEXT NOT NULL,
    summary TEXT,
    counts TEXT,
    review_id TEXT,
    condition TEXT CHECK (condition IN ('breaker', 'usage_limit')),
    episode TEXT UNIQUE,
    dry INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    notified_at INTEGER,
    attempts INTEGER NOT NULL DEFAULT 0,
    retry_at INTEGER,
    last_touched_at INTEGER,
    reminded INTEGER NOT NULL DEFAULT 0,
    reminder_of INTEGER,
    touch_retry_at INTEGER
  );
  CREATE INDEX notifications_unsent ON notifications (notified_at, id);
  `,
  // Version 8: what PRowlet did on GitHub for a reviewed job (an approval, a needs-you item that wrote
  // nothing, or a private draft), so a later pass can act when the pull request's head moves. One
  // outcome per reviewed head; `outcome_forgotten_at` hides it once nothing is left to do. Old rows keep NULLs.
  `
  ALTER TABLE jobs ADD COLUMN outcome TEXT CHECK (outcome IN ('approved', 'needs_you', 'draft'));
  ALTER TABLE jobs ADD COLUMN review_id INTEGER;
  ALTER TABLE jobs ADD COLUMN posted_head TEXT;
  ALTER TABLE jobs ADD COLUMN repository_id TEXT;
  ALTER TABLE jobs ADD COLUMN outcome_at INTEGER;
  ALTER TABLE jobs ADD COLUMN outcome_forgotten_at INTEGER;
  CREATE INDEX jobs_by_outcome ON jobs (repo, number, outcome_at, id)
    WHERE outcome IS NOT NULL AND outcome_forgotten_at IS NULL;
  `,
  // Version 9: the GitHub id of each watched repository, pinned the first time it is read and never
  // overwritten, so a later read that brings a different id (a repository deleted and made again under
  // the same name) can be told from the one that was watched.
  `
  CREATE TABLE repo_pins (
    repo TEXT PRIMARY KEY,
    repository_id TEXT NOT NULL,
    pinned_at INTEGER NOT NULL
  );
  `,
  // Version 10: a job the head-move pass queued because the pull request's head moved after PRowlet
  // spoke on it. GitHub has dropped the owner from the requested reviewers by then, so the claim-time
  // gate lets such a job past "not requested" (and its team twin) and nothing else. Older rows read 0.
  `
  ALTER TABLE jobs ADD COLUMN rereview INTEGER NOT NULL DEFAULT 0;
  `,
  // Version 11: what each claude run of a review attempt used (tokens, the cost claude reports, turns, time, and the
  // per-model split as JSON), one row per job, attempt and pass. An attempt that failed or was stopped has rows too:
  // it still used the owner's Claude. `outcome` is how the attempt ended. Nothing prunes these rows; a review adds a
  // handful. Older databases get an empty table.
  `
  CREATE TABLE pass_usage (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id INTEGER NOT NULL,
    attempt INTEGER NOT NULL CHECK (attempt >= 1),
    pass TEXT NOT NULL,
    at INTEGER NOT NULL,
    outcome TEXT NOT NULL CHECK (outcome IN ('done', 'failed', 'stopped')),
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    input_tokens INTEGER,
    output_tokens INTEGER,
    cache_read_tokens INTEGER,
    cache_write_tokens INTEGER,
    cost_usd REAL,
    turns INTEGER,
    duration_ms REAL,
    api_duration_ms REAL,
    models TEXT NOT NULL DEFAULT '[]',
    UNIQUE (job_id, attempt, pass)
  );
  CREATE INDEX pass_usage_by_time ON pass_usage (at, id);
  `,
  // Version 12: the `posted` kind, for a notification and for a job's outcome (a Comment review submitted for
  // the owner). A CHECK cannot be widened in place. The notifications table is rebuilt with the same columns
  // and rows (its id counter carried over); the outcome column is replaced by one with the wider CHECK, the
  // values copied across, because it sits in an index that has to be dropped and made again.
  `
  ALTER TABLE jobs RENAME COLUMN outcome TO outcome_before_posted;
  DROP INDEX jobs_by_outcome;
  ALTER TABLE jobs ADD COLUMN outcome TEXT CHECK (outcome IN ('approved', 'needs_you', 'draft', 'posted'));
  UPDATE jobs SET outcome = outcome_before_posted;
  ALTER TABLE jobs DROP COLUMN outcome_before_posted;
  CREATE INDEX jobs_by_outcome ON jobs (repo, number, outcome_at, id)
    WHERE outcome IS NOT NULL AND outcome_forgotten_at IS NULL;

  CREATE TABLE notifications_next (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id INTEGER,
    kind TEXT NOT NULL CHECK (kind IN ('draft_ready', 'needs_you', 'no_findings', 'posted', 'approved', 'failed', 'reminder')),
    repo TEXT,
    number INTEGER,
    head_sha TEXT,
    title TEXT NOT NULL,
    summary TEXT,
    counts TEXT,
    review_id TEXT,
    condition TEXT CHECK (condition IN ('breaker', 'usage_limit')),
    episode TEXT UNIQUE,
    dry INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    notified_at INTEGER,
    attempts INTEGER NOT NULL DEFAULT 0,
    retry_at INTEGER,
    last_touched_at INTEGER,
    reminded INTEGER NOT NULL DEFAULT 0,
    reminder_of INTEGER,
    touch_retry_at INTEGER
  );
  INSERT INTO notifications_next (
    id, job_id, kind, repo, number, head_sha, title, summary, counts, review_id, condition, episode, dry,
    created_at, notified_at, attempts, retry_at, last_touched_at, reminded, reminder_of, touch_retry_at
  ) SELECT
    id, job_id, kind, repo, number, head_sha, title, summary, counts, review_id, condition, episode, dry,
    created_at, notified_at, attempts, retry_at, last_touched_at, reminded, reminder_of, touch_retry_at
  FROM notifications;
  DELETE FROM sqlite_sequence WHERE name = 'notifications_next';
  INSERT INTO sqlite_sequence (name, seq) SELECT 'notifications_next', seq FROM sqlite_sequence WHERE name = 'notifications';
  DROP TABLE notifications;
  ALTER TABLE notifications_next RENAME TO notifications;
  CREATE INDEX notifications_unsent ON notifications (notified_at, id);
  `,
  // Version 13: the approval path. `approval_log` is the record written before an approval is posted (one row per
  // head, never removed, so a head is never approved twice). `approval_holds` holds a posted Comment whose approval
  // the pull request's state alone, or another reviewer's request for changes, held back (`held`), or an approval whose write was not confirmed (`unconfirmed`),
  // with the time its next check is due. `jobs.approval_settled_at` says an approved outcome was withdrawn or found
  // already dismissed, so the head-move pass stops reading its reviews.
  `
  ALTER TABLE jobs ADD COLUMN approval_settled_at INTEGER;

  CREATE TABLE approval_log (
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    head_sha TEXT NOT NULL,
    logged_at INTEGER NOT NULL,
    PRIMARY KEY (repo, number, head_sha)
  );

  CREATE TABLE approval_holds (
    job_id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('held', 'unconfirmed')),
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    head_sha TEXT NOT NULL,
    base_ref TEXT NOT NULL,
    repository_id TEXT NOT NULL,
    held_at INTEGER NOT NULL,
    next_check_at INTEGER NOT NULL,
    settled_at INTEGER
  );
  CREATE INDEX approval_holds_due ON approval_holds (next_check_at, job_id) WHERE settled_at IS NULL;
  `,
  // Version 14: what PRowlet kept of a finished review, for answering questions about it later. `review_records` has
  // one row per reviewed job (already-cleaned text only: the findings as text and as JSON, the draft, the coverage, the
  // lenses that ran, what the review cost). `chat_turns` holds one row per question asked about a pull request (empty
  // until questions are asked). `pull_retention` has one row per pull request that has a record or a question, with the
  // time it was found closed, so records and questions can be removed some days after the close.
  `
  CREATE TABLE review_records (
    job_id INTEGER PRIMARY KEY,
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    head_sha TEXT NOT NULL,
    base_sha TEXT NOT NULL,
    gate TEXT NOT NULL CHECK (gate IN ('PASS', 'REVISE', 'STOP')),
    reasons TEXT NOT NULL,
    findings_text TEXT NOT NULL,
    findings TEXT NOT NULL,
    draft_text TEXT,
    coverage TEXT NOT NULL,
    lenses TEXT NOT NULL,
    posted_kind TEXT NOT NULL CHECK (posted_kind IN ('comment', 'approval', 'draft', 'nothing')),
    review_id INTEGER,
    model TEXT,
    cost_usd REAL,
    cost_partial INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER,
    output_tokens INTEGER,
    cache_read_tokens INTEGER,
    cache_write_tokens INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX review_records_by_pull ON review_records (repo, number, created_at, job_id);

  CREATE TABLE chat_turns (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    head_sha TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('asked', 'running', 'answered', 'failed', 'cancelled')),
    cancel_requested INTEGER NOT NULL DEFAULT 0,
    stage TEXT CHECK (stage IN ('gathering', 'reading', 'writing')),
    question TEXT NOT NULL,
    answer TEXT,
    sources TEXT,
    cannot_tell INTEGER,
    failure TEXT,
    model TEXT,
    cost_usd REAL,
    input_tokens INTEGER,
    output_tokens INTEGER,
    cache_read_tokens INTEGER,
    cache_write_tokens INTEGER,
    duration_ms REAL,
    redactions INTEGER,
    asked_at INTEGER NOT NULL,
    answered_at INTEGER,
    asked_from TEXT NOT NULL CHECK (asked_from IN ('window', 'terminal', 'command'))
  );
  CREATE INDEX chat_turns_by_pull ON chat_turns (repo, number, id);
  CREATE INDEX chat_turns_by_state ON chat_turns (state, id);

  CREATE TABLE pull_retention (
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    closed_at INTEGER,
    checked_at INTEGER,
    PRIMARY KEY (repo, number)
  );
  `,
  // Version 15: a hold made for a review that left required files unread (read from the diff only). The head-move
  // pass checks the repository's `approve_requires_full_read` again before it approves such a hold. Existing holds
  // were made when an unread file always went to the owner, so they default to 0.
  `
  ALTER TABLE approval_holds ADD COLUMN unread INTEGER NOT NULL DEFAULT 0;
  `,
  // Version 16: how many times the owner asked for a head to be reviewed again. The count goes in the marker of the
  // Comment that review posts, so each ask posts its own and a retry of one ask finds it. Older rows read 0.
  `
  ALTER TABLE jobs ADD COLUMN asked INTEGER NOT NULL DEFAULT 0;
  `,
  // Version 17: one pull request's own notification and history rows, newest first, without walking the table.
  `
  CREATE INDEX notifications_by_pull ON notifications (repo, number, id);
  CREATE INDEX events_by_pull ON events (repo, number, id);
  `,
  // Version 18: the push follow-up.
  // `jobs.owner_requested` is 1 when GitHub listed the owner as a requested reviewer when the job was queued, or the
  // owner asked for the review (`prowlet review`), and is carried onto the follow-up jobs queued from it.
  // `jobs.request_spent` is 1 when the review this job follows took the owner off the requested-reviewer list (it was
  // posted or approved) or the owner asked for it directly: only then may the carried word stand in for the list when
  // the follow-up comes to post and approve. After a draft or a needs-you the owner is still on the list, so a
  // follow-up needs them on it live.
  // Rows from before this version: every job that is not a re-review passed the requested-reviewer gate before it was
  // saved, so it reads 1; a re-review reads 1 only when the owner asked for it. The other re-review rows cannot prove
  // it and read 0. `request_spent` reads 0 on all of them.
  // `head_seen` has one row per pull request: the head PRowlet last saw, when it first saw it (what the quiet period
  // before a follow-up is measured from; a different head replaces the head and the time) and when the head-move pass
  // last tried to read the pull request, whether or not the read worked (what makes the pass read every pull request in
  // turn). `repo` is stored lower-cased; a pull request never read yet has the empty head.
  `
  ALTER TABLE jobs ADD COLUMN owner_requested INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE jobs ADD COLUMN request_spent INTEGER NOT NULL DEFAULT 0;
  UPDATE jobs SET owner_requested = 1 WHERE rereview = 0 OR asked > 0;

  CREATE TABLE head_seen (
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    head_sha TEXT NOT NULL,
    first_seen_at INTEGER NOT NULL,
    last_read_at INTEGER NOT NULL,
    PRIMARY KEY (repo, number)
  );
  `,
  // Version 19: findings the owner dismissed. One row per dismissal of one finding (its fingerprint: path, category
  // and normalised title) of one pull request, with the finding's title as it was shown, the owner's reason, the
  // time, and what was dismissed: the finding's severity, whether it was a security finding (security category or
  // lens) and the head of the review record it was made at. A later finding with the fingerprint is set aside only
  // when it is not more severe and not a security finding the dismissed one was not. An undo sets `revoked_at` and
  // keeps the row; nothing is deleted. Only one live (not revoked) row may exist for a finding of a pull request, so
  // asking twice is one dismissal.
  `
  CREATE TABLE dismissed_findings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    fingerprint TEXT NOT NULL,
    title TEXT NOT NULL,
    reason TEXT NOT NULL,
    severity TEXT NOT NULL,
    security INTEGER NOT NULL,
    head_sha TEXT NOT NULL,
    dismissed_at INTEGER NOT NULL,
    revoked_at INTEGER
  );
  CREATE INDEX dismissed_findings_by_pull ON dismissed_findings (repo, number, id);
  CREATE UNIQUE INDEX dismissed_findings_live ON dismissed_findings (repo, number, fingerprint) WHERE revoked_at IS NULL;
  `,
  // Version 20: the window's Home reads what happened in the last day: jobs found, jobs finished and notifications
  // written, each by time, so each read follows its window and not the table. A job that entered as backlog stays
  // marked after it is promoted, so the first start's listing is never counted as requests found. A dry-run job queued
  // again for a live run records when (`revived_at`), so its wait counts from then and not from the day it was found.
  `
  ALTER TABLE jobs ADD COLUMN entered_backlog INTEGER NOT NULL DEFAULT 0;
  UPDATE jobs SET entered_backlog = 1 WHERE state = 'backlog';
  ALTER TABLE jobs ADD COLUMN revived_at INTEGER;
  CREATE INDEX jobs_by_created ON jobs (created_at, id);
  CREATE INDEX jobs_by_finish ON jobs (state, updated_at, id);
  CREATE INDEX notifications_by_time ON notifications (created_at, id);
  `,
  // Version 21: what the head-move pass read a pull request to be (open, closed or merged) and when, kept on the
  // pull request's `head_seen` row, so the window can say what happened since PRowlet spoke without a read of GitHub.
  // Rows from before this version hold no state until the pass next reads the pull request.
  `
  ALTER TABLE head_seen ADD COLUMN pull_state TEXT CHECK (pull_state IN ('open', 'closed', 'merged'));
  ALTER TABLE head_seen ADD COLUMN state_at INTEGER;
  `,
  // Version 22: at most one chat question per pull request may be waiting or running. Enqueueing relies on this index,
  // so two processes can never both queue a question for the same pull request.
  `
  CREATE UNIQUE INDEX chat_turns_one_pending ON chat_turns (repo, number) WHERE state IN ('asked', 'running');
  `,
  // Version 23: when the owner's notes were last given to a review, and how many reviews were given them. The notes
  // themselves stay in plain files; this table holds only the two numbers, so the files do not change on every review.
  `
  CREATE TABLE memory_use (
    note_id TEXT PRIMARY KEY,
    last_used_at INTEGER NOT NULL,
    times_shown INTEGER NOT NULL
  );
  `,
  // Version 24: how many findings each note has set aside.
  `
  ALTER TABLE memory_use ADD COLUMN times_set_aside INTEGER NOT NULL DEFAULT 0;
  `,
  // Version 25: what a question's answer was told with: the notes about it (sources that could not be checked, no
  // source given, the answer cut, part of the pull request left out) and, for a question a usage limit stopped, when
  // the limit lifts. The column holds JSON text of a closed list of note kinds with their numbers, never free text.
  // A question stored before this version has no notes.
  `
  ALTER TABLE chat_turns ADD COLUMN notes TEXT;
  `,
  // Version 26: the request ledger. One row per request for changes PRowlet wrote or is writing, written before the
  // review is posted and kept after it is taken back, so nothing is ever dismissed that is not in it. The partial
  // unique index lets one live row stand per pull request; a settled row is history, so a job may own several rows over time
  // (one settled by hand, then a fresh one for the same head). Nothing existing is rebuilt.
  `
  CREATE TABLE change_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id INTEGER NOT NULL,
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    head_sha TEXT NOT NULL,
    repository_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('writing', 'standing', 'cleared', 'lost')),
    review_id INTEGER,
    logged_at INTEGER NOT NULL,
    standing_at INTEGER,
    settled_at INTEGER,
    settled_why TEXT,
    refused_at INTEGER,
    next_check_at INTEGER NOT NULL,
    finding_keys TEXT NOT NULL DEFAULT '[]'
  );
  CREATE UNIQUE INDEX change_requests_live ON change_requests (repo, number) WHERE state IN ('writing', 'standing');
  CREATE INDEX change_requests_due ON change_requests (next_check_at, job_id) WHERE state IN ('writing', 'standing');
  `,
  // Version 27: the `changes_requested` kind of what a finished review did on GitHub (a request for changes). A CHECK
  // cannot be widened in place, so `review_records` is rebuilt with the same columns, every row copied across, and its
  // index made again. A database at this version is refused by an older PRowlet.
  `
  CREATE TABLE review_records_next (
    job_id INTEGER PRIMARY KEY,
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    head_sha TEXT NOT NULL,
    base_sha TEXT NOT NULL,
    gate TEXT NOT NULL CHECK (gate IN ('PASS', 'REVISE', 'STOP')),
    reasons TEXT NOT NULL,
    findings_text TEXT NOT NULL,
    findings TEXT NOT NULL,
    draft_text TEXT,
    coverage TEXT NOT NULL,
    lenses TEXT NOT NULL,
    posted_kind TEXT NOT NULL CHECK (posted_kind IN ('comment', 'approval', 'changes_requested', 'draft', 'nothing')),
    review_id INTEGER,
    model TEXT,
    cost_usd REAL,
    cost_partial INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER,
    output_tokens INTEGER,
    cache_read_tokens INTEGER,
    cache_write_tokens INTEGER,
    created_at INTEGER NOT NULL
  );
  INSERT INTO review_records_next (job_id, repo, number, head_sha, base_sha, gate, reasons, findings_text, findings, draft_text, coverage, lenses, posted_kind, review_id, model, cost_usd, cost_partial, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, created_at)
    SELECT job_id, repo, number, head_sha, base_sha, gate, reasons, findings_text, findings, draft_text, coverage, lenses, posted_kind, review_id, model, cost_usd, cost_partial, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, created_at FROM review_records;
  DROP TABLE review_records;
  ALTER TABLE review_records_next RENAME TO review_records;
  CREATE INDEX review_records_by_pull ON review_records (repo, number, created_at, job_id);
  `,
  // Version 28: three columns of the request ledger. `fixed_keys`: which of the findings a request rests on were answered
  // fixed by a review that went out on its findings (the next review is asked only about what the last one still listed,
  // so a problem fixed in one push has to be remembered until the others are fixed too); JSON text of finding keys.
  // `own_dismissal` is set when PRowlet is about to dismiss the request itself: a dismissed review is then not the
  // owner's doing. `dismissed_by_owner` is set when a row settles as already dismissed without that, and cleared when a
  // review the owner asked for starts: until then PRowlet does not request changes there again by itself. A row from before has none of these.
  `
  ALTER TABLE change_requests ADD COLUMN fixed_keys TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE change_requests ADD COLUMN own_dismissal INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE change_requests ADD COLUMN dismissed_by_owner INTEGER NOT NULL DEFAULT 0;
  `,
  // Version 29: a hold that waits for running checks and approves with the comments the review listed keeps the verdict
  // the minors rule is decided on again (JSON text, bounded). Every earlier hold, and every hold that waits for something
  // else, has none.
  `
  ALTER TABLE approval_holds ADD COLUMN minors TEXT;
  `,
  // Version 30: the finder passes a big review has finished, so that a review stopped part way does not pay for them
  // again. A row holds the parsed answer and the paths the pass opened, never a prompt or a diff. Rows are removed
  // when their review is finished, when the pull request closes without merging or leaves the watch list, by `reset`,
  // and after two days; their number is bounded per pull request and in all, and their text in all. Past a limit the
  // rows longest unused go first, and a diagnosis's plan goes after every other row.
  `
  CREATE TABLE kept_passes (
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    hash TEXT NOT NULL,
    pass TEXT NOT NULL,
    commit_sha TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    used_at INTEGER NOT NULL,
    PRIMARY KEY (repo, number, hash)
  );
  `,
]

/** The outcome kinds the head-move pass reads a pull request for: the ones it decides on, and with follow-ups on every one. */
const DECIDING_OUTCOMES = "'approved', 'needs_you'"
const FOLLOW_UP_OUTCOMES = "'approved', 'needs_you', 'draft', 'posted'"

function nullable(value: unknown): number | null {
  return typeof value === 'number' ? value : null
}

/** One row of `change_requests` as a request. */
function requestOf(r: Record<string, unknown>): StoredChangeRequest {
  return {
    jobId: r['job_id'] as number,
    repo: r['repo'] as string,
    number: r['number'] as number,
    headSha: r['head_sha'] as string,
    repositoryId: r['repository_id'] as string,
    state: r['state'] as StoredChangeRequest['state'],
    reviewId: nullable(r['review_id']),
    loggedAt: r['logged_at'] as number,
    standingAt: nullable(r['standing_at']),
    settledAt: nullable(r['settled_at']),
    settledWhy: (r['settled_why'] ?? null) as StoredChangeRequest['settledWhy'],
    refusedAt: nullable(r['refused_at']),
    nextCheckAt: r['next_check_at'] as number,
    findingKeys: keysOf(r['finding_keys']),
    fixedKeys: keysOf(r['fixed_keys']),
  }
}

/** The finding keys a request rests on, read back defensively: anything that is not a list of text reads as none (a request resting on none is never taken back as fixed). */
function keysOf(text: unknown): string[] {
  if (typeof text !== 'string') return []
  try {
    const parsed: unknown = JSON.parse(text)
    return Array.isArray(parsed)
      ? parsed.filter((key): key is string => typeof key === 'string')
      : []
  } catch {
    return []
  }
}

/** The most finding keys one request keeps, and the longest one. */
const MAX_REQUEST_KEYS = 200
const MAX_REQUEST_KEY_LENGTH = 500

const REQUEST_COLUMNS = `job_id, repo, number, head_sha, repository_id, state, review_id, logged_at, standing_at,
  settled_at, settled_why, refused_at, next_check_at, finding_keys, fixed_keys`
const LIVE_REQUEST = `state IN ('writing', 'standing')`

/** Keeps the pull requests a pass leaves alone out of a list before its limit; binds `leftKeys`. */
const notLeft = (repo: string, number: string): string =>
  `lower(${repo}) || '#' || ${number} NOT IN (SELECT value FROM json_each(?))`
const leftKeys = (leave: LeftAlone): string =>
  JSON.stringify(leave.map((pull) => `${asciiLower(pull.repo)}#${pull.number}`))

/** One row of the hold queries (`approval_holds` joined to its job) as a hold. */
function holdOf(r: Record<string, unknown>): StoredApprovalHold {
  return {
    jobId: r['job_id'] as number,
    kind: r['kind'] as 'held' | 'unconfirmed',
    repo: r['repo'] as string,
    number: r['number'] as number,
    headSha: r['head_sha'] as string,
    baseRef: r['base_ref'] as string,
    repositoryId: r['repository_id'] as string,
    heldAt: r['held_at'] as number,
    nextCheckAt: r['next_check_at'] as number,
    unread: r['unread'] !== 0,
    minors: minorsOf(r['minors']),
    reviewId: typeof r['review_id'] === 'number' ? r['review_id'] : null,
  }
}

/** The verdict a hold kept, `unreadable` when the stored text is not a JSON object, null when the hold kept none. */
function minorsOf(text: unknown): StoredApprovalHold['minors'] {
  if (typeof text !== 'string') return null
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return 'unreadable'
    const { verdict, keys } = parsed as Record<string, unknown>
    return typeof verdict === 'object' &&
      verdict !== null &&
      !Array.isArray(verdict) &&
      Array.isArray(keys) &&
      keys.every((key) => typeof key === 'string')
      ? { verdict: verdict as ReviewVerdict, keys: keys as string[] }
      : 'unreadable'
  } catch {
    return 'unreadable'
  }
}

/** The stored per-model JSON, read back defensively: an entry of the wrong shape is dropped. */
function readModels(text: unknown): ModelUsage[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(typeof text === 'string' ? text : '[]')
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const models: ModelUsage[] = []
  for (const entry of parsed) {
    if (typeof entry !== 'object' || entry === null) continue
    const m = entry as Record<string, unknown>
    if (typeof m['model'] !== 'string' || m['model'].length > MODEL_NAME_MAX) continue
    models.push({
      model: m['model'],
      inputTokens: nullable(m['inputTokens']),
      outputTokens: nullable(m['outputTokens']),
      cacheReadTokens: nullable(m['cacheReadTokens']),
      cacheWriteTokens: nullable(m['cacheWriteTokens']),
      costUsd: nullable(m['costUsd']),
    })
  }
  return models
}

function toPassUsage(row: Row): StoredPassUsage {
  return {
    jobId: row['job_id'] as number,
    attempt: row['attempt'] as number,
    pass: row['pass'] as string,
    at: row['at'] as number,
    outcome: row['outcome'] as AttemptOutcome,
    repo: row['repo'] as string,
    number: row['number'] as number,
    inputTokens: nullable(row['input_tokens']),
    outputTokens: nullable(row['output_tokens']),
    cacheReadTokens: nullable(row['cache_read_tokens']),
    cacheWriteTokens: nullable(row['cache_write_tokens']),
    costUsd: nullable(row['cost_usd']),
    turns: nullable(row['turns']),
    durationMs: nullable(row['duration_ms']),
    apiDurationMs: nullable(row['api_duration_ms']),
    models: readModels(row['models']),
  }
}

function checkReviewRecord(record: NewReviewRecord): void {
  if (typeof record !== 'object' || record === null)
    throw new StoreError('a review record must be an object')
  checkJobId(record.jobId)
  checkRepo(record.repo)
  checkNumber(record.number)
  checkNow(record.createdAt)
  for (const head of [record.headSha, record.baseSha]) {
    if (typeof head !== 'string' || !HEAD_PATTERN.test(head)) {
      throw new StoreError('a review record commit must be 40 lower-case hex characters')
    }
  }
  if (!['PASS', 'REVISE', 'STOP'].includes(record.gate)) {
    throw new StoreError('a review record gate must be PASS, REVISE or STOP')
  }
}

/** A JSON column read back; one that does not parse as the expected shape gives `fallback` (the row stays readable). */
function readJson<T>(text: unknown, fallback: T, valid: (value: unknown) => boolean): T {
  if (typeof text !== 'string') return fallback
  try {
    const value: unknown = JSON.parse(text)
    return valid(value) ? (value as T) : fallback
  } catch {
    return fallback
  }
}

const isArray = (value: unknown): boolean => Array.isArray(value)
const isObject = (value: unknown): boolean =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** Whether a stored column holds a JSON array: a damaged or foreign value is not one. */
function holdsArray(text: unknown): boolean {
  if (typeof text !== 'string') return false
  try {
    return Array.isArray(JSON.parse(text))
  } catch {
    return false
  }
}

function toReviewRecord(row: Row): StoredReviewRecord {
  return {
    ...(holdsArray(row['findings']) ? {} : { findingsUnreadable: true as const }),
    jobId: row['job_id'] as number,
    repo: row['repo'] as string,
    number: row['number'] as number,
    headSha: row['head_sha'] as string,
    baseSha: row['base_sha'] as string,
    gate: row['gate'] as StoredReviewRecord['gate'],
    reasons: readJson<string[]>(row['reasons'], [], isArray),
    findingsText: row['findings_text'] as string,
    findings: readJson<KeptFinding[]>(row['findings'], [], isArray),
    draftText: typeof row['draft_text'] === 'string' ? row['draft_text'] : null,
    coverage: readJson<KeptCoverage>(
      row['coverage'],
      { readInFull: [], diffOnly: [], deleted: [], binary: [] },
      isObject,
    ),
    lenses: readJson<KeptLens[]>(row['lenses'], [], isArray),
    postedKind: row['posted_kind'] as PostedKind,
    reviewId: nullable(row['review_id']),
    model: typeof row['model'] === 'string' ? row['model'] : null,
    costUsd: nullable(row['cost_usd']),
    costPartial: row['cost_partial'] === 1,
    inputTokens: nullable(row['input_tokens']),
    outputTokens: nullable(row['output_tokens']),
    cacheReadTokens: nullable(row['cache_read_tokens']),
    cacheWriteTokens: nullable(row['cache_write_tokens']),
    createdAt: row['created_at'] as number,
  }
}

/** `jobs.failure` of a done, approved job whose approval ended because the pull request moved to another base branch. */
const BASE_ENDED = 'approval:base-moved'

/** The statements behind `listOutcomes` and `forgetOutcomes`; exported so a test can read their query plans. */
export const LIST_OUTCOMES_SQL = `SELECT id, repo, number, outcome, review_id, posted_head, base_ref, repository_id, outcome_at, approval_settled_at, failure FROM jobs
         WHERE repo = ? AND number = ? AND outcome IS NOT NULL AND outcome_forgotten_at IS NULL
         ORDER BY outcome_at, id`

/** The statement behind `listOwnReviews`: the newest outcome of each pull request, kept when nothing was written for it. */
export const LIST_OWN_REVIEWS_SQL = `SELECT id, repo, number, title, findings, outcome_at FROM jobs AS j
         WHERE outcome = 'needs_you' AND review_id IS NULL AND outcome_forgotten_at IS NULL AND lower(author) = lower(?)
           AND NOT EXISTS (SELECT 1 FROM jobs AS later
                           WHERE later.repo = j.repo AND later.number = j.number AND later.outcome IS NOT NULL
                             AND later.outcome_forgotten_at IS NULL
                             AND (later.outcome_at > j.outcome_at OR (later.outcome_at = j.outcome_at AND later.id > j.id)))
         ORDER BY outcome_at DESC, id DESC LIMIT ?`

/** The statements behind `listArrivals`, `listFinishedReviews` and `countNotificationsSince`; exported so a test can read their query plans. */
export const LIST_ARRIVALS_SQL =
  'SELECT created_at FROM jobs WHERE created_at >= ? AND entered_backlog = 0 ORDER BY created_at, id'
export const LIST_FINISHED_REVIEWS_SQL = `SELECT j.updated_at AS at, j.created_at, j.revived_at, j.asked, j.promoted,
     (SELECT MAX(e.at) FROM events AS e WHERE e.repo = j.repo AND e.number = j.number AND e.kind = 'review_started'
        AND e.detail LIKE '${REVIEW_STARTED}%' AND e.head_sha = j.head_sha AND e.at <= j.updated_at) AS started
   FROM jobs AS j WHERE j.state = 'done' AND j.dry = 0 AND j.updated_at >= ? ORDER BY j.updated_at, j.id`
/** Leaves out the notices that only say nothing was posted on the owner's own pull request: they are left to nobody. */
const NOT_IDLE_OWN_SQL = `(kind <> 'needs_you' OR summary IS NULL OR (summary NOT IN (${OWN_IDLE_SUMMARIES.map(
  (said) => `'${said.replaceAll("'", "''")}'`,
).join(', ')}) AND summary NOT LIKE '%${OWN_DISMISSED_SINCE}'))`

/**
 * A posted review whose summary starts with the words of a request for changes is told apart in SQL: a request is its
 * own kind in a count, never a Comment (`requested`).
 */
const IS_REQUEST_SQL = `(kind = 'posted' AND summary IS NOT NULL AND substr(summary, 1, ${REQUEST_PREFIX.length}) = '${REQUEST_PREFIX}')`
const COUNTED_KIND_SQL = `CASE WHEN ${IS_REQUEST_SQL} THEN 'requested' ELSE kind END`
export const COUNT_NOTIFICATIONS_SQL = `SELECT ${COUNTED_KIND_SQL} AS kind, COUNT(*) AS n FROM notifications
  WHERE created_at >= ? AND dry = 0 AND repo IS NOT NULL AND kind <> 'reminder' AND ${NOT_IDLE_OWN_SQL} GROUP BY 1`
/** The statement behind `countReviewsEndedSince`: the notices a review's own end raised (a notice raised later about the same review, such as a held approval or a push, carries an episode and is left out); exported so a test can read its query plan. */
export const COUNT_REVIEWS_ENDED_SQL = `SELECT ${COUNTED_KIND_SQL} AS kind, COUNT(*) AS n FROM notifications
  WHERE created_at >= ? AND dry = 0 AND repo IS NOT NULL AND episode IS NULL AND kind <> 'reminder' AND ${NOT_IDLE_OWN_SQL} GROUP BY 1`
/** The statement behind `countFinishedByRepoSince`; exported so a test can read its query plan. The index is named because left alone the planner walks the whole repository index to avoid the GROUP BY's sort. */
export const COUNT_FINISHED_BY_REPO_SQL = `SELECT repo, COUNT(*) AS n FROM notifications INDEXED BY notifications_by_time
  WHERE created_at >= ? AND dry = 0 AND repo IS NOT NULL AND kind IN ('approved', 'posted', 'no_findings', 'failed')
  GROUP BY repo`
/** The statement behind `listNotificationsOfKindSince`; its third value is 1 for the rows of requests for changes and 0 for every other row of the kind; exported so a test can read its query plan. */
export const LIST_KIND_SINCE_SQL = `SELECT * FROM notifications
  WHERE created_at >= ? AND dry = 0 AND repo IS NOT NULL AND kind = ? AND ${IS_REQUEST_SQL} = ?
  ORDER BY created_at DESC, id DESC LIMIT ?`

/** The statement behind `getLatestRepoMemory`: a repository's newest record, by its `(repo, ...)` index prefix; exported so a test can read its query plan. */
export const LATEST_REPO_MEMORY_SQL = `SELECT number, created_at, coverage FROM review_records
  WHERE repo = ? ORDER BY created_at DESC, job_id DESC LIMIT 1`

/** The statement behind `getLatestRecordFindings`; exported so a test can read its query plan. */
export const LATEST_RECORD_FINDINGS_SQL = `SELECT job_id, findings FROM review_records
  WHERE repo = ? AND number = ? ORDER BY created_at DESC, job_id DESC LIMIT 1`

/** One job's pass rows, through the unique key on (job, attempt, pass); exported so a test can read its query plan. */
export const LIST_JOB_USAGE_SQL = 'SELECT * FROM pass_usage WHERE job_id = ? ORDER BY at, id'

/**
 * The two statements behind `listReviewRuns`, each given the job ids as one JSON list and driven by it, so the cost
 * follows the jobs named: the jobs by their id with each pull request's history through `events_by_pull`, and the pass
 * rows through the unique key on (job, attempt, pass). Exported so a test can read their query plans.
 */
export const REVIEW_RUN_JOBS_SQL = `SELECT j.id, j.title, j.state, j.created_at, j.updated_at, j.revived_at, j.asked, j.promoted, j.dry,
    j.entered_backlog, e.kind AS happened, e.at AS happened_at
  FROM json_each(?) AS w CROSS JOIN jobs AS j ON j.id = w.value
  LEFT JOIN events AS e ON e.repo = j.repo AND e.number = j.number AND e.head_sha = j.head_sha
    AND (e.kind = 'requested' OR (e.kind = 'review_started' AND e.detail LIKE '${REVIEW_STARTED}%'))`
export const REVIEW_RUN_USAGE_SQL =
  'SELECT u.* FROM json_each(?) AS w CROSS JOIN pass_usage AS u ON u.job_id = w.value'
/** The statement behind `listPullAuthors`, given `[repo, number]` pairs as one JSON list; exported so a test can read its query plan. */
export const PULL_AUTHORS_SQL = `SELECT json_extract(w.value, '$[0]') AS repo, json_extract(w.value, '$[1]') AS number,
    (SELECT author FROM jobs WHERE repo = json_extract(w.value, '$[0]') AND number = json_extract(w.value, '$[1]')
      ORDER BY id DESC LIMIT 1) AS author
  FROM json_each(?) AS w`
/** When PRowlet first found a pull request (see `pullFirstSeenAt`); the primary key makes it one lookup. */
export const PULL_FIRST_SEEN_SQL =
  'SELECT first_seen_at AS first_seen FROM pr_checks WHERE repo = ? AND number = ?'

/** The statement behind `listPullJobs`; exported so a test can read its query plan. */
export const LIST_PULL_JOBS_SQL =
  'SELECT * FROM jobs WHERE repo = ? AND number = ? ORDER BY id DESC LIMIT ?'

/** The statements behind `listPullNotifications` and `listPullEvents`; exported so a test can read their query plans. */
export const LIST_PULL_NOTIFICATIONS_SQL =
  'SELECT * FROM notifications WHERE repo = ? AND number = ? ORDER BY id DESC LIMIT ?'
export const LIST_PULL_EVENTS_SQL = `SELECT * FROM (SELECT * FROM events WHERE repo = ? AND number = ? ORDER BY id DESC LIMIT ?) ORDER BY id`

/** The statement behind `pullSince`'s jobs (newest first, forgotten outcomes included); exported so a test can read its query plan. */
export const PULL_SINCE_JOBS_SQL = `SELECT id, head_sha, rereview, dry, state, outcome, approval_settled_at FROM jobs
         WHERE repo = ? AND number = ? ORDER BY id DESC LIMIT ?`
const PULL_SINCE_JOBS = 20
const PULL_STATES: readonly string[] = ['open', 'closed', 'merged']

export const FORGET_OUTCOMES_SQL = `UPDATE jobs SET outcome_forgotten_at = ?
         WHERE repo = ? AND number = ? AND outcome IS NOT NULL AND outcome_forgotten_at IS NULL`

type Row = Record<string, unknown>

const OUTCOME_KINDS: readonly OutcomeKind[] = ['approved', 'needs_you', 'draft', 'posted']
const HEAD_PATTERN = /^[0-9a-f]{40}$/

function checkRepo(repo: unknown): void {
  if (typeof repo !== 'string' || repo.trim() === '')
    throw new StoreError('the repo must be a non-empty string')
}

function checkNumber(number: unknown): void {
  if (typeof number !== 'number' || !Number.isSafeInteger(number) || number <= 0) {
    throw new StoreError('the pull request number must be a positive integer')
  }
}

function checkNow(now: unknown): void {
  if (typeof now !== 'number' || !Number.isSafeInteger(now) || now < 0) {
    throw new StoreError('the time must be a non-negative integer')
  }
}

function checkHead(head: unknown): void {
  if (typeof head !== 'string' || !HEAD_PATTERN.test(head)) {
    throw new StoreError('an approval head must be 40 lower-case hex characters')
  }
}

function checkJobId(id: unknown): void {
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) {
    throw new StoreError('the job id must be a positive integer')
  }
}

const TURN_STAGES: readonly TurnStage[] = ['gathering', 'reading', 'writing']
const TURN_DOORS: readonly TurnAskedFrom[] = ['window', 'terminal', 'command']
const SQLITE_CONSTRAINT_UNIQUE = 2067

function checkNewTurn(turn: NewChatTurn): void {
  if (typeof turn !== 'object' || turn === null)
    throw new StoreError('a question must be an object')
  checkRepo(turn.repo)
  checkNumber(turn.number)
  checkNow(turn.askedAt)
  if (typeof turn.headSha !== 'string' || !HEAD_PATTERN.test(turn.headSha)) {
    throw new StoreError('a question head must be 40 lower-case hex characters')
  }
  if (typeof turn.question !== 'string' || turn.question === '') {
    throw new StoreError('a question must be non-empty text')
  }
  if (!TURN_DOORS.includes(turn.askedFrom)) {
    throw new StoreError('a question must come from the window, the terminal or the command')
  }
}

function checkTurnId(id: unknown): void {
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) {
    throw new StoreError('the turn id must be a positive integer')
  }
}

function checkTurnOutcome(outcome: TurnOutcome): void {
  if (typeof outcome !== 'object' || outcome === null) {
    throw new StoreError('a turn outcome must be an object')
  }
  if (!['answered', 'failed', 'cancelled'].includes(outcome.state)) {
    throw new StoreError('a turn ends answered, failed or cancelled')
  }
  for (const text of [
    outcome.answer,
    outcome.sources,
    outcome.failure,
    outcome.model,
    outcome.notes ?? null,
  ]) {
    if (text !== null && typeof text !== 'string') {
      throw new StoreError('a turn outcome text must be text or null')
    }
  }
  if (outcome.cannotTell !== null && typeof outcome.cannotTell !== 'boolean') {
    throw new StoreError('a turn outcome cannot-tell flag must be true, false or null')
  }
  for (const n of [outcome.costUsd, outcome.durationMs]) {
    if (n !== null && (typeof n !== 'number' || !Number.isFinite(n) || n < 0)) {
      throw new StoreError('a turn outcome figure must be a non-negative number or null')
    }
  }
  const counts = [
    outcome.inputTokens,
    outcome.outputTokens,
    outcome.cacheReadTokens,
    outcome.cacheWriteTokens,
    outcome.redactions,
  ]
  for (const n of counts) {
    if (n !== null && (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0)) {
      throw new StoreError('a turn outcome count must be a whole number from 0 or null')
    }
  }
}

function toTurn(row: Row): ChatTurn {
  const text = (key: string): string | null =>
    typeof row[key] === 'string' ? (row[key] as string) : null
  return {
    id: row['id'] as number,
    repo: row['repo'] as string,
    number: row['number'] as number,
    headSha: row['head_sha'] as string,
    state: row['state'] as TurnState,
    cancelRequested: row['cancel_requested'] === 1,
    stage: row['stage'] === null ? null : (row['stage'] as TurnStage),
    question: row['question'] as string,
    answer: text('answer'),
    sources: text('sources'),
    cannotTell: row['cannot_tell'] === null ? null : row['cannot_tell'] === 1,
    failure: text('failure'),
    model: text('model'),
    costUsd: nullable(row['cost_usd']),
    inputTokens: nullable(row['input_tokens']),
    outputTokens: nullable(row['output_tokens']),
    cacheReadTokens: nullable(row['cache_read_tokens']),
    cacheWriteTokens: nullable(row['cache_write_tokens']),
    durationMs: nullable(row['duration_ms']),
    redactions: nullable(row['redactions']),
    notes: text('notes'),
    askedAt: row['asked_at'] as number,
    answeredAt: nullable(row['answered_at']),
    askedFrom: row['asked_from'] as TurnAskedFrom,
  }
}

const isNullable = (value: unknown, type: 'string' | 'number'): boolean =>
  value === null || typeof value === type

const NOTIFY_KINDS: Record<NotifyKind, true> = {
  draft_ready: true,
  needs_you: true,
  no_findings: true,
  posted: true,
  approved: true,
  failed: true,
  reminder: true,
}
const CONDITIONS: Record<NotificationCondition, true> = { breaker: true, usage_limit: true }

const isOneOf = (value: unknown, names: Record<string, true>): boolean =>
  typeof value === 'string' && Object.hasOwn(names, value)

const isPositiveOrNull = (value: unknown): boolean =>
  value === null || (Number.isSafeInteger(value) && (value as number) > 0)

/** Null, or an object whose every count is a non-negative integer. */
const isCounts = (value: unknown): boolean =>
  value === null ||
  (typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.values(value).every((count) => Number.isSafeInteger(count) && (count as number) >= 0))

/** The rest of a finish that records an outcome, checked before anything is written. */
function checkFinishRest(
  id: unknown,
  findings: unknown,
  dry: unknown,
  notification: unknown,
): void {
  checkJobId(id)
  if (
    findings !== undefined &&
    (typeof findings !== 'number' || !Number.isSafeInteger(findings) || findings < 0)
  ) {
    throw new StoreError('the findings count must be a non-negative integer')
  }
  if (dry !== undefined && typeof dry !== 'boolean')
    throw new StoreError('dry must be true or false')
  if (notification === undefined) return
  const n = notification as Record<string, unknown>
  if (
    typeof notification !== 'object' ||
    notification === null ||
    Array.isArray(notification) ||
    !isOneOf(n['kind'], NOTIFY_KINDS) ||
    typeof n['title'] !== 'string' ||
    typeof n['dry'] !== 'boolean' ||
    !Number.isSafeInteger(n['createdAt']) ||
    (n['createdAt'] as number) < 0 ||
    !isPositiveOrNull(n['jobId']) ||
    !isPositiveOrNull(n['number']) ||
    !isNullable(n['repo'], 'string') ||
    !isNullable(n['headSha'], 'string') ||
    !isNullable(n['summary'], 'string') ||
    !isNullable(n['reviewId'], 'string') ||
    (n['condition'] !== null && !isOneOf(n['condition'], CONDITIONS)) ||
    !isNullable(n['episode'], 'string') ||
    !isCounts(n['counts'])
  ) {
    throw new StoreError('the notification must be a notification object')
  }
}

/** Refuses an outcome the table should never hold, before anything is written. */
function checkOutcome(outcome: NewOutcome): void {
  if (typeof outcome !== 'object' || outcome === null || Array.isArray(outcome)) {
    throw new StoreError('an outcome must be an object')
  }
  if (!OUTCOME_KINDS.includes(outcome.kind)) {
    throw new StoreError('an outcome must be approved, needs_you, draft or posted')
  }
  if (outcome.reviewId === null) {
    if (outcome.kind !== 'needs_you')
      throw new StoreError('only a needs_you outcome may have no review id')
  } else if (!Number.isSafeInteger(outcome.reviewId) || outcome.reviewId <= 0) {
    throw new StoreError('an outcome review id must be a positive integer')
  }
  if (typeof outcome.postedHead !== 'string' || !HEAD_PATTERN.test(outcome.postedHead)) {
    throw new StoreError('an outcome posted head must be 40 lower-case hex characters')
  }
  if (typeof outcome.repositoryId !== 'string' || outcome.repositoryId.trim() === '') {
    throw new StoreError('an outcome repository id must not be empty')
  }
  if (
    outcome.holdsApproval !== undefined &&
    (outcome.holdsApproval !== true || outcome.kind !== 'posted')
  ) {
    throw new StoreError('only a posted outcome can hold an approval')
  }
  if (
    outcome.unconfirmedApproval !== undefined &&
    (outcome.unconfirmedApproval !== true || outcome.kind !== 'needs_you')
  ) {
    throw new StoreError('only a needs_you outcome can leave an approval unconfirmed')
  }
  if (outcome.heldMinors !== undefined) {
    if (outcome.holdsApproval !== true)
      throw new StoreError('only a held approval can keep a verdict')
    const text = JSON.stringify(outcome.heldMinors)
    if (typeof outcome.heldMinors !== 'object' || text.length > HELD_MINORS_MAX_CHARS) {
      throw new StoreError('the verdict a held approval keeps is too large')
    }
  }
  if (outcome.holdsApproval !== undefined && outcome.unconfirmedApproval !== undefined) {
    throw new StoreError('an outcome is held or unconfirmed, not both')
  }
}

const PIN_PATTERN = /^[0-9]{1,20}$/

/** A pinned id as stored, or null when it is not 1 to 20 digits (a file edited by hand). */
function readPinValue(value: unknown): string | null {
  return typeof value === 'string' && PIN_PATTERN.test(value) ? value : null
}

function toPin(row: Row): RepoPin {
  const at = row['pinned_at']
  return {
    repo: String(row['repo']),
    repositoryId: readPinValue(row['repository_id']),
    pinnedAt: typeof at === 'number' ? at : 0,
  }
}

function toOutcome(row: Row): StoredOutcome {
  return {
    jobId: row['id'] as number,
    repo: row['repo'] as string,
    number: row['number'] as number,
    kind: row['outcome'] as OutcomeKind,
    reviewId: (row['review_id'] as number | null) ?? null,
    postedHead: row['posted_head'] as string,
    baseRef: row['base_ref'] as string,
    baseEnded: row['failure'] === BASE_ENDED,
    repositoryId: row['repository_id'] as string,
    outcomeAt: row['outcome_at'] as number,
    approvalSettled:
      row['approval_settled_at'] !== null && row['approval_settled_at'] !== undefined,
  }
}

function toJob(row: Row): QueuedJob {
  return {
    id: row['id'] as number,
    repo: row['repo'] as string,
    number: row['number'] as number,
    headSha: row['head_sha'] as string,
    baseSha: row['base_sha'] as string,
    baseRef: row['base_ref'] as string,
    title: row['title'] as string,
    author: row['author'] as string,
    via: row['via'] as QueuedJob['via'],
    state: row['state'] as QueueState,
    source: row['source'] as QueuedJob['source'],
    attempts: row['attempts'] as number,
    failure: (row['failure'] as string | null) ?? null,
    findings: (row['findings'] as number | null) ?? null,
    dry: row['dry'] === 1,
    rereview: Number(row['rereview']) > 0,
    began: row['rereview'] === 2,
    ownerRequested: row['owner_requested'] === 1,
    requestSpent: row['request_spent'] === 1,
    asked: row['asked'] as number,
    promoted: row['promoted'] === 1,
    lastFailedAt: (row['last_failed_at'] as number | null) ?? null,
    createdAt: row['created_at'] as number,
    updatedAt: row['updated_at'] as number,
  }
}

function toEvent(r: Row): StoredEvent {
  return {
    id: r['id'] as number,
    at: r['at'] as number,
    kind: r['kind'] as EventKind,
    repo: (r['repo'] as string | null) ?? null,
    number: (r['number'] as number | null) ?? null,
    headSha: (r['head_sha'] as string | null) ?? null,
    detail: r['detail'] as string,
  }
}

function toNotification(row: Row): StoredNotification {
  const str = (key: string): string | null => (row[key] as string | null) ?? null
  const num = (key: string): number | null => (row[key] as number | null) ?? null
  const counts = str('counts')
  return {
    id: row['id'] as number,
    jobId: num('job_id'),
    kind: row['kind'] as StoredNotification['kind'],
    repo: str('repo'),
    number: num('number'),
    headSha: str('head_sha'),
    title: row['title'] as string,
    summary: str('summary'),
    counts: counts === null ? null : (JSON.parse(counts) as StoredNotification['counts']),
    reviewId: str('review_id'),
    condition: str('condition') as StoredNotification['condition'],
    episode: str('episode'),
    dry: row['dry'] === 1,
    createdAt: row['created_at'] as number,
    notifiedAt: num('notified_at'),
    attempts: row['attempts'] as number,
    retryAt: num('retry_at'),
    lastTouchedAt: num('last_touched_at'),
    reminded: row['reminded'] === 1,
    reminderOf: num('reminder_of'),
    touchRetryAt: num('touch_retry_at'),
  }
}

function toNoteUse(row: Row): NoteUse {
  return {
    noteId: row['note_id'] as string,
    lastUsedAt: row['last_used_at'] as number,
    timesShown: row['times_shown'] as number,
    timesSetAside: row['times_set_aside'] as number,
  }
}

function toCheck(row: Row): StoredCheck {
  return {
    repo: row['repo'] as string,
    number: row['number'] as number,
    seenUpdatedAt: (row['seen_updated_at'] as string | null) ?? null,
    verdict: row['verdict'] as StoredCheck['verdict'],
    reason: (row['reason'] as StoredCheck['reason']) ?? null,
    baseline: row['baseline'] === 1,
    checkedAt: row['checked_at'] as number,
    fingerprint: (row['fingerprint'] as string | null) ?? null,
    detail: (row['detail'] as string | null) ?? null,
  }
}

/**
 * Opens (creating if needed) the database at `path`, or an in-memory one for `:memory:`. A new
 * file is made owner-only (0600) in a 0700 folder before SQLite touches it, so its journal files
 * inherit that mode.
 */
const OWN_SKIPS = `SELECT DISTINCT repo FROM pr_checks
  WHERE verdict = 'skipped' AND reason = 'own_pull_request' AND checked_at >= ? ORDER BY repo LIMIT 1000`

export type StateReader = {
  getState(): WatchState
  listJobs(states: readonly QueueState[]): QueuedJob[]
  /** The pinned repository ids; none when the file predates the table. */
  listPins(): RepoPin[]
  /** The requests for changes that stand or are being written, oldest first; none when the file predates the request ledger. */
  listStandingChangeRequests(): StoredChangeRequest[]
  /** The repositories with a pull request of the owner's own left alone at `since` or later. */
  listOwnSkips(since: number): string[]
  /** Every stored pass since `since` (null for all time), oldest first; none when the file predates the table. */
  listUsage(since: number | null): StoredPassUsage[]
  /** The notes ever given to a review, with when and how often; none when the file predates the table. */
  listNoteUse(): NoteUse[]
  /** The repository ids PRowlet's own outcome and approval records carry for `repo`; none when the file predates them. */
  listRecordedRepositoryIds(repo: string): RecordedRepositoryIds
  close(): void
}

/**
 * Opens an existing database for reading the state values only: no mode change, no WAL setting, no
 * migration, no write to the database file. SQLite may still create the shared-memory files
 * (`state.db-shm`, `state.db-wal`) beside a WAL database it opens, when the folder is writable; with a
 * folder that is not writable (or a lock it cannot take) the open fails. A newer schema is refused
 * like `openWatchStore` does.
 */
export async function openWatchStateReadOnly(path: string): Promise<StateReader> {
  const { DatabaseSync } = await loadSqlite()
  let db: InstanceType<typeof DatabaseSync>
  try {
    db = new DatabaseSync(path, { readOnly: true })
    db.exec('PRAGMA busy_timeout = 5000;')
    const have = (db.prepare('PRAGMA user_version').get() as Row)['user_version'] as number
    if (have > MIGRATIONS.length) {
      throw new StoreError(
        `the state database is from a newer PRowlet (schema ${have}; this one knows ${MIGRATIONS.length}); update PRowlet`,
        NEWER_SCHEMA_CODE,
      )
    }
  } catch (error) {
    if (error instanceof StoreError) throw error
    const errcode = (error as { errcode?: unknown }).errcode
    throw new StoreError(
      `the state database could not be opened (${(error as Error).message})`,
      typeof errcode === 'number' ? `sqlite-${errcode}` : 'error',
    )
  }
  return {
    getState() {
      const state: Record<string, unknown> = { ...INITIAL_WATCH_STATE }
      try {
        for (const row of db.prepare('SELECT key, value FROM kv').all() as Row[]) {
          state[row['key'] as string] = JSON.parse(row['value'] as string)
        }
      } catch {
        throw new StoreError('the state database could not be read')
      }
      return state as WatchState
    },
    listJobs(states) {
      try {
        const marks = states.map(() => '?').join(', ')
        const rows = db
          .prepare(`SELECT * FROM jobs WHERE state IN (${marks}) ORDER BY created_at, id`)
          .all(...states) as Row[]
        return rows.map(toJob)
      } catch {
        throw new StoreError('the state database could not be read')
      }
    },
    listPins() {
      try {
        return (
          db
            .prepare('SELECT repo, repository_id, pinned_at FROM repo_pins ORDER BY repo')
            .all() as Row[]
        ).map(toPin)
      } catch (error) {
        // A file from before version 9 has no such table: no pins, not a failure.
        if (/no such table/i.test((error as Error).message)) return []
        throw new StoreError('the state database could not be read')
      }
    },
    listStandingChangeRequests() {
      try {
        return (
          db
            .prepare(
              `SELECT ${REQUEST_COLUMNS} FROM change_requests WHERE ${LIVE_REQUEST} ORDER BY logged_at, job_id`,
            )
            .all() as Row[]
        ).map(requestOf)
      } catch (error) {
        // A file from before the request ledger has no such table: nothing stands.
        if (/no such table/i.test((error as Error).message)) return []
        throw new StoreError('the state database could not be read')
      }
    },
    listOwnSkips(since) {
      try {
        return (db.prepare(OWN_SKIPS).all(since) as Row[]).map((r) => r['repo'] as string)
      } catch {
        throw new StoreError('the state database could not be read')
      }
    },
    listUsage(since) {
      try {
        const rows = db
          .prepare('SELECT * FROM pass_usage WHERE at >= ? ORDER BY at, id')
          .all(since ?? 0) as Row[]
        return rows.map(toPassUsage)
      } catch (error) {
        if (/no such table/i.test((error as Error).message)) return []
        throw new StoreError('the state database could not be read')
      }
    },
    listNoteUse() {
      try {
        return (
          db
            .prepare('SELECT note_id, last_used_at, times_shown, times_set_aside FROM memory_use')
            .all() as Row[]
        ).map(toNoteUse)
      } catch (error) {
        const message = (error as Error).message
        // A file from before version 23 has no such table: no note has been used.
        if (/no such table/i.test(message)) return []
        // A file at version 23 has the table but not the count of findings set aside.
        if (/no such column/i.test(message)) {
          try {
            return (
              db.prepare('SELECT note_id, last_used_at, times_shown FROM memory_use').all() as Row[]
            ).map((row) => toNoteUse({ ...row, times_set_aside: 0 }))
          } catch {
            throw new StoreError('the state database could not be read')
          }
        }
        throw new StoreError('the state database could not be read')
      }
    },
    listRecordedRepositoryIds(repo) {
      try {
        return recordedIds((sql, ...params) => db.prepare(sql).all(...params) as Row[], repo)
      } catch {
        throw new StoreError('the state database could not be read')
      }
    },
    close: () => db.close(),
  }
}

/**
 * The repository ids a repository's outcome rows and approval holds carry. The two tables are read apart, each with its
 * own fallback: a file from before approval holds still gives its outcome rows, and one from before the outcome columns
 * gives what it has.
 */
function recordedIds(
  all: (sql: string, ...params: string[]) => Row[],
  repo: string,
): RecordedRepositoryIds {
  const rows = (sql: string): Row[] => {
    try {
      return all(sql, repo)
    } catch (error) {
      if (/no such (table|column)/i.test((error as Error).message)) return []
      throw error
    }
  }
  const jobs = rows(
    'SELECT repository_id, outcome FROM jobs WHERE repo = ? AND repository_id IS NOT NULL',
  )
  const holds = rows('SELECT repository_id FROM approval_holds WHERE repo = ?')
  const distinct = (ids: string[]): string[] => [...new Set(ids)].sort()
  const backed = [
    ...holds.map((r) => String(r['repository_id'])),
    ...jobs.filter((r) => r['outcome'] === 'approved').map((r) => String(r['repository_id'])),
  ]
  return {
    all: distinct([...backed, ...jobs.map((r) => String(r['repository_id']))]),
    approvalBacked: distinct(backed),
  }
}

function countByKind(rows: readonly Row[]): NotificationCounts {
  const counts: NotificationCounts = {
    draft_ready: 0,
    needs_you: 0,
    no_findings: 0,
    approved: 0,
    posted: 0,
    requested: 0,
    failed: 0,
  }
  for (const row of rows) {
    const kind = row['kind'] as keyof NotificationCounts
    if (Object.hasOwn(counts, kind)) counts[kind] = Number(row['n'])
  }
  return counts
}

export async function openWatchStore(path: string): Promise<WatchStore> {
  const { DatabaseSync } = await loadSqlite()
  if (path !== ':memory:') {
    mkdirSync(dirname(path), { recursive: true, mode: DIR_MODE })
    closeSync(openSync(path, 'a', FILE_MODE))
    chmodSync(path, FILE_MODE)
  }
  let opened: InstanceType<typeof DatabaseSync> | undefined
  try {
    opened = new DatabaseSync(path)
    opened.exec(
      'PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA journal_size_limit = 16777216;',
    )
    migrate(opened)
    // The inbox's per-repository count names this index, and a statement is prepared when it is first read: a missing
    // index is refused here, at start, not at the first read of the inbox.
    try {
      opened.prepare(COUNT_FINISHED_BY_REPO_SQL)
    } catch (error) {
      if (/no such index/i.test((error as Error).message)) {
        throw new StoreError(
          'the state database has no index named notifications_by_time, which the inbox reads by: restore the file or let PRowlet rebuild it',
        )
      }
      throw error
    }
  } catch (error) {
    // a handle left open would later close over another database's -wal and -shm at the same path
    try {
      opened?.close()
    } catch {
      // already closed
    }
    if (error instanceof StoreError) throw error
    const errcode = (error as { errcode?: unknown }).errcode
    throw new StoreError(
      `the state database could not be opened (${(error as Error).message})`,
      typeof errcode === 'number' ? `sqlite-${errcode}` : undefined,
    )
  }
  const db = opened

  const get = (sql: string, ...params: (string | number)[]): Row | undefined =>
    db.prepare(sql).get(...params) as Row | undefined
  const all = (sql: string, ...params: (string | number)[]): Row[] =>
    db.prepare(sql).all(...params) as Row[]
  const run = (sql: string, ...params: (string | number | null)[]): number =>
    Number(db.prepare(sql).run(...params).changes)
  const transaction = <T>(fn: () => T): T => {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  /** GitHub holds the request, so the record kept before it was sent says so: the finished review's record never came. */
  const recordRequestSent = (jobId: number, reviewId: number): void => {
    run(
      `UPDATE review_records SET posted_kind = 'changes_requested', review_id = ?
       WHERE job_id = ? AND json_extract(coverage, '$.requestIntent') = 1`,
      reviewId,
      jobId,
    )
  }

  const insertTurn = (
    turn: NewChatTurn,
    day: { max: number; since: number } | null,
  ): number | null | 'day_full' => {
    checkNewTurn(turn)
    try {
      return transaction(() => {
        if (day !== null) {
          const asked = get('SELECT COUNT(*) AS n FROM chat_turns WHERE asked_at >= ?', day.since)
          if (Number((asked as Row)['n']) >= day.max) return 'day_full'
        }
        run(
          'INSERT OR IGNORE INTO pull_retention (repo, number) VALUES (?, ?)',
          turn.repo,
          turn.number,
        )
        db.prepare(
          `INSERT INTO chat_turns (repo, number, head_sha, state, question, asked_at, asked_from)
             VALUES (?, ?, ?, 'asked', ?, ?, ?)`,
        ).run(turn.repo, turn.number, turn.headSha, turn.question, turn.askedAt, turn.askedFrom)
        return Number((get('SELECT last_insert_rowid() AS id') as Row)['id'])
      })
    } catch (error) {
      // The unique index on pending turns is the busy check.
      if ((error as { errcode?: unknown }).errcode === SQLITE_CONSTRAINT_UNIQUE) return null
      throw error
    }
  }

  const writeState = (patch: Partial<WatchState>): void => {
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) continue
      run(
        'INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
        key,
        JSON.stringify(value),
      )
    }
  }

  const insertNotification = (n: NewNotification, reminderOf: number | null): number | null => {
    const changes = run(
      `INSERT INTO notifications (job_id, kind, repo, number, head_sha, title, summary, counts, review_id,
         condition, episode, dry, created_at, reminder_of)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT DO NOTHING`,
      n.jobId,
      n.kind,
      n.repo,
      n.number,
      n.headSha,
      n.title,
      n.summary,
      n.counts === null ? null : JSON.stringify(n.counts),
      n.reviewId,
      n.condition,
      n.episode,
      n.dry ? 1 : 0,
      n.createdAt,
      reminderOf,
    )
    if (changes === 0) return null
    const id = (get('SELECT last_insert_rowid() AS id') as Row)['id'] as number
    if (keep.notificationsKept !== null) {
      run(
        `DELETE FROM notifications
         WHERE id <= (SELECT id FROM notifications ORDER BY id DESC LIMIT 1 OFFSET ?)
           AND (notified_at IS NOT NULL OR dry = 1) AND NOT ${IN_INBOX}`,
        keep.notificationsKept,
      )
    }
    return id
  }

  /** What the store keeps of its history and its notifications: all of it until `setRetention` says otherwise. */
  const keep: { historyRowsKept: number | null; notificationsKept: number | null } = {
    historyRowsKept: null,
    notificationsKept: null,
  }

  /** Writes one history row and trims the history to what is kept; the caller holds the transaction. */
  const insertEvent = (event: HistoryEvent, now: number): void => {
    run(
      `INSERT INTO events (at, kind, repo, number, head_sha, detail) VALUES (?, ?, ?, ?, ?, ?)`,
      now,
      event.kind,
      event.repo,
      event.number,
      event.headSha,
      event.detail,
    )
    if (keep.historyRowsKept !== null) {
      run(
        `DELETE FROM events WHERE id < (SELECT id FROM events ORDER BY id DESC LIMIT 1 OFFSET ?)`,
        keep.historyRowsKept - 1,
      )
    }
  }

  /** Writes the history row for a review the owner asked for that was dropped: the label and the reason's sentence. */
  const tellDrop = (repo: string, number: number, reason: string | null, now: number): void => {
    insertEvent(
      { kind: 'dropped', repo, number, headSha: null, detail: droppedSentence(reason) },
      now,
    )
  }

  /** The small values in `kv`, with what is not stored yet at its start value. */
  const readState = (): WatchState => {
    const state: Record<string, unknown> = { ...INITIAL_WATCH_STATE }
    for (const row of all('SELECT key, value FROM kv')) {
      try {
        state[row['key'] as string] = JSON.parse(row['value'] as string)
      } catch {
        // a damaged file as far as a reset is concerned: it takes the same path as a corrupt page
        throw new StoreError(
          `the state database holds an unreadable value for '${String(row['key'])}'`,
          'sqlite-11',
        )
      }
    }
    return state as WatchState
  }

  const forgetKept = (repo: string, number: number): void => {
    run('DELETE FROM kept_passes WHERE repo = ? AND number = ?', repo.toLowerCase(), number)
  }
  const forgetKeptOfJob = (jobId: number): void => {
    const job = get('SELECT repo, number FROM jobs WHERE id = ?', jobId)
    if (job !== undefined) forgetKept(job['repo'] as string, job['number'] as number)
  }

  /** Records when the owner's own ask started a job's review; null drops it, as for a job queued by something else. */
  /**
   * A job queued again after its approval ended starts clean: the record that stops a second approval of the head and
   * any hold go, and the job's once-only notices of a moved head can be raised for the next approval.
   */
  const endEarlierApproval = (id: number, now: number): void => {
    run(
      `DELETE FROM approval_log WHERE (repo, number, head_sha) IN (SELECT repo, number, head_sha FROM jobs WHERE id = ?)`,
      id,
    )
    run('UPDATE approval_holds SET settled_at = ? WHERE job_id = ? AND settled_at IS NULL', now, id)
    run(
      `UPDATE notifications SET episode = episode || ':before:' || id WHERE episode IN (?, ?)`,
      `head_move:${id}`,
      `withdraw_failed:${id}`,
    )
  }

  const noteOwnAsk = (jobId: number, at: number | null): void => {
    const { [jobId]: earlier, ...others } = readState().ownAsks
    if (at === null && earlier === undefined) return
    writeState({ ownAsks: at === null ? others : { ...others, [jobId]: at } })
  }

  return {
    setRetention(limits) {
      keep.historyRowsKept = limits.historyRowsKept
      keep.notificationsKept = limits.notificationsKept
    },

    sweepRetention(now, keepReviewDays) {
      checkNow(now)
      if (!Number.isSafeInteger(keepReviewDays) || keepReviewDays < 0) {
        throw new StoreError('keep_review_days must be a whole number of days from 0')
      }
      return sweepRetention(db, { now, keepReviewDays, state: readState, ...keep })
    },

    getState() {
      return readState()
    },

    patchState(patch) {
      transaction(() => writeState(patch))
    },

    getCheck(repo, number) {
      const row = get('SELECT * FROM pr_checks WHERE repo = ? AND number = ?', repo, number)
      return row === undefined ? undefined : toCheck(row)
    },

    // A check being read again is `pending` until the read ends, with no reason but a rule that went: it is left out for
    // that moment.
    listPullsBy(author: string): string[] {
      return all(
        'SELECT DISTINCT repo, number FROM jobs WHERE author = ? COLLATE NOCASE',
        author,
      ).map((r) => `${r['repo'] as string}#${r['number'] as number}`)
    },

    listOwnSkips(since: number): string[] {
      return all(OWN_SKIPS, since).map((r) => r['repo'] as string)
    },

    saveCheck(check: StoredCheck, job?: NewJob, alsoUnder?: string): SaveResult {
      return transaction(() => {
        run(
          `INSERT INTO pr_checks (repo, number, seen_updated_at, verdict, reason, baseline, first_seen_at, checked_at, fingerprint, detail)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (repo, number) DO UPDATE SET
             seen_updated_at = excluded.seen_updated_at, verdict = excluded.verdict, reason = excluded.reason,
             baseline = MAX(baseline, excluded.baseline), checked_at = excluded.checked_at,
             fingerprint = excluded.fingerprint, detail = excluded.detail`,
          check.repo,
          check.number,
          check.seenUpdatedAt,
          check.verdict,
          check.reason,
          check.baseline ? 1 : 0,
          check.checkedAt,
          check.checkedAt,
          check.fingerprint,
          check.detail,
        )
        // `not_open` covers a merged pull request too, whose passes stay: whoever read it removes a closed one's
        if (check.reason === 'repo_not_allowed') {
          forgetKept(check.repo, check.number)
        }
        if (job === undefined) {
          const decided =
            check.verdict === 'skipped' &&
            check.reason !== null &&
            !UNDECIDED_SKIPS.has(check.reason)
          const waitingWhere = `number = ? AND repo IN (?, ?) AND state IN ('queued', 'backlog')
                   AND NOT (rereview > 0 AND ? IN (${[...REREVIEW_PASSES].map(() => '?').join(', ')}))`
          const waitingParams = [
            check.number,
            check.repo,
            alsoUnder ?? check.repo,
            check.reason,
            ...REREVIEW_PASSES,
          ]
          // Whether an owner-requested job is about to be dropped: the drop is then told in the history.
          const asked =
            decided && check.reason !== null
              ? get(
                  `SELECT 1 AS found FROM jobs WHERE ${waitingWhere} AND owner_requested = 1 LIMIT 1`,
                  ...(waitingParams as (string | number)[]),
                ) !== undefined
              : false
          const dropped = decided
            ? run(
                `UPDATE jobs SET state = 'dropped', failure = ?, updated_at = ?
                 WHERE ${waitingWhere}`,
                check.reason,
                check.checkedAt,
                ...(waitingParams as (string | number)[]),
              )
            : 0
          const told = dropped > 0 && asked
          if (told) tellDrop(check.repo, check.number, check.reason, check.checkedAt)
          return { job: 'none', dropped, told }
        }
        const now = check.checkedAt
        const carried = job.asked !== undefined && job.asked > 0 ? job.asked : 0
        // A job the watcher queued passed the requested-reviewer gate, but for the owner's own, which says so; a re-review
        // only when the job it came from did.
        const ownerRequested =
          job.rereview === true
            ? job.ownerRequested === true || carried > 0
              ? 1
              : 0
            : job.ownerRequested === false
              ? 0
              : 1
        const requestSpent = job.rereview === true && job.requestSpent === true ? 1 : 0
        const existing = get(
          'SELECT id, state FROM jobs WHERE repo = ? AND number = ? AND head_sha = ?',
          job.repo,
          job.number,
          job.headSha,
        )
        if (
          existing !== undefined &&
          carried > 0 &&
          (existing['state'] === 'queued' || existing['state'] === 'backlog')
        ) {
          // The head's job has not run: the owner's ask rides on it.
          run(
            `UPDATE jobs SET state = 'queued', promoted = 1, rereview = 1, owner_requested = 1, request_spent = 1, asked = MAX(asked, ?), updated_at = ? WHERE id = ?`,
            carried,
            now,
            existing['id'] as number,
          )
          return { job: 'inserted', dropped: 0, told: false }
        }
        if (
          existing !== undefined &&
          existing['state'] !== 'superseded' &&
          existing['state'] !== 'dropped'
        )
          return { job: 'duplicate', dropped: 0, told: false }
        // A pull request the owner asked for (`prowlet review`) stays asked-for when its head moves
        // before the review has run: the newest earlier job was asked for and never reviewed.
        const earlier = get(
          `SELECT state, promoted, rereview FROM jobs WHERE repo = ? AND number = ? AND head_sha <> ?
           ORDER BY updated_at DESC, id DESC LIMIT 1`,
          job.repo,
          job.number,
          job.headSha,
        )
        const asked =
          carried > 0 ||
          (earlier !== undefined &&
            earlier['promoted'] === 1 &&
            ['queued', 'backlog', 'superseded'].includes(earlier['state'] as string))
        // A first review that started stays started on the new head, whoever queues it: the request it began under
        // may be used up before the new head's review runs.
        const began =
          job.began === true ||
          (job.rereview !== true &&
            earlier !== undefined &&
            earlier['rereview'] === 2 &&
            ['queued', 'superseded'].includes(earlier['state'] as string))
        const rereview = began ? 2 : job.rereview === true ? 1 : 0
        const state = asked && job.state === 'backlog' ? 'queued' : job.state
        const promoted = asked ? 1 : 0
        // A new head makes the pull request's older job that is still waiting out of date.
        run(
          `UPDATE jobs SET state = 'superseded', updated_at = ?
           WHERE repo = ? AND number = ? AND head_sha <> ? AND state IN ('queued', 'backlog')`,
          now,
          job.repo,
          job.number,
          job.headSha,
        )
        if (existing !== undefined) {
          // The head came back (a force-push undone) or a refusal was lifted (a label removed): its
          // old, superseded or dropped row is waiting again, and not at the owner's ask.
          noteOwnAsk(existing['id'] as number, null)
          run(
            `UPDATE jobs SET state = ?, failure = NULL, attempts = 0, promoted = ?, rereview = ?, owner_requested = MAX(owner_requested, ?), request_spent = MAX(request_spent, ?), asked = MAX(asked, ?), entered_backlog = MAX(entered_backlog, ?), updated_at = ? WHERE id = ?`,
            state,
            promoted,
            rereview,
            ownerRequested,
            requestSpent,
            carried,
            state === 'backlog' ? 1 : 0,
            now,
            existing['id'] as number,
          )
          return { job: 'inserted', dropped: 0, told: false }
        }
        run(
          `INSERT INTO jobs (repo, number, head_sha, base_sha, base_ref, title, author, via, state, source, promoted, rereview, owner_requested, request_spent, asked, entered_backlog, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          job.repo,
          job.number,
          job.headSha,
          job.baseSha,
          job.baseRef,
          job.title,
          job.author,
          job.via,
          state,
          job.source,
          promoted,
          rereview,
          ownerRequested,
          requestSpent,
          carried,
          state === 'backlog' ? 1 : 0,
          now,
          now,
        )
        return { job: 'inserted', dropped: 0, told: false }
      })
    },

    recordPending(items, now, statePatch) {
      transaction(() => {
        for (const item of items) {
          run(
            `INSERT INTO pr_checks (repo, number, seen_updated_at, verdict, reason, baseline, first_seen_at, checked_at,
                                    source, listed, request_at, event_at)
             VALUES (?, ?, ?, 'pending', ?, 0, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (repo, number) DO UPDATE SET
               verdict = 'pending', reason = excluded.reason, detail = NULL,
               read_attempts = CASE WHEN verdict = 'pending' THEN read_attempts ELSE 0 END,
               seen_updated_at = COALESCE(excluded.seen_updated_at, seen_updated_at),
               source = CASE WHEN verdict = 'pending' AND source = 'notification' THEN source ELSE excluded.source END,
               request_at = COALESCE(excluded.request_at, request_at),
               event_at = COALESCE(excluded.event_at, event_at),
               listed = MAX(listed, excluded.listed)
             WHERE verdict = 'pending' OR excluded.event_at IS NULL OR event_at IS NULL OR excluded.event_at > event_at`,
            item.repo,
            item.number,
            item.seenUpdatedAt,
            item.leftOutBy ?? null,
            now,
            now,
            item.source,
            item.listed ? 1 : 0,
            item.requestAt,
            item.eventAt,
          )
        }
        if (statePatch !== undefined) writeState(statePatch)
      })
    },

    noteReadFailure(repo, number) {
      const row = get(
        `UPDATE pr_checks SET read_attempts = read_attempts + 1
         WHERE repo = ? AND number = ? AND verdict = 'pending' RETURNING read_attempts`,
        repo,
        number,
      )
      return row === undefined ? 0 : (row['read_attempts'] as number)
    },

    listPending(limit, leave = []) {
      return all(
        `SELECT repo, number, source, listed, request_at, seen_updated_at FROM pr_checks
         WHERE verdict = 'pending' AND ${notLeft('repo', 'number')}
         ORDER BY first_seen_at, repo, number LIMIT ?`,
        leftKeys(leave),
        limit ?? -1,
      ).map((r): PendingCheck => ({
        repo: r['repo'] as RepoKey,
        number: r['number'] as number,
        source: r['source'] as Source,
        listed: r['listed'] === 1,
        requestAt: (r['request_at'] as string | null) ?? null,
        seenUpdatedAt: (r['seen_updated_at'] as string | null) ?? null,
      }))
    },

    countPending(leave = []) {
      return Number(
        get(
          `SELECT COUNT(*) AS n FROM pr_checks WHERE verdict = 'pending' AND ${notLeft('repo', 'number')}`,
          leftKeys(leave),
        )?.['n'] ?? 0,
      )
    },

    listJobs(states) {
      const rows =
        states === undefined || states.length === 0
          ? all('SELECT * FROM jobs ORDER BY created_at, id')
          : all(
              `SELECT * FROM jobs WHERE state IN (${states.map(() => '?').join(', ')}) ORDER BY created_at, id`,
              ...states,
            )
      return rows.map(toJob)
    },

    listPullJobs(repo, number, limit) {
      return all(LIST_PULL_JOBS_SQL, repo, number, Math.max(0, Math.floor(limit))).map(toJob)
    },

    pullFirstSeenAt(repo, number) {
      const row = get(PULL_FIRST_SEEN_SQL, repo, number)
      const at = row?.['first_seen']
      return typeof at === 'number' ? at : null
    },

    changeMark() {
      const row = get(
        'SELECT (SELECT data_version FROM pragma_data_version) AS version, total_changes() AS changes',
      )
      return `${String(row?.['version'])}:${String(row?.['changes'])}`
    },

    markBegan(id) {
      run('UPDATE jobs SET rereview = 2 WHERE id = ? AND rereview = 0 AND asked = 0', id)
    },

    claimNext(now, skip = []) {
      const row = get(
        `UPDATE jobs SET state = 'reviewing', updated_at = ?
         WHERE id = (SELECT id FROM jobs WHERE state = 'queued'
                     AND id NOT IN (SELECT value FROM json_each(?))
                     ORDER BY last_failed_at IS NOT NULL, last_failed_at, promoted DESC, created_at, id LIMIT 1)
         RETURNING *`,
        now,
        JSON.stringify(skip),
      )
      return row === undefined ? undefined : toJob(row)
    },

    releaseClaim(id, now, reason, maxAttempts, notification) {
      return transaction(() => {
        run(
          `UPDATE jobs SET attempts = attempts + 1, last_failed_at = ?, updated_at = ? WHERE id = ? AND state = 'reviewing'`,
          now,
          now,
          id,
        )
        const row = get('SELECT attempts FROM jobs WHERE id = ?', id)
        const failed = row !== undefined && (row['attempts'] as number) >= maxAttempts
        run(
          `UPDATE jobs SET state = ?, failure = ?, updated_at = ? WHERE id = ? AND state = 'reviewing'`,
          failed ? 'failed' : 'queued',
          failed ? reason : null,
          now,
          id,
        )
        if (failed && notification !== undefined) insertNotification(notification, null)
        return failed ? 'failed' : 'requeued'
      })
    },

    requeue(id, now) {
      run(
        `UPDATE jobs SET state = 'queued', last_failed_at = ?, updated_at = ? WHERE id = ? AND state = 'reviewing'`,
        now,
        now,
        id,
      )
    },

    unclaim(id, now) {
      run(
        `UPDATE jobs SET state = 'queued', updated_at = ? WHERE id = ? AND state = 'reviewing'`,
        now,
        id,
      )
    },

    sendBack(id, now) {
      run(`UPDATE jobs SET last_failed_at = ? WHERE id = ? AND state = 'queued'`, now, id)
    },

    holdForUsageLimit(id, pause, now, day) {
      transaction(() => {
        writeState({ usageLimit: pause })
        run(
          `UPDATE jobs SET state = 'queued', updated_at = ? WHERE id = ? AND state = 'reviewing'`,
          now,
          id,
        )
        run(
          `INSERT INTO review_days (day, started) VALUES (?, 0)
           ON CONFLICT (day) DO UPDATE SET started = MAX(0, started - 1)`,
          day,
        )
      })
    },

    retire(id, state, reason, now, alreadyTold) {
      transaction(() => {
        const changed = run(
          `UPDATE jobs SET state = ?, failure = ?, updated_at = ? WHERE id = ? AND state = 'reviewing'`,
          state,
          reason,
          now,
          id,
        )
        if (changed === 0 || state !== 'dropped') return
        if (reason !== 'not_open') forgetKeptOfJob(id)
        const job = get('SELECT repo, number, owner_requested FROM jobs WHERE id = ?', id)
        if (job === undefined || job['owner_requested'] !== 1 || alreadyTold === true) return
        tellDrop(job['repo'] as string, job['number'] as number, reason, now)
      })
    },

    clearAsk(id) {
      // The ask and its re-review mark both moved to the new head's job; neither status row counts this job again.
      run(`UPDATE jobs SET asked = 0, rereview = 0 WHERE id = ?`, id)
    },

    finish(id, state, now, findings, dry, notification, outcome, failure, keepPasses) {
      if (outcome !== undefined) {
        checkOutcome(outcome)
        if (state !== 'done')
          throw new StoreError('an outcome can only be recorded with the done state')
        if (dry === true) throw new StoreError('a dry run cannot record an outcome')
        if (notification?.dry === true) {
          throw new StoreError('a dry notification cannot go with a recorded outcome')
        }
        checkNow(now)
        checkFinishRest(id, findings, dry, notification)
      }
      transaction(() => {
        const changed = run(
          // a review that ended ends the run of interrupted ones
          `UPDATE jobs SET state = ?, findings = ?, dry = ?, gave_back = 0, updated_at = ?,
             failure = COALESCE(?, CASE WHEN failure LIKE '${INTERRUPTED_REASON}:%' THEN NULL ELSE failure END)
           WHERE id = ? AND state = 'reviewing'`,
          state,
          findings ?? null,
          dry === true ? 1 : 0,
          now,
          failure ?? null,
          id,
        )
        // The review is finished, posted or not: a later one of this pull request starts from nothing. One whose
        // commit is no longer the head leaves its passes, for the review of the new one.
        if (changed > 0 && state === 'done' && keepPasses !== true) forgetKeptOfJob(id)
        if (changed > 0 && outcome !== undefined) {
          run(
            // an earlier approval of this job stays over until another approval is the outcome
            `UPDATE jobs SET outcome = ?, review_id = ?, posted_head = ?, repository_id = ?, outcome_at = ?,
               approval_settled_at = CASE WHEN ? = 'approved' THEN NULL ELSE approval_settled_at END WHERE id = ?`,
            outcome.kind,
            outcome.reviewId,
            outcome.postedHead,
            outcome.repositoryId,
            now,
            outcome.kind,
            id,
          )
        }
        const holdKind =
          outcome?.holdsApproval === true
            ? 'held'
            : outcome?.unconfirmedApproval === true
              ? 'unconfirmed'
              : null
        if (changed > 0 && outcome !== undefined && holdKind !== null) {
          run(
            // A job that is reviewed again keeps its one hold row: the new hold reopens it with every column of the new
            // hold, so an old settled hold never stands in for it. The exception is a live unconfirmed hold at the
            // same head: its approval may still be on GitHub, so it stays unconfirmed and keeps its `held_at`, the
            // start of its give-up day, which a repeat must not push back.
            `INSERT INTO approval_holds
               (job_id, kind, repo, number, head_sha, base_ref, repository_id, held_at, next_check_at, unread, minors)
             SELECT id, ?, repo, number, ?, base_ref, ?, ?, ?, ?, ? FROM jobs WHERE id = ?
             ON CONFLICT (job_id) DO UPDATE SET
               kind = CASE WHEN approval_holds.settled_at IS NULL AND approval_holds.kind = 'unconfirmed'
                                AND approval_holds.head_sha = excluded.head_sha
                           THEN 'unconfirmed' ELSE excluded.kind END,
               repo = excluded.repo,
               number = excluded.number,
               head_sha = excluded.head_sha,
               base_ref = excluded.base_ref,
               repository_id = excluded.repository_id,
               held_at = CASE WHEN approval_holds.settled_at IS NULL AND approval_holds.kind = 'unconfirmed'
                                   AND approval_holds.head_sha = excluded.head_sha
                              THEN approval_holds.held_at ELSE excluded.held_at END,
               next_check_at = excluded.next_check_at,
               unread = excluded.unread,
               minors = excluded.minors,
               settled_at = NULL`,
            holdKind,
            outcome.postedHead,
            outcome.repositoryId,
            now,
            now,
            outcome.heldUnread === true ? 1 : 0,
            outcome.heldMinors === undefined ? null : JSON.stringify(outcome.heldMinors),
            id,
          )
        }
        if (changed > 0 && notification !== undefined) insertNotification(notification, null)
      })
    },

    logApproval(repo, number, headSha, now) {
      checkRepo(repo)
      checkNumber(number)
      checkNow(now)
      checkHead(headSha)
      // The row must survive a power loss: under WAL with `synchronous = NORMAL` a committed row can be rolled
      // back, and the restart's search for a lost approval starts from this row. This one commit pays for a full
      // sync (and, on macOS, a full fsync); the setting goes back after it.
      db.exec(
        `PRAGMA synchronous = FULL${process.platform === 'darwin' ? '; PRAGMA fullfsync = ON' : ''}`,
      )
      try {
        const added = run(
          'INSERT OR IGNORE INTO approval_log (repo, number, head_sha, logged_at) VALUES (?, ?, ?, ?)',
          repo,
          number,
          headSha,
          now,
        )
        return added > 0 ? 'logged' : 'already'
      } finally {
        db.exec(
          `PRAGMA synchronous = NORMAL${process.platform === 'darwin' ? '; PRAGMA fullfsync = OFF' : ''}`,
        )
      }
    },

    approvalLogged(repo, number, headSha) {
      checkRepo(repo)
      checkNumber(number)
      checkHead(headSha)
      return (
        get(
          'SELECT 1 AS found FROM approval_log WHERE repo = ? AND number = ? AND head_sha = ?',
          repo,
          number,
          headSha,
        ) !== undefined
      )
    },

    logChangeRequest(input) {
      checkJobId(input.jobId)
      checkRepo(input.repo)
      checkNumber(input.number)
      checkNow(input.now)
      checkHead(input.headSha)
      if (typeof input.repositoryId !== 'string' || !PIN_PATTERN.test(input.repositoryId)) {
        throw new StoreError('a repository id must be 1 to 20 digits')
      }
      const keys = [...new Set(input.findingKeys ?? [])]
      if (
        keys.length > MAX_REQUEST_KEYS ||
        keys.some(
          (key) => typeof key !== 'string' || key === '' || key.length > MAX_REQUEST_KEY_LENGTH,
        )
      ) {
        throw new StoreError('the finding keys of a request must be text, at most 200 of them')
      }
      // The row must survive a power loss, as an approval's record does: the search for a lost request starts from it.
      db.exec(
        `PRAGMA synchronous = FULL${process.platform === 'darwin' ? '; PRAGMA fullfsync = ON' : ''}`,
      )
      try {
        const added = run(
          `INSERT OR IGNORE INTO change_requests
             (job_id, repo, number, head_sha, repository_id, state, logged_at, next_check_at, finding_keys)
           VALUES (?, ?, ?, ?, ?, 'writing', ?, ?, ?)`,
          input.jobId,
          input.repo.toLowerCase(),
          input.number,
          input.headSha,
          input.repositoryId,
          input.now,
          input.now,
          JSON.stringify(keys),
        )
        return added > 0 ? 'logged' : 'already'
      } finally {
        db.exec(
          `PRAGMA synchronous = NORMAL${process.platform === 'darwin' ? '; PRAGMA fullfsync = OFF' : ''}`,
        )
      }
    },

    recordChangeRequest(jobId, reviewId, now) {
      checkJobId(jobId)
      checkNow(now)
      if (!Number.isSafeInteger(reviewId) || reviewId <= 0) {
        throw new StoreError('a request review id must be a positive integer')
      }
      return transaction(() => {
        const stands =
          run(
            `UPDATE change_requests SET state = 'standing', review_id = ?, standing_at = ?, next_check_at = ?
           WHERE job_id = ? AND state = 'writing'`,
            reviewId,
            now,
            now,
            jobId,
          ) > 0
        if (stands) recordRequestSent(jobId, reviewId)
        return stands
      })
    },

    listLostChangeRequests(since, limit) {
      checkNow(since)
      if (!Number.isSafeInteger(limit) || limit <= 0) {
        throw new StoreError('the limit must be a positive integer')
      }
      return all(
        `SELECT ${REQUEST_COLUMNS} FROM change_requests
         WHERE state = 'lost' AND review_id IS NULL AND settled_at >= ? ORDER BY settled_at DESC, job_id DESC LIMIT ?`,
        since,
        limit,
      ).map(requestOf)
    },

    adoptLostChangeRequest(jobId, reviewId, now) {
      checkJobId(jobId)
      checkNow(now)
      if (!Number.isSafeInteger(reviewId) || reviewId <= 0) {
        throw new StoreError('a request review id must be a positive integer')
      }
      return transaction(() => {
        const stands =
          run(
            `UPDATE change_requests SET state = 'standing', review_id = ?, standing_at = ?, next_check_at = ?,
             settled_at = NULL, settled_why = NULL
           WHERE job_id = ? AND state = 'lost' AND review_id IS NULL
             AND NOT EXISTS (
               SELECT 1 FROM change_requests o
               WHERE o.repo = change_requests.repo AND o.number = change_requests.number AND o.state IN ('writing', 'standing'))`,
            reviewId,
            now,
            now,
            jobId,
          ) > 0
        if (stands) recordRequestSent(jobId, reviewId)
        return stands
      })
    },

    liveChangeRequest(repo, number) {
      checkRepo(repo)
      checkNumber(number)
      const row = get(
        `SELECT ${REQUEST_COLUMNS} FROM change_requests WHERE repo = ? AND number = ? AND ${LIVE_REQUEST}`,
        repo.toLowerCase(),
        number,
      )
      return row === undefined ? null : requestOf(row)
    },

    newestChangeRequest(repo, number) {
      checkRepo(repo)
      checkNumber(number)
      const row = get(
        `SELECT ${REQUEST_COLUMNS} FROM change_requests WHERE repo = ? AND number = ?
         ORDER BY logged_at DESC, job_id DESC LIMIT 1`,
        repo.toLowerCase(),
        number,
      )
      return row === undefined ? null : requestOf(row)
    },

    changeRequestIds(repo, number) {
      checkRepo(repo)
      checkNumber(number)
      return all(
        `SELECT review_id FROM change_requests
         WHERE repo = ? AND number = ? AND review_id IS NOT NULL ORDER BY rowid`,
        repo.toLowerCase(),
        number,
      ).map((r) => r['review_id'] as number)
    },

    listLiveChangeRequests(limit, now, leave = []) {
      if (limit !== null && (!Number.isSafeInteger(limit) || limit <= 0)) {
        throw new StoreError('the limit must be a positive integer')
      }
      checkNow(now)
      return all(
        `SELECT ${REQUEST_COLUMNS} FROM change_requests
         WHERE ${LIVE_REQUEST} AND next_check_at <= ? AND ${notLeft('repo', 'number')}
         ORDER BY next_check_at, job_id LIMIT ?`,
        now,
        leftKeys(leave),
        limit ?? -1,
      ).map(requestOf)
    },

    listStandingChangeRequests() {
      return all(
        `SELECT ${REQUEST_COLUMNS} FROM change_requests WHERE ${LIVE_REQUEST} ORDER BY logged_at, job_id`,
      ).map(requestOf)
    },

    settleChangeRequest(jobId, why, now) {
      checkJobId(jobId)
      checkNow(now)
      if (!CHANGE_REQUEST_SETTLED.includes(why)) {
        throw new StoreError('a request is settled for one of the listed reasons')
      }
      return (
        run(
          `UPDATE change_requests SET state = ?, settled_at = ?, settled_why = ?,
             dismissed_by_owner = CASE WHEN ? = 'already_dismissed' AND own_dismissal = 0 THEN 1 ELSE 0 END
           WHERE job_id = ? AND ${LIVE_REQUEST}`,
          why === 'not_found' ? 'lost' : 'cleared',
          now,
          why,
          why,
          jobId,
        ) > 0
      )
    },

    deferChangeRequest(jobId, nextCheckAt) {
      checkJobId(jobId)
      checkNow(nextCheckAt)
      run(
        `UPDATE change_requests SET next_check_at = ? WHERE job_id = ? AND ${LIVE_REQUEST}`,
        nextCheckAt,
        jobId,
      )
    },

    noteFixedRequestKeys(jobId, keys) {
      checkJobId(jobId)
      run(
        `UPDATE change_requests SET fixed_keys = ? WHERE job_id = ? AND ${LIVE_REQUEST}`,
        JSON.stringify([...new Set(keys)].slice(0, MAX_REQUEST_KEYS)),
        jobId,
      )
    },

    refuseChangeRequest(jobId, now) {
      checkJobId(jobId)
      checkNow(now)
      run(
        `UPDATE change_requests SET refused_at = ? WHERE job_id = ? AND ${LIVE_REQUEST} AND refused_at IS NULL`,
        now,
        jobId,
      )
    },

    markOwnDismissal(jobId) {
      checkJobId(jobId)
      run(
        `UPDATE change_requests SET own_dismissal = 1 WHERE job_id = ? AND ${LIVE_REQUEST}`,
        jobId,
      )
    },

    hasOwnerDismissedRequest(repo, number) {
      checkRepo(repo)
      return (
        get(
          `SELECT 1 AS found FROM change_requests WHERE repo = ? AND number = ? AND dismissed_by_owner = 1 LIMIT 1`,
          repo.toLowerCase(),
          number,
        ) !== undefined
      )
    },

    hasStuckChangeRequest(repo) {
      checkRepo(repo)
      return (
        get(
          `SELECT 1 AS found FROM change_requests WHERE repo = ? AND ${LIVE_REQUEST} AND refused_at IS NOT NULL LIMIT 1`,
          repo.toLowerCase(),
        ) !== undefined
      )
    },

    listApprovalHolds(limit, now, leave = []) {
      if (limit !== null && (!Number.isSafeInteger(limit) || limit <= 0)) {
        throw new StoreError('the limit must be a positive integer')
      }
      checkNow(now)
      return all(
        `SELECT h.job_id, h.kind, h.repo, h.number, h.head_sha, h.base_ref, h.repository_id, h.held_at, h.next_check_at, h.unread, h.minors,
                j.review_id AS review_id
         FROM approval_holds h JOIN jobs j ON j.id = h.job_id
         WHERE h.settled_at IS NULL AND h.next_check_at <= ? AND ${notLeft('h.repo', 'h.number')}
         ORDER BY h.next_check_at, h.job_id LIMIT ?`,
        now,
        leftKeys(leave),
        limit ?? -1,
      ).map(holdOf)
    },

    listOpenApprovalHolds(repo, number) {
      checkRepo(repo)
      checkNumber(number)
      return all(
        `SELECT h.job_id, h.kind, h.repo, h.number, h.head_sha, h.base_ref, h.repository_id, h.held_at, h.next_check_at, h.unread, h.minors,
                j.review_id AS review_id
         FROM approval_holds h JOIN jobs j ON j.id = h.job_id
         WHERE h.settled_at IS NULL AND lower(h.repo) = lower(?) AND h.number = ?
         ORDER BY h.job_id`,
        repo,
        number,
      ).map(holdOf)
    },

    hasLiveApprovalHold(repo, number) {
      checkRepo(repo)
      checkNumber(number)
      return (
        get(
          `SELECT 1 AS found FROM approval_holds h
           WHERE h.settled_at IS NULL AND lower(h.repo) = lower(?) AND h.number = ?
             AND (h.kind = 'unconfirmed' OR EXISTS (
               SELECT 1 FROM approval_log l WHERE l.repo = h.repo AND l.number = h.number AND l.head_sha = h.head_sha))
           LIMIT 1`,
          repo,
          number,
        ) !== undefined
      )
    },

    deferApprovalHold(jobId, nextCheckAt) {
      checkNow(nextCheckAt)
      run(
        'UPDATE approval_holds SET next_check_at = ? WHERE job_id = ? AND settled_at IS NULL',
        nextCheckAt,
        jobId,
      )
    },

    leaveApprovalUnconfirmed(jobId, now) {
      checkNow(now)
      run(
        `UPDATE approval_holds SET kind = 'unconfirmed', next_check_at = ? WHERE job_id = ? AND settled_at IS NULL`,
        now,
        jobId,
      )
    },

    settleApprovalHold(jobId, now) {
      checkNow(now)
      run(
        'UPDATE approval_holds SET settled_at = ? WHERE job_id = ? AND settled_at IS NULL',
        now,
        jobId,
      )
    },

    isApprovalSettled(jobId) {
      const row = get('SELECT approval_settled_at AS at FROM jobs WHERE id = ?', jobId)
      return typeof row?.['at'] === 'number'
    },

    endApprovalForBase(jobId) {
      return (
        run(
          `UPDATE jobs SET failure = ? WHERE id = ? AND state = 'done' AND outcome = 'approved' AND failure IS NOT ?`,
          BASE_ENDED,
          jobId,
          BASE_ENDED,
        ) > 0
      )
    },

    markApprovalSettled(jobId, now) {
      checkNow(now)
      run(
        'UPDATE jobs SET approval_settled_at = ? WHERE id = ? AND approval_settled_at IS NULL',
        now,
        jobId,
      )
    },

    recordApproval(jobId, reviewId, now, notification) {
      checkNow(now)
      if (!Number.isSafeInteger(reviewId) || reviewId <= 0) {
        throw new StoreError('an outcome review id must be a positive integer')
      }
      return transaction(() => {
        const changed = run(
          `UPDATE jobs SET outcome = 'approved', review_id = ?, outcome_at = ?, approval_settled_at = NULL
           WHERE id = ? AND outcome IN ('posted', 'needs_you') AND outcome_forgotten_at IS NULL
             AND (review_id IS NULL OR review_id <> ?)`,
          reviewId,
          now,
          jobId,
          reviewId,
        )
        run(
          'UPDATE approval_holds SET settled_at = ? WHERE job_id = ? AND settled_at IS NULL',
          now,
          jobId,
        )
        if (changed > 0 && notification !== undefined) insertNotification(notification, null)
        return changed > 0
      })
    },

    pinRepository(repo, repositoryId, now) {
      checkRepo(repo)
      checkNow(now)
      if (typeof repositoryId !== 'string' || !PIN_PATTERN.test(repositoryId)) {
        throw new StoreError('a repository id must be 1 to 20 digits')
      }
      run(
        'INSERT OR IGNORE INTO repo_pins (repo, repository_id, pinned_at) VALUES (?, ?, ?)',
        repo,
        repositoryId,
        now,
      )
    },

    rerecordUnreadablePin(repo, repositoryId, now) {
      checkRepo(repo)
      checkNow(now)
      if (typeof repositoryId !== 'string' || !PIN_PATTERN.test(repositoryId)) {
        throw new StoreError('a repository id must be 1 to 20 digits')
      }
      return transaction(() => {
        const row = get('SELECT repository_id FROM repo_pins WHERE repo = ?', repo)
        if (row === undefined) return 'absent'
        if (readPinValue(row['repository_id']) !== null) return 'readable'
        run(
          'UPDATE repo_pins SET repository_id = ?, pinned_at = ? WHERE repo = ?',
          repositoryId,
          now,
          repo,
        )
        return 'recorded'
      })
    },

    getPin(repo) {
      checkRepo(repo)
      return readPinValue(
        get('SELECT repository_id FROM repo_pins WHERE repo = ?', repo)?.['repository_id'],
      )
    },

    knowsRepo(repo) {
      checkRepo(repo)
      return (
        get('SELECT 1 AS found FROM jobs WHERE repo = ? LIMIT 1', repo) !== undefined ||
        get('SELECT 1 AS found FROM repo_pins WHERE repo = ?', repo) !== undefined
      )
    },

    listKnownRepos() {
      return all('SELECT repo FROM jobs UNION SELECT repo FROM repo_pins ORDER BY repo').map(
        (row) => String(row['repo']),
      )
    },

    listPins() {
      return all('SELECT repo, repository_id, pinned_at FROM repo_pins ORDER BY repo').map(toPin)
    },

    listRecordedRepositoryIds(repo) {
      checkRepo(repo)
      return recordedIds(all, repo)
    },

    listNoteUse() {
      return all('SELECT note_id, last_used_at, times_shown, times_set_aside FROM memory_use').map(
        toNoteUse,
      )
    },

    // Counts are kept by note id alone: two hand-edited files that reuse one id share a row (the counts are only a
    // convenience for the owner, so that is left as it is).
    markNotesSetAside(ids, now) {
      if (ids.length === 0) return
      const counts = new Map<string, number>()
      for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1)
      transaction(() => {
        for (const [id, count] of counts) {
          run(
            `INSERT INTO memory_use (note_id, last_used_at, times_shown, times_set_aside) VALUES (?, ?, 0, ?)
             ON CONFLICT (note_id) DO UPDATE SET last_used_at = excluded.last_used_at, times_set_aside = times_set_aside + excluded.times_set_aside`,
            id,
            now,
            count,
          )
        }
      })
    },

    markNotesShown(ids, now) {
      if (ids.length === 0) return
      transaction(() => {
        for (const id of new Set(ids)) {
          run(
            `INSERT INTO memory_use (note_id, last_used_at, times_shown) VALUES (?, ?, 1)
             ON CONFLICT (note_id) DO UPDATE SET last_used_at = excluded.last_used_at, times_shown = times_shown + 1`,
            id,
            now,
          )
        }
      })
    },

    listRereviews() {
      return all(
        `SELECT repo, number, COUNT(*) AS n FROM jobs WHERE rereview = 1 AND asked = 0 GROUP BY repo, number ORDER BY repo, number`,
      ).map((r) => ({
        repo: r['repo'] as string,
        number: r['number'] as number,
        count: Number(r['n']),
      }))
    },

    listAskedAgain() {
      return all(
        // A superseded job's ask was carried to the job for the new head, which counts it; counting both would show
        // one ask twice.
        `SELECT repo, number, SUM(asked) AS n FROM jobs WHERE asked > 0 AND state <> 'superseded' GROUP BY repo, number ORDER BY repo, number`,
      ).map((r) => ({
        repo: r['repo'] as string,
        number: r['number'] as number,
        count: Number(r['n']),
      }))
    },

    findKeptPass(repo, number, hash, usedAt) {
      const key = [repo.toLowerCase(), number, hash] as const
      const row = get(
        'SELECT * FROM kept_passes WHERE repo = ? AND number = ? AND hash = ?',
        ...key,
      )
      if (row === undefined) return null
      if (usedAt !== undefined) {
        run(
          'UPDATE kept_passes SET used_at = ? WHERE repo = ? AND number = ? AND hash = ?',
          usedAt,
          ...key,
        )
      }
      return {
        hash,
        pass: row['pass'] as string,
        commit: row['commit_sha'] as string,
        body: row['body'] as string,
        createdAt: row['created_at'] as number,
        usedAt: usedAt ?? (row['used_at'] as number),
      }
    },

    saveKeptPass(repo, number, row) {
      checkRepo(repo)
      checkNumber(number)
      checkNow(row.createdAt)
      checkNow(row.usedAt)
      transaction(() => {
        run(
          `INSERT OR REPLACE INTO kept_passes (repo, number, hash, pass, commit_sha, body, created_at, used_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          repo.toLowerCase(),
          number,
          row.hash,
          row.pass,
          row.commit,
          row.body,
          row.createdAt,
          row.usedAt,
        )
        // plans are kept before passes and then the most recently used: of this pull request, then of all
        const keepFirst = `(pass = 'diagnosis') DESC, used_at DESC, rowid DESC`
        run(
          `DELETE FROM kept_passes WHERE rowid IN (SELECT rowid FROM kept_passes WHERE repo = ? AND number = ?
             ORDER BY ${keepFirst} LIMIT -1 OFFSET ?)`,
          repo.toLowerCase(),
          number,
          KEPT_PASSES_PER_PULL,
        )
        run(
          `DELETE FROM kept_passes WHERE rowid IN (SELECT rowid FROM (SELECT rowid,
             ROW_NUMBER() OVER kept AS place, SUM(length(body)) OVER kept AS chars
             FROM kept_passes WINDOW kept AS (ORDER BY ${keepFirst})) WHERE place > ? OR chars > ?)`,
          KEPT_PASSES_IN_ALL,
          KEPT_CHARS_IN_ALL,
        )
      })
    },

    forgetKeptPasses(repo, number) {
      forgetKept(repo, number)
    },

    clearKeptPasses() {
      run('DELETE FROM kept_passes')
    },

    saveReviewRecord(record) {
      checkReviewRecord(record)
      transaction(() => {
        // A job that runs again keeps one record, the newest review's: one the owner asked for again, and one queued
        // again on the same head (for another base branch, or back from the list). The record kept before a request for
        // changes is sent is replaced by the finished review's. For any other job a second record is refused. A new
        // head is a job of its own.
        const replaces =
          get(
            'SELECT 1 AS found FROM jobs WHERE id = ? AND (asked > 0 OR revived_at IS NOT NULL)',
            record.jobId,
          ) !== undefined ||
          get(
            `SELECT 1 AS found FROM review_records WHERE job_id = ? AND json_extract(coverage, '$.requestIntent') = 1`,
            record.jobId,
          ) !== undefined
        run(
          `INSERT ${replaces ? 'OR REPLACE ' : ''}INTO review_records
             (job_id, repo, number, head_sha, base_sha, gate, reasons, findings_text, findings, draft_text, coverage, lenses,
              posted_kind, review_id, model, cost_usd, cost_partial, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          record.jobId,
          record.repo,
          record.number,
          record.headSha,
          record.baseSha,
          record.gate,
          JSON.stringify(record.reasons),
          record.findingsText,
          JSON.stringify(record.findings),
          record.draftText,
          JSON.stringify(record.coverage),
          JSON.stringify(record.lenses),
          record.postedKind,
          record.reviewId,
          record.model,
          record.costUsd,
          record.costPartial ? 1 : 0,
          record.inputTokens,
          record.outputTokens,
          record.cacheReadTokens,
          record.cacheWriteTokens,
          record.createdAt,
        )
        run(
          'INSERT OR IGNORE INTO pull_retention (repo, number) VALUES (?, ?)',
          record.repo,
          record.number,
        )
      })
    },

    listPullRetention() {
      return all(
        'SELECT repo, number, closed_at, checked_at FROM pull_retention ORDER BY repo, number',
      ).map((row): PullRetention => ({
        repo: row['repo'] as string,
        number: row['number'] as number,
        closedAt: nullable(row['closed_at']),
        checkedAt: nullable(row['checked_at']),
      }))
    },

    enqueueTurn(turn) {
      return insertTurn(turn, null) as number | null
    },

    enqueueTurnWithin(turn, day) {
      if (!Number.isSafeInteger(day.max) || day.max < 1) {
        throw new StoreError('a daily limit must be a positive whole number')
      }
      checkNow(day.since)
      return insertTurn(turn, day)
    },

    claimNextTurn() {
      // The worker asks every two seconds; a plain read takes no write lock, so an idle look never waits on another process.
      if (get("SELECT 1 AS one FROM chat_turns WHERE state = 'asked' LIMIT 1") === undefined)
        return null
      return transaction(() => {
        const next = get("SELECT * FROM chat_turns WHERE state = 'asked' ORDER BY id LIMIT 1")
        if (next === undefined) return null
        run(
          "UPDATE chat_turns SET state = 'running', stage = 'gathering' WHERE id = ? AND state = 'asked'",
          next['id'] as number,
        )
        return toTurn(get('SELECT * FROM chat_turns WHERE id = ?', next['id'] as number) as Row)
      })
    },

    setTurnStage(id, stage) {
      checkTurnId(id)
      if (!TURN_STAGES.includes(stage)) throw new StoreError('a turn stage must be known')
      return (
        run("UPDATE chat_turns SET stage = ? WHERE id = ? AND state = 'running'", stage, id) > 0
      )
    },

    finishTurn(id, outcome, now) {
      checkTurnId(id)
      checkTurnOutcome(outcome)
      checkNow(now)
      // A cancel request always wins: a flagged turn ends `cancelled` whatever the worker brings, keeps no answer, and
      // keeps the cost and token figures so the spend still counts.
      const none = outcome.state === 'cancelled'
      const row = db
        .prepare(
          `UPDATE chat_turns SET
             state = CASE WHEN cancel_requested = 1 THEN 'cancelled' ELSE ? END,
             stage = NULL,
             answer = CASE WHEN cancel_requested = 1 THEN NULL ELSE ? END,
             sources = CASE WHEN cancel_requested = 1 THEN NULL ELSE ? END,
             cannot_tell = CASE WHEN cancel_requested = 1 THEN NULL ELSE ? END,
             failure = CASE WHEN cancel_requested = 1 THEN NULL ELSE ? END,
             notes = CASE WHEN cancel_requested = 1 THEN NULL ELSE ? END,
             model = ?, cost_usd = ?, input_tokens = ?, output_tokens = ?, cache_read_tokens = ?, cache_write_tokens = ?,
             duration_ms = ?, redactions = ?, answered_at = ?
           WHERE id = ? AND state = 'running' RETURNING state`,
        )
        .get(
          outcome.state,
          none ? null : outcome.answer,
          none ? null : outcome.sources,
          none || outcome.cannotTell === null ? null : outcome.cannotTell ? 1 : 0,
          none ? null : outcome.failure,
          none ? null : (outcome.notes ?? null),
          outcome.model,
          outcome.costUsd,
          outcome.inputTokens,
          outcome.outputTokens,
          outcome.cacheReadTokens,
          outcome.cacheWriteTokens,
          outcome.durationMs,
          outcome.redactions,
          now,
          id,
        ) as Row | undefined
      return row === undefined ? null : (row['state'] as TurnOutcome['state'])
    },

    requestTurnCancel(repo, number, now, id) {
      checkRepo(repo)
      checkNumber(number)
      checkNow(now)
      if (id !== undefined) checkTurnId(id)
      // `id`, when given, narrows both updates to that one turn.
      const only = id === undefined ? '' : ' AND id = ?'
      const extra = id === undefined ? [] : [id]
      return transaction(() => {
        const asked = run(
          `UPDATE chat_turns SET state = 'cancelled', answered_at = ? WHERE repo = ? AND number = ? AND state = 'asked'${only}`,
          now,
          repo,
          number,
          ...extra,
        )
        if (asked > 0) return 'cancelled'
        const running = run(
          `UPDATE chat_turns SET cancel_requested = 1 WHERE repo = ? AND number = ? AND state = 'running'${only}`,
          repo,
          number,
          ...extra,
        )
        return running > 0 ? 'flagged' : 'nothing_pending'
      })
    },

    turnCancelRequested(id) {
      checkTurnId(id)
      const row = get('SELECT state, cancel_requested FROM chat_turns WHERE id = ?', id)
      return row !== undefined && (row['cancel_requested'] === 1 || row['state'] === 'cancelled')
    },

    listTurns(repo, number, before, limit) {
      checkRepo(repo)
      checkNumber(number)
      if (before !== null) checkTurnId(before)
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > ASK_TURNS_SHOWN) {
        throw new StoreError(`the page size must be a whole number from 1 to ${ASK_TURNS_SHOWN}`)
      }
      // One more than the page, to know whether older turns remain.
      const rows = all(
        `SELECT * FROM chat_turns WHERE repo = ? AND number = ? AND id < ? ORDER BY id DESC LIMIT ?`,
        repo,
        number,
        before ?? Number.MAX_SAFE_INTEGER,
        limit + 1,
      )
      const turns: ChatTurn[] = []
      // the page's JSON: two brackets, each turn, and a comma between turns
      let chars = 2
      let truncated = rows.length > limit
      for (const row of rows.slice(0, limit)) {
        const turn = toTurn(row)
        chars += JSON.stringify(turn).length + (turns.length > 0 ? 1 : 0)
        if (turns.length > 0 && chars > MAX_TURNS_JSON_CHARS) {
          truncated = true
          break
        }
        turns.push(turn)
      }
      return { turns, truncated, before: turns.length === 0 ? null : (turns.at(-1) as ChatTurn).id }
    },

    failStaleTurns(now, askTimeoutMs) {
      checkNow(now)
      if (!Number.isSafeInteger(askTimeoutMs) || askTimeoutMs <= 0) {
        throw new StoreError('the ask timeout must be a positive whole number of milliseconds')
      }
      return transaction(() => {
        // a running turn the owner cancelled ends cancelled, not failed
        run(
          "UPDATE chat_turns SET state = 'cancelled', stage = NULL, answered_at = ? WHERE state = 'running' AND cancel_requested = 1",
          now,
        )
        return {
          restarted: run(
            "UPDATE chat_turns SET state = 'failed', stage = NULL, failure = ?, answered_at = ? WHERE state = 'running'",
            FAILURE_RESTART,
            now,
          ),
          expired: run(
            "UPDATE chat_turns SET state = 'failed', failure = ?, answered_at = ? WHERE state = 'asked' AND asked_at < ?",
            FAILURE_EXPIRED,
            now,
            now - askTimeoutMs,
          ),
        }
      })
    },

    listPendingTurns() {
      return all("SELECT * FROM chat_turns WHERE state IN ('asked', 'running') ORDER BY id").map(
        toTurn,
      )
    },

    listAskUsage() {
      return all(
        `SELECT answered_at, cost_usd FROM chat_turns
         WHERE state IN ('answered', 'failed', 'cancelled') AND duration_ms IS NOT NULL AND answered_at IS NOT NULL
         ORDER BY answered_at DESC, id DESC`,
      ).map((row) => ({
        endedAt: row['answered_at'] as number,
        costUsd: row['cost_usd'] === null ? null : (row['cost_usd'] as number),
      }))
    },

    getLatestReviewRecord(repo, number) {
      checkRepo(repo)
      checkNumber(number)
      const row = get(
        'SELECT * FROM review_records WHERE repo = ? AND number = ? ORDER BY created_at DESC, job_id DESC LIMIT 1',
        repo,
        number,
      )
      return row === undefined ? null : toReviewRecord(row)
    },

    getLatestRepoMemory(repo) {
      checkRepo(repo)
      const row = get(LATEST_REPO_MEMORY_SQL, repo)
      if (row === undefined) return null
      const coverage = readJson<KeptCoverage | null>(row['coverage'], null, isObject)
      return {
        number: row['number'] as number,
        createdAt: row['created_at'] as number,
        repoMemory: coverage?.repoMemory,
      }
    },

    getLatestRecordFindings(repo, number) {
      checkRepo(repo)
      checkNumber(number)
      const row = get(LATEST_RECORD_FINDINGS_SQL, repo, number)
      return row === undefined
        ? null
        : {
            jobId: row['job_id'] as number,
            findings: readJson<KeptFinding[]>(row['findings'], [], isArray),
          }
    },

    listReviewRecords(repo, number) {
      checkRepo(repo)
      checkNumber(number)
      return all(
        'SELECT * FROM review_records WHERE repo = ? AND number = ? ORDER BY created_at DESC, job_id DESC',
        repo,
        number,
      ).map(toReviewRecord)
    },

    listOwnReviews(login, limit) {
      return all(LIST_OWN_REVIEWS_SQL, login, Math.max(0, Math.floor(limit))).map((row) => ({
        jobId: row['id'] as number,
        repo: row['repo'] as string,
        number: row['number'] as number,
        title: row['title'] as string,
        findings: typeof row['findings'] === 'number' ? row['findings'] : null,
        at: row['outcome_at'] as number,
      }))
    },

    listOutcomes(repo, number) {
      checkRepo(repo)
      checkNumber(number)
      return all(LIST_OUTCOMES_SQL, repo, number).map(toOutcome)
    },

    listOutcomePulls(limit, reserve = 0, withFollowUps = false, leave = []) {
      if (limit !== null && (!Number.isSafeInteger(limit) || limit <= 0)) {
        throw new StoreError('the limit must be a positive integer')
      }
      if (limit === null) reserve = 0 // a reserve only matters when places are short
      if (limit !== null && (!Number.isSafeInteger(reserve) || reserve < 0 || reserve > limit)) {
        throw new StoreError('the reserve must be an integer from 0 to the limit')
      }
      const rows = (having: string, max: number): { repo: string; number: number }[] =>
        all(
          `SELECT repo, number FROM jobs
           WHERE outcome IN (${withFollowUps ? FOLLOW_UP_OUTCOMES : DECIDING_OUTCOMES}) AND outcome_forgotten_at IS NULL
             AND ${notLeft('repo', 'number')}
           GROUP BY repo, number
           ${having}
           ORDER BY MAX(outcome = 'approved' AND approval_settled_at IS NULL) DESC,
             COALESCE((SELECT last_read_at FROM head_seen WHERE head_seen.repo = lower(jobs.repo) AND head_seen.number = jobs.number), 0),
             MAX(outcome_at) DESC, repo, number
           LIMIT ?`,
          leftKeys(leave),
          max,
        ).map((r) => ({ repo: r['repo'] as string, number: r['number'] as number }))
      const ordered = rows('', limit ?? -1)
      if (limit === null || reserve === 0) return ordered
      // pulls with an unsettled approval come first, but `reserve` places go to the others, so they are never starved
      const result = ordered.slice(0, limit - reserve)
      const key = (p: { repo: string; number: number }): string => `${p.repo}#${p.number}`
      const seen = new Set(result.map(key))
      let added = 0
      for (const p of rows(
        `HAVING MAX(outcome = 'approved' AND approval_settled_at IS NULL) = 0`,
        reserve,
      )) {
        if (added < reserve && !seen.has(key(p))) {
          seen.add(key(p))
          result.push(p)
          added++
        }
      }
      for (const p of ordered.slice(limit - reserve)) {
        if (result.length < limit && !seen.has(key(p))) {
          seen.add(key(p))
          result.push(p)
        }
      }
      return result
    },

    noteRead(repo, number, now) {
      checkRepo(repo)
      checkNumber(number)
      checkNow(now)
      // a pull request never read has no head yet: the empty head matches no commit and the first read replaces it
      run(
        `INSERT INTO head_seen (repo, number, head_sha, first_seen_at, last_read_at) VALUES (?, ?, '', ?, ?)
         ON CONFLICT (repo, number) DO UPDATE SET last_read_at = excluded.last_read_at`,
        repo.toLowerCase(),
        number,
        now,
        now,
      )
    },

    noteHeadSeen(repo, number, head, now, state) {
      checkRepo(repo)
      checkNumber(number)
      checkNow(now)
      if (state !== undefined && !PULL_STATES.includes(state)) {
        throw new StoreError('the pull request state must be open, closed or merged')
      }
      repo = repo.toLowerCase()
      return transaction(() => {
        if (state === 'closed') forgetKept(repo, number)
        const row = get(
          'SELECT head_sha, first_seen_at FROM head_seen WHERE repo = ? AND number = ?',
          repo,
          number,
        )
        if (row !== undefined && row['head_sha'] === head) {
          run(
            `UPDATE head_seen SET last_read_at = ?, pull_state = COALESCE(?, pull_state),
               state_at = CASE WHEN ? IS NULL THEN state_at ELSE ? END WHERE repo = ? AND number = ?`,
            now,
            state ?? null,
            state ?? null,
            now,
            repo,
            number,
          )
          return row['first_seen_at'] as number
        }
        run(
          `INSERT INTO head_seen (repo, number, head_sha, first_seen_at, last_read_at, pull_state, state_at) VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (repo, number) DO UPDATE SET head_sha = excluded.head_sha, first_seen_at = excluded.first_seen_at, last_read_at = excluded.last_read_at,
             pull_state = COALESCE(excluded.pull_state, pull_state), state_at = CASE WHEN excluded.pull_state IS NULL THEN state_at ELSE excluded.state_at END`,
          repo,
          number,
          head,
          now,
          now,
          state ?? null,
          state === undefined ? null : now,
        )
        return now
      })
    },

    pullSince(repo, number, jobId = null) {
      checkRepo(repo)
      checkNumber(number)
      const seen = get(
        'SELECT head_sha, last_read_at, pull_state, state_at FROM head_seen WHERE repo = ? AND number = ?',
        repo.toLowerCase(),
        number,
      )
      const rows = all(PULL_SINCE_JOBS_SQL, repo, number, PULL_SINCE_JOBS)
      // the row's own job is always there, however many jobs came after it
      if (jobId !== null && !rows.some((r) => r['id'] === jobId)) {
        const own = get(
          `SELECT id, head_sha, rereview, dry, state, outcome, approval_settled_at FROM jobs WHERE id = ? AND repo = ? AND number = ?`,
          jobId,
          repo,
          number,
        )
        if (own !== undefined) rows.push(own)
      }
      return {
        seen:
          seen === undefined
            ? null
            : {
                head: seen['head_sha'] as string,
                lastReadAt: seen['last_read_at'] as number,
                state: (seen['pull_state'] as PullState | null) ?? null,
                stateAt: nullable(seen['state_at']),
              },
        jobs: rows.map((r) => ({
          id: r['id'] as number,
          headSha: r['head_sha'] as string,
          rereview: r['rereview'] === 1,
          dry: r['dry'] === 1,
          state: r['state'] as QueueState,
          outcome: (r['outcome'] as OutcomeKind | null) ?? null,
          approvalSettled:
            r['approval_settled_at'] !== null && r['approval_settled_at'] !== undefined,
        })),
      }
    },

    headSeenAt(repo, number, head) {
      checkRepo(repo)
      checkNumber(number)
      const row = get(
        'SELECT head_sha, first_seen_at FROM head_seen WHERE repo = ? AND number = ?',
        repo.toLowerCase(),
        number,
      )
      return row !== undefined && row['head_sha'] === head ? (row['first_seen_at'] as number) : null
    },

    dismissFinding(input) {
      checkRepo(input.repo)
      checkNumber(input.number)
      checkNow(input.now)
      if (typeof input.fingerprint !== 'string' || input.fingerprint === '') {
        throw new StoreError('the fingerprint must be a non-empty string')
      }
      if (
        typeof input.title !== 'string' ||
        typeof input.reason !== 'string' ||
        input.reason === ''
      ) {
        throw new StoreError('a dismissal needs a title and a reason')
      }
      if (!SEVERITIES.includes(input.severity) || typeof input.security !== 'boolean') {
        throw new StoreError('a dismissal needs the severity and the security flag of the finding')
      }
      if (typeof input.headSha !== 'string' || input.headSha === '') {
        throw new StoreError('a dismissal needs the head it was made at')
      }
      return transaction(() => {
        const live = get(
          'SELECT id FROM dismissed_findings WHERE repo = ? AND number = ? AND fingerprint = ? AND revoked_at IS NULL',
          input.repo,
          input.number,
          input.fingerprint,
        )
        if (live !== undefined) return 'already'
        run(
          `INSERT INTO dismissed_findings
             (repo, number, fingerprint, title, reason, severity, security, head_sha, dismissed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          input.repo,
          input.number,
          input.fingerprint,
          input.title,
          input.reason,
          input.severity,
          input.security ? 1 : 0,
          input.headSha,
          input.now,
        )
        return 'dismissed'
      })
    },

    revokeDismissal(repo, number, fingerprint, now) {
      checkRepo(repo)
      checkNumber(number)
      checkNow(now)
      return (
        run(
          `UPDATE dismissed_findings SET revoked_at = ?
           WHERE repo = ? AND number = ? AND fingerprint = ? AND revoked_at IS NULL`,
          now,
          repo,
          number,
          fingerprint,
        ) > 0
      )
    },

    listDismissals(repo, number) {
      checkRepo(repo)
      checkNumber(number)
      return all(
        'SELECT * FROM dismissed_findings WHERE repo = ? AND number = ? ORDER BY id DESC',
        repo,
        number,
      ).map((row): StoredDismissal => ({
        fingerprint: row['fingerprint'] as string,
        title: row['title'] as string,
        reason: row['reason'] as string,
        // A severity this version does not know reads as the narrowest reach, so the dismissal fails closed.
        severity: SEVERITIES.find((one) => one === row['severity']) ?? 'nit',
        security: row['security'] === 1,
        headSha: row['head_sha'] as string,
        dismissedAt: row['dismissed_at'] as number,
        revokedAt: nullable(row['revoked_at']),
      }))
    },

    markDraftPosted(jobId, now) {
      checkNow(now)
      return transaction(() => {
        const changed = run(
          `UPDATE jobs SET outcome = 'posted', outcome_at = ?
           WHERE id = ? AND outcome IN ('draft', 'needs_you') AND review_id IS NOT NULL
             AND outcome_forgotten_at IS NULL`,
          now,
          jobId,
        )
        if (changed === 0) return false
        // a notice not sent yet must not go out after the post made the draft look waiting again
        run(
          `UPDATE notifications SET notified_at = ?, reminded = 1
           WHERE job_id = ? AND kind IN ('draft_ready', 'needs_you') AND dry = 0 AND notified_at IS NULL`,
          now,
          jobId,
        )
        run(
          `UPDATE notifications SET last_touched_at = ?
           WHERE job_id = ? AND kind IN ('draft_ready', 'needs_you') AND dry = 0
             AND (last_touched_at IS NULL OR last_touched_at < COALESCE(notified_at, created_at))`,
          now,
          jobId,
        )
        return true
      })
    },

    forgetOutcomes(repo, number, now) {
      checkRepo(repo)
      checkNumber(number)
      checkNow(now)
      return run(FORGET_OUTCOMES_SQL, now, repo, number)
    },

    abandonClaim(id, now, day, rotate, limit) {
      return transaction(() => {
        const give = rotate === true ? 1 : 0
        run(
          `UPDATE jobs SET state = 'queued',
             last_failed_at = CASE WHEN ? = 1 THEN ? ELSE last_failed_at END,
             attempts = attempts + CASE WHEN ? = 1 AND ((? = 1 AND gave_back >= 2) OR (gave_back >= 1
               AND COALESCE((SELECT json_extract(value, '$.at') FROM kv WHERE key = 'lastReview' AND json_valid(value)), -1)
                   > COALESCE(last_failed_at, 0))) THEN 1 ELSE 0 END,
             gave_back = gave_back + ?,
             failure = CASE WHEN ? = 1 AND failure LIKE '${INTERRUPTED_REASON}:%' THEN NULL ELSE failure END,
             updated_at = ?
           WHERE id = ? AND state = 'reviewing'`,
          give,
          now,
          give,
          limit?.seatSpent === true ? 1 : 0,
          give,
          give,
          now,
          id,
        )
        // a review the breaker gives back that used the seat stays on the day's count
        if (give === 0 || limit?.seatSpent !== true) {
          run(
            `INSERT INTO review_days (day, started) VALUES (?, 0)
             ON CONFLICT (day) DO UPDATE SET started = MAX(0, started - 1)`,
            day,
          )
        }
        if (give === 0 || limit === undefined) return 'requeued'
        const row = get('SELECT attempts FROM jobs WHERE id = ?', id)
        if (row === undefined || (row['attempts'] as number) < limit.maxAttempts) return 'requeued'
        run(
          `UPDATE jobs SET state = 'failed', failure = ?, updated_at = ? WHERE id = ? AND state = 'queued'`,
          limit.reason,
          now,
          id,
        )
        if (limit.notification !== undefined) insertNotification(limit.notification, null)
        return 'failed'
      })
    },

    promoteBacklog(repo, number, now) {
      const row = get(
        `UPDATE jobs SET state = 'queued', promoted = 1, updated_at = ?
         WHERE id = (SELECT id FROM jobs WHERE repo = ? AND number = ? AND state = 'backlog' ORDER BY id DESC LIMIT 1)
         RETURNING id`,
        now,
        repo,
        number,
      )
      return row !== undefined
    },

    doneHeadToCheck(repo, number) {
      const row = get(
        `SELECT state, dry, outcome, head_sha FROM jobs WHERE repo = ? AND number = ? AND state <> 'superseded'
         ORDER BY updated_at DESC, id DESC LIMIT 1`,
        repo,
        number,
      )
      if (row === undefined || row['state'] !== 'done' || row['dry'] === 1) return null
      return row['outcome'] === 'approved' ? null : (row['head_sha'] as string)
    },

    setJobBase(id, baseRef, baseSha) {
      run('UPDATE jobs SET base_ref = ?, base_sha = ? WHERE id = ?', baseRef, baseSha, id)
    },

    requeueForNewBase({ id, baseRef, baseSha, now }) {
      checkNow(now)
      return transaction(() => {
        const changed = run(
          `UPDATE jobs SET state = 'queued', attempts = 0, failure = NULL, rereview = 1, base_ref = ?, base_sha = ?,
             last_failed_at = NULL, gave_back = 0, updated_at = ?, revived_at = ?
           WHERE id = ? AND state = 'done' AND dry = 0 AND (outcome = 'approved' AND approval_settled_at IS NOT NULL
             OR EXISTS (SELECT 1 FROM change_requests c WHERE c.repo = lower(jobs.repo) AND c.number = jobs.number AND c.state = 'standing'))`,
          baseRef,
          baseSha,
          now,
          now,
          id,
        )
        if (changed === 0) return false
        endEarlierApproval(id, now)
        noteOwnAsk(id, null)
        return true
      })
    },

    restartQuiet(repo, number, head, now) {
      checkRepo(repo)
      checkNumber(number)
      checkNow(now)
      run(
        'UPDATE head_seen SET first_seen_at = ? WHERE repo = ? AND number = ? AND head_sha = ?',
        now,
        repo.toLowerCase(),
        number,
        head,
      )
    },

    approvalToCheck(repo, number) {
      const row = get(
        `SELECT id, state, dry, outcome, review_id, failure, approval_settled_at FROM jobs
         WHERE repo = ? AND number = ? AND state <> 'superseded' ORDER BY updated_at DESC, id DESC LIMIT 1`,
        repo,
        number,
      )
      if (row === undefined || row['state'] !== 'done' || row['dry'] === 1) return null
      if (row['outcome'] !== 'approved' || typeof row['review_id'] !== 'number') return null
      // over for the base branch: the ask lets it through by itself
      if (row['failure'] === BASE_ENDED && row['approval_settled_at'] !== null) return null
      return { jobId: row['id'] as number, reviewId: row['review_id'] }
    },

    requestReview(repo, number, now, draft, ownAsk = false, approval = undefined) {
      return transaction(() => {
        // The owner asking for a review lets PRowlet request changes again after they dismissed its request, whatever
        // state the head is in (the ask looks at the live row first, so a dismissal made before it is already marked).
        // A request that stands at the ask is not marked: a dismissal of it after the ask is still the owner's, and the
        // next review PRowlet makes by itself is a Comment.
        const owner = {
          asked: (): void => {
            run(
              `UPDATE change_requests SET dismissed_by_owner = 0 WHERE repo = ? AND number = ? AND dismissed_by_owner = 1`,
              repo.toLowerCase(),
              number,
            )
          },
        }
        const row = get(
          `SELECT id, state, dry, head_sha FROM jobs WHERE repo = ? AND number = ? AND state <> 'superseded'
           ORDER BY updated_at DESC, id DESC LIMIT 1`,
          repo,
          number,
        )
        if (row === undefined) return 'none'
        const state = row['state'] as QueueState
        if (state === 'queued') {
          // The owner asking for a head still waiting to be reviewed is their own request for it, so a follow-up that
          // waits in the queue counts as requested and as standing in for the list.
          run(
            `UPDATE jobs SET promoted = 1, owner_requested = 1, request_spent = 1, last_failed_at = NULL, gave_back = 0, updated_at = ? WHERE id = ?`,
            now,
            row['id'] as number,
          )
          owner.asked()
          if (ownAsk) noteOwnAsk(row['id'] as number, now)
          return 'moved-up'
        }
        if (state === 'reviewing') {
          owner.asked()
          return 'reviewing'
        }
        if (state === 'done' && row['dry'] !== 1) {
          const id = row['id'] as number
          // An approval stays the last word on its head: never queue another review over it. A Comment whose approval
          // was only held back by the pull request's state (nothing approved) does not count; an approval that was
          // written, or whose write was not confirmed, may be live.
          // One that ended because the base branch moved, and is dismissed, is over: the head can be asked for again.
          const approved = get(
            `SELECT failure, approval_settled_at AS settled, review_id FROM jobs WHERE id = ? AND outcome = 'approved'`,
            id,
          )
          if (approved !== undefined) {
            if (approved['failure'] !== BASE_ENDED || approved['settled'] === null) {
              // one that was dismissed is over too, when GitHub says so about this very review
              if (approval?.jobId !== id || approval.reviewId !== approved['review_id']) {
                return 'done'
              }
              if (approval.answer !== 'dismissed') {
                return approval.answer === 'unknown' ? 'approval-unknown' : 'done'
              }
              run(
                'UPDATE jobs SET approval_settled_at = COALESCE(approval_settled_at, ?) WHERE id = ?',
                now,
                id,
              )
            }
            endEarlierApproval(id, now)
          }
          const mayBeLive = get(
            `SELECT 1 AS found FROM jobs j
             WHERE j.id = ? AND (
               EXISTS (SELECT 1 FROM approval_log a WHERE a.repo = j.repo AND a.number = j.number AND a.head_sha = j.head_sha)
               OR EXISTS (SELECT 1 FROM approval_holds h WHERE h.job_id = j.id AND h.kind = 'unconfirmed' AND h.settled_at IS NULL))`,
            id,
          )
          if (mayBeLive !== undefined) return 'approval-may-be-live'
          // A pending PRowlet review on GitHub (a draft, or a review kept private because the Comment could not be
          // posted, at this head or an earlier one) would only be found again and recorded again by a new review, so
          // the owner submits or deletes it first. The caller has asked GitHub about the head it read: its answer
          // decides, and a head that moved since it read makes the answer unusable. A caller that asked nothing
          // leaves it to the job's own outcome.
          if (draft !== undefined) {
            if (draft.head !== (row['head_sha'] as string)) return 'draft-unknown'
            if (draft.answer === 'unknown') return 'draft-unknown'
            if (draft.answer === 'pending') return 'draft-pending'
          } else {
            const waiting = get(
              `SELECT 1 AS found FROM jobs WHERE id = ? AND (outcome = 'draft' OR (outcome = 'needs_you' AND review_id IS NOT NULL))`,
              id,
            )
            if (waiting !== undefined) return 'draft-pending'
          }
          // The new review decides afresh: a hold left by the earlier review must not approve the head on the old
          // review's word while the new one is still running or has found blockers.
          run(
            `UPDATE approval_holds SET settled_at = ? WHERE job_id = ? AND settled_at IS NULL`,
            now,
            id,
          )
          // GitHub has dropped the owner from the requested reviewers by now, so the job passes the gate like a
          // head-move re-review, and its Comment is its own (the count goes in the marker).
          run(
            `UPDATE jobs SET state = 'queued', attempts = 0, failure = NULL, promoted = 1, rereview = 1, owner_requested = 1, asked = asked + 1, last_failed_at = NULL, gave_back = 0, updated_at = ? WHERE id = ?`,
            now,
            id,
          )
          owner.asked()
          noteOwnAsk(id, ownAsk ? now : null)
          return 'again'
        }
        // The owner asking for this head is their own request for it, so it counts as requested and as standing in for the list.
        run(
          `UPDATE jobs SET state = 'queued', attempts = 0, failure = NULL, promoted = 1, owner_requested = 1, request_spent = 1, last_failed_at = NULL, gave_back = 0, updated_at = ? WHERE id = ?`,
          now,
          row['id'] as number,
        )
        owner.asked()
        noteOwnAsk(row['id'] as number, ownAsk ? now : null)
        return 'queued'
      })
    },

    raiseNotification(notification) {
      return transaction(() => insertNotification(notification, null))
    },

    raiseUntoldApprovalNotice(jobId, notification) {
      return transaction(() => {
        const changed = run(
          `UPDATE jobs SET failure = 'approval:unrecorded' WHERE id = ? AND state = 'failed' AND failure = 'approval:unrecorded-untold'`,
          jobId,
        )
        if (changed === 0) return false
        insertNotification(notification, null)
        return true
      })
    },

    listUnsent(now, limit) {
      return all(
        `SELECT * FROM notifications WHERE notified_at IS NULL AND dry = 0 AND (retry_at IS NULL OR retry_at <= ?)
         ORDER BY id LIMIT ?`,
        now,
        limit,
      ).map(toNotification)
    },

    listRecent(limit) {
      return all('SELECT * FROM notifications ORDER BY id DESC LIMIT ?', limit)
        .map(toNotification)
        .reverse()
    },

    listPullNotifications(repo, number, limit) {
      return all(LIST_PULL_NOTIFICATIONS_SQL, repo, number, Math.max(0, Math.floor(limit)))
        .map(toNotification)
        .reverse()
    },

    listInboxCandidates(limit) {
      // Rows can wait a long time (the service marks one touched only once a check sees it handled, and never
      // while it is not running), so the table can hold more than any screen could show; the newest `limit`
      // are kept and the oldest, longest-ignored rows fall off.
      return all(
        `SELECT * FROM notifications
         WHERE kind IN ('draft_ready', 'needs_you') AND dry = 0
           AND (last_touched_at IS NULL OR last_touched_at < COALESCE(notified_at, created_at))
         ORDER BY id DESC LIMIT ?`,
        limit,
      ).map(toNotification)
    },

    listSupersedingNotifications(candidates) {
      // No index on repo and number: this scans the notifications table, which keeps every row unless
      // `notifications_kept` is set. SQLite builds a temporary index per batch; measured at about 1-2 ms for
      // 50 candidate pull requests over 50,000 rows, and about half a second for 1000 over 100,000.
      const oldest = new Map<string, { repo: string; number: number; id: number }>()
      for (const c of candidates) {
        if (c.repo === null || c.number === null) continue
        const key = `${c.repo}#${c.number}`
        const seen = oldest.get(key)
        if (seen === undefined || c.id < seen.id) {
          oldest.set(key, { repo: c.repo, number: c.number, id: c.id })
        }
      }
      const pulls = [...oldest.values()]
      const found: StoredNotification[] = []
      // 300 pull requests a query keeps the bound variables (3 each) far under SQLite's limit.
      for (let i = 0; i < pulls.length; i += 300) {
        const chunk = pulls.slice(i, i + 300)
        const rows = all(
          `WITH pulls(repo, number, min_id) AS (VALUES ${chunk.map(() => '(?, ?, ?)').join(', ')})
           SELECT n.* FROM notifications n
           JOIN pulls p ON n.repo = p.repo AND n.number = p.number
           WHERE n.id > p.min_id AND n.dry = 0 AND n.kind <> 'reminder'`,
          ...chunk.flatMap((p) => [p.repo, p.number, p.id]),
        )
        found.push(...rows.map(toNotification))
      }
      return found
    },

    countUnsent() {
      const row = get(
        'SELECT COUNT(*) AS n FROM notifications WHERE notified_at IS NULL AND dry = 0',
      )
      return (row?.['n'] as number | undefined) ?? 0
    },

    countGivenUp(maxAttempts) {
      const row = get(
        'SELECT COUNT(*) AS n FROM notifications WHERE notified_at IS NOT NULL AND dry = 0 AND attempts >= ?',
        maxAttempts,
      )
      return (row?.['n'] as number | undefined) ?? 0
    },

    markSent(id, now) {
      run('UPDATE notifications SET notified_at = ? WHERE id = ? AND notified_at IS NULL', now, id)
    },

    markHandled(id, now) {
      run(
        'UPDATE notifications SET notified_at = ?, reminded = 1 WHERE id = ? AND notified_at IS NULL',
        now,
        id,
      )
    },

    markSendFailed(id, now, retryAt, maxAttempts) {
      return transaction(() => {
        run(
          'UPDATE notifications SET attempts = attempts + 1, retry_at = ? WHERE id = ? AND notified_at IS NULL',
          retryAt,
          id,
        )
        const row = get('SELECT attempts FROM notifications WHERE id = ?', id)
        if (row === undefined || (row['attempts'] as number) < maxAttempts) return 'retry'
        run(
          'UPDATE notifications SET notified_at = ?, retry_at = NULL, reminded = 1 WHERE id = ?',
          now,
          id,
        )
        return 'gave_up'
      })
    },

    listWaiting(now) {
      return all(
        `SELECT * FROM notifications
         WHERE kind IN ('draft_ready', 'needs_you') AND notified_at IS NOT NULL AND dry = 0 AND reminded = 0
           AND (last_touched_at IS NULL OR last_touched_at < notified_at)
           AND (touch_retry_at IS NULL OR touch_retry_at <= ?)
           AND (episode IS NULL OR episode NOT LIKE ?) AND ${NOT_IDLE_OWN_SQL}
         ORDER BY notified_at, id LIMIT 200`,
        now,
        `${REQUEST_ADOPTED_EPISODE}%`,
      ).map((row) => toNotification(row) as WaitingNotification)
    },

    listTouchSweep(now, limit, firstLookAfterMs) {
      return all(
        `SELECT * FROM notifications
         WHERE kind IN ('draft_ready', 'needs_you') AND notified_at IS NOT NULL AND dry = 0 AND reminded = 1
           AND condition IS NULL AND repo IS NOT NULL AND number IS NOT NULL
           AND (last_touched_at IS NULL OR last_touched_at < notified_at)
           AND (touch_retry_at <= ? OR (touch_retry_at IS NULL AND notified_at <= ?))
         ORDER BY COALESCE(touch_retry_at, 0), id LIMIT ?`,
        now,
        now - firstLookAfterMs,
        limit,
      ).map((row) => toNotification(row) as WaitingNotification)
    },

    markTouched(id, now) {
      run('UPDATE notifications SET last_touched_at = ? WHERE id = ?', now, id)
    },

    rewordNotification(id, summary) {
      run(`UPDATE notifications SET summary = ? WHERE id = ?`, summary, id)
    },

    touchJobNotifications(jobId, now) {
      run(
        `UPDATE notifications SET last_touched_at = ?
         WHERE job_id = ? AND kind = 'needs_you' AND dry = 0
           AND (last_touched_at IS NULL OR last_touched_at < COALESCE(notified_at, created_at))`,
        now,
        jobId,
      )
    },

    raiseReminder(id, reminder) {
      return transaction(() => {
        // An item touched since it was sent (handled, or dismissed while its touched check was reading) gets none.
        const marked = run(
          `UPDATE notifications SET reminded = 1
           WHERE id = ? AND reminded = 0
             AND (last_touched_at IS NULL OR last_touched_at < COALESCE(notified_at, created_at))`,
          id,
        )
        if (marked === 0) {
          return false
        }
        insertNotification(reminder, id)
        return true
      })
    },

    deferTouchCheck(id, at) {
      run('UPDATE notifications SET touch_retry_at = ? WHERE id = ?', at, id)
    },

    addEvent(event: HistoryEvent, now: number) {
      transaction(() => insertEvent(event, now))
    },

    recordUsage(attempt, passes, now) {
      if (passes.length === 0) return 0
      checkJobId(attempt.jobId)
      checkNow(now)
      return transaction(() => {
        const last = get('SELECT MAX(attempt) AS n FROM pass_usage WHERE job_id = ?', attempt.jobId)
        const next = Number(last?.['n'] ?? 0) + 1
        for (const { pass, usage } of byPassName(passes)) {
          run(
            `INSERT INTO pass_usage (job_id, attempt, pass, at, outcome, repo, number, input_tokens, output_tokens,
               cache_read_tokens, cache_write_tokens, cost_usd, turns, duration_ms, api_duration_ms, models)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            attempt.jobId,
            next,
            pass,
            now,
            attempt.outcome,
            attempt.repo,
            attempt.number,
            usage.inputTokens,
            usage.outputTokens,
            usage.cacheReadTokens,
            usage.cacheWriteTokens,
            usage.costUsd,
            usage.turns,
            usage.durationMs,
            usage.apiDurationMs,
            JSON.stringify(usage.models),
          )
        }
        return next
      })
    },

    listUsage(since: number | null): StoredPassUsage[] {
      const rows =
        since === null
          ? all('SELECT * FROM pass_usage ORDER BY at, id')
          : all('SELECT * FROM pass_usage WHERE at >= ? ORDER BY at, id', since)
      return rows.map(toPassUsage)
    },

    listJobUsage(jobId: number): StoredPassUsage[] {
      return all(LIST_JOB_USAGE_SQL, jobId).map(toPassUsage)
    },

    listReviewRuns(jobIds) {
      const ids = JSON.stringify([...new Set(jobIds)])
      const jobs = new Map<number, ReviewRunJob>()
      for (const row of all(REVIEW_RUN_JOBS_SQL, ids)) {
        const id = row['id'] as number
        let job = jobs.get(id)
        if (job === undefined) {
          job = {
            id,
            title: row['title'] as string,
            state: row['state'] as QueueState,
            createdAt: row['created_at'] as number,
            updatedAt: row['updated_at'] as number,
            revivedAt: (row['revived_at'] as number | null) ?? null,
            asked: row['asked'] as number,
            promoted: row['promoted'] === 1,
            dry: row['dry'] === 1,
            enteredBacklog: row['entered_backlog'] === 1,
            starts: [],
            asks: [],
          }
          jobs.set(id, job)
        }
        if (row['happened'] === 'review_started') job.starts.push(row['happened_at'] as number)
        if (row['happened'] === 'requested') job.asks.push(row['happened_at'] as number)
      }
      return { jobs: [...jobs.values()], usage: all(REVIEW_RUN_USAGE_SQL, ids).map(toPassUsage) }
    },

    listPullAuthors(pulls) {
      const pairs = JSON.stringify(pulls.map((p) => [p.repo, p.number]))
      return all(PULL_AUTHORS_SQL, pairs).flatMap((row) =>
        typeof row['author'] !== 'string'
          ? []
          : [{ repo: String(row['repo']), number: Number(row['number']), author: row['author'] }],
      )
    },

    listArrivals(since) {
      return all(LIST_ARRIVALS_SQL, since).map((row) => row['created_at'] as number)
    },

    listFinishedReviews(since) {
      return all(LIST_FINISHED_REVIEWS_SQL, since).map((row) => {
        const requested = requestedAt({
          createdAt: row['created_at'] as number,
          revivedAt: (row['revived_at'] as number | null) ?? null,
          asked: row['asked'] as number,
          promoted: row['promoted'] === 1,
        })
        const started = (row['started'] as number | null) ?? null
        // a start before the request is a clock that was set back
        const waitMs =
          requested === null || started === null || started < requested ? null : started - requested
        return { at: row['at'] as number, waitMs }
      })
    },

    countNotificationsSince(since) {
      return countByKind(all(COUNT_NOTIFICATIONS_SQL, since))
    },

    countReviewsEndedSince(since) {
      return countByKind(all(COUNT_REVIEWS_ENDED_SQL, since))
    },

    countFinishedByRepoSince(since) {
      return all(COUNT_FINISHED_BY_REPO_SQL, since).map((row) => ({
        repo: String(row['repo']),
        n: Number(row['n']),
      }))
    },

    listNotificationsOfKindSince(kind, since, limit) {
      const request = kind === 'requested'
      return all(
        LIST_KIND_SINCE_SQL,
        since,
        request ? 'posted' : kind,
        request ? 1 : 0,
        Math.max(0, Math.floor(limit)),
      ).map(toNotification)
    },

    listEvents(limit: number): StoredEvent[] {
      return all(
        `SELECT * FROM (SELECT * FROM events ORDER BY id DESC LIMIT ?) ORDER BY id`,
        Math.max(0, Math.floor(limit)),
      ).map(toEvent)
    },

    listPullEvents(repo: string, number: number, limit: number): StoredEvent[] {
      return all(LIST_PULL_EVENTS_SQL, repo, number, Math.max(0, Math.floor(limit))).map(toEvent)
    },

    releaseInterrupted(now, dayOf, keep = [], gaveUp, giveUp = true) {
      for (const id of keep) {
        if (!Number.isSafeInteger(id)) throw new StoreError('a kept job id must be an integer')
      }
      // the ids are checked integers, so listing them in the statement is safe
      const except = keep.length === 0 ? '' : ` AND id NOT IN (${keep.join(', ')})`
      return transaction(() => {
        if (dayOf !== undefined) {
          // The job's `updated_at` is when it was claimed, which is when its review was counted.
          for (const row of all(`SELECT updated_at FROM jobs WHERE state = 'reviewing'${except}`)) {
            run(
              `INSERT INTO review_days (day, started) VALUES (?, 0)
               ON CONFLICT (day) DO UPDATE SET started = MAX(0, started - 1)`,
              dayOf(row['updated_at'] as number),
            )
          }
        }
        let back = 0
        for (const row of all(
          `SELECT * FROM jobs WHERE state = 'reviewing'${except} ORDER BY id`,
        )) {
          const job = toJob(row)
          const before = wasInterrupted(job.failure)
            ? Number(job.failure?.slice(INTERRUPTED_REASON.length + 1))
            : 0
          const times = (Number.isSafeInteger(before) && before > 0 ? before : 0) + (giveUp ? 1 : 0)
          const given = times >= INTERRUPTED_GIVE_UP
          run(
            'UPDATE jobs SET state = ?, failure = ?, updated_at = ? WHERE id = ?',
            given ? 'failed' : 'queued',
            given
              ? INTERRUPTED_REASON
              : times === 0
                ? job.failure
                : `${INTERRUPTED_REASON}:${times}`,
            now,
            job.id,
          )
          if (!given) {
            back++
            continue
          }
          const notification = gaveUp?.(job)
          if (notification !== undefined) insertNotification(notification, null)
        }
        return back
      })
    },

    requeueDryReviews(now) {
      return transaction(() => {
        const queued = all(
          `UPDATE jobs SET state = 'queued', attempts = 0, failure = NULL, last_failed_at = NULL, gave_back = 0, updated_at = ?,
             revived_at = ?
           WHERE state = 'done' AND dry = 1
             AND id = (SELECT j.id FROM jobs j WHERE j.repo = jobs.repo AND j.number = jobs.number AND j.state <> 'superseded'
                       ORDER BY j.updated_at DESC, j.id DESC LIMIT 1)
           RETURNING id`,
          now,
          now,
        )
        // an ask answered by the dry run is not an ask for the live review
        for (const row of queued) noteOwnAsk(row['id'] as number, null)
        return queued.length
      })
    },

    requeueBudgetFailures(current, now) {
      return run(
        `UPDATE jobs SET state = 'queued', attempts = 0, failure = NULL, last_failed_at = NULL, gave_back = 0, updated_at = ?,
           revived_at = ?
         WHERE state = 'failed'
           AND (failure = 'engine:budget'
                OR (failure LIKE 'engine:budget:%' AND (? IS NULL OR CAST(SUBSTR(failure, 15) AS REAL) < ?)))
           AND id = (SELECT j.id FROM jobs j WHERE j.repo = jobs.repo AND j.number = jobs.number AND j.state <> 'superseded'
                     ORDER BY j.updated_at DESC, j.id DESC LIMIT 1)`,
        now,
        now,
        current,
        current,
      )
    },

    countUnannouncedFailures() {
      return Number(
        get(
          `SELECT COUNT(*) AS n FROM jobs j
           WHERE j.state = 'failed'
             AND EXISTS (SELECT 1 FROM notifications n WHERE n.job_id = j.id AND n.dry = 1)
             AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.job_id = j.id AND n.dry = 0)`,
        )?.['n'] ?? 0,
      )
    },

    reviewsOn(day) {
      return Number(get('SELECT started FROM review_days WHERE day = ?', day)?.['started'] ?? 0)
    },

    addReviews(day, delta) {
      const row = get(
        `INSERT INTO review_days (day, started) VALUES (?, MAX(0, ?))
         ON CONFLICT (day) DO UPDATE SET started = MAX(0, started + ?) RETURNING started`,
        day,
        delta,
        delta,
      )
      return Number(row?.['started'] ?? 0)
    },

    close() {
      db.close()
    },
  }
}

/**
 * Brings the database to the newest schema. The version is read again under the write lock, so a
 * second process that opened the same older file at the same moment finds the work done instead of
 * running a migration twice.
 */
export function migrate(db: {
  exec(sql: string): void
  prepare(sql: string): { get(): unknown }
}): void {
  const version = (): number =>
    (db.prepare('PRAGMA user_version').get() as Row)['user_version'] as number
  const refuseNewer = (have: number): void => {
    if (have > MIGRATIONS.length) {
      throw new StoreError(
        `the state database is from a newer PRowlet (schema ${have}; this one knows ${MIGRATIONS.length}); update PRowlet`,
      )
    }
  }
  const first = version()
  refuseNewer(first)
  if (first === MIGRATIONS.length) return
  db.exec('BEGIN IMMEDIATE')
  try {
    const have = version()
    refuseNewer(have)
    for (let n = have; n < MIGRATIONS.length; n++) {
      db.exec(MIGRATIONS[n] as string)
      db.exec(`PRAGMA user_version = ${n + 1}`)
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}
