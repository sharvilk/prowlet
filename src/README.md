# src: the PRowlet command line

The `prowlet` command: a thin bin, a command table, a pure core and a few ports. `status`, `queue`, `review`, `pause`,
`resume`, `log`, `run --once` and `start` are built ([The commands](#the-commands)); the others still answer that they are not
built. Behind them sit the review engine (the workspace sanitizer and the runner, below), the watcher, the gate and the
queue, and the scheduler (modules under `core/` and `ports/`).

## How the pieces connect

```text
Layers (derived from the code)

 bin/prowlet.mjs            checks the Node version (bin/node-version.mjs), then imports dist and runs
                            run(process.argv.slice(2)) and sets the exit code
        │
        ▼
 src/index.ts               the shell: wires real stdout/stderr, the clock, the Rng, the process port
        │ main(argv, io, ports, { version })
        ▼
 ┌─ src/core/ ────────────────────────────────────────────────────────────┐   PURE: no I/O, no time,
 │  cli.ts       router: argv ──► command table ──► handler | error       │   no randomness, no
 │  commands.ts  the command table (name, synopsis, summary, handler)     │   timers, no node:*
 │  help.ts      --help text, generated from the table                    │   imports (ESLint
 │  ports.ts     TYPES ONLY: Clock, Rng, ProcessPort, ProgramFinder, Ports│   enforces it)
 │  runner.ts    the review engine's sequence (see "The review engine")   │
 │  sanitize.ts checkout.ts engineArgs.ts engineEnv.ts engineTypes.ts     │
 │  tripwire.ts   (a pass that opened a path outside its checkout fails)  │
 │  envelope.ts passOutput.ts prompts.ts pathEnv.ts tempRoot.ts           │
 │  findings.ts diffParse.ts markup.ts redact.ts: the findings schema,    │
 │               the diff parser and the text cleaners                    │
 │               the engine's decisions                                   │
 │  watcher.ts, gate.ts, watch-scope.ts, pacing.ts, github-*.ts,          │
 │  watch-types.ts, watch-ports.ts: the watcher, queue and gate           │
 │               (see core/README.md)                                     │
 │  scheduler.ts, scheduling.ts, firstReviewWait.ts, usageLimit.ts,       │
 │  interactive.ts, zonedTime.ts: when the next review may start, the     │
 │               first-review wait, usage-limit pauses                    │
 │               (see core/README.md, "The scheduler")                    │
 │  pretrust.ts: the pre-trust scan for steering text and hidden          │
 │               characters (see core/README.md, "The pre-trust scan")    │
 │  localApi.ts: the local API's guards and endpoints (core/README.md)    │
 │  progress.ts, progressView.ts: what a waiting command shows            │
 │               (see core/README.md)                                     │
 │  command-*.ts, toml.ts, config.ts, history.ts, lockfile.ts,            │
 │  reviewRecord.ts: the stateful commands and what they read             │
 │               (see core/README.md, "The configuration file ...")       │
 │  notify*.ts, macosNotification.ts, webhookPayload.ts, reminder.ts:     │
 │               the notifier's pure decisions (see NOTIFIER.md)          │
 │  notifications.ts, notifySender.ts, touched.ts: the outbox rows, the   │
 │               sender beside the loop, the touched check (NOTIFIER.md)  │
 └──────────────────────────────▲─────────────────────────────────────────┘
                                │ implements
 ┌─ src/ports/ ─────────────────┴─────────────────────────────────────────┐   IMPURE: the only place
 │  clock.ts     systemClock  = Date.now()                                │   that touches the
 │  random.ts    systemRng    = crypto.randomInt, scaled to [0, 1)        │   operating system
 │  process.ts   nodeProcesses: spawn(file, argv, { shell: false })       │
 │  state.ts     writeFileAtomic: temp file + fsync + rename + folder fsync, mode 0600   │
 │  workspace.ts nodeWorkspace: temp folder, git checkout, list, apply, remove            │
 │  program.ts   nodeProgramFinder: claude's absolute path, never inside the workspace  │
 │  github-http.ts  GitHub, read-only (GET only)                          │
 │  githubWriter.ts GitHub, the three review routes, nothing else         │
 │  gh-token.ts     the owner's token from `gh auth token`                │
 │  watch-store.ts  state.db (node:sqlite); sqlite.ts, watch-runner.ts    │
 │                 (see ports/README.md)                                  │
 │  claudeSessions.ts  open Claude Code sessions, from `ps` (program names only)          │
 │  app.ts, lockfile.ts, reviewRunner.ts: the files, the single-instance lock and the     │
 │                 engine call behind the commands (see ports/README.md)  │
 │  notifier.ts, notifyMacos.ts, notifyWebhook.ts: notifier channels      │
 │  window.ts    the local API's server on 127.0.0.1 and its token file   │
 │  liveTerminal.ts  standard output drawn on while a command waits       │
 │                 (see ports/README.md)                                  │
 └─────────────────────────────────────────────────────────────────────────┘

 tests/  mirrors src/; tests hand the core fakes (tests/fakes.ts): a clock that moves when told,
         an Rng that returns scripted numbers, a process port that refuses to start anything
```

Dependencies point inward: ports import the core's types, the core imports nothing from `ports/`.

The notifier (desktop notification, one webhook, the four-hour reminder rule) is described in [NOTIFIER.md](NOTIFIER.md).

## The router

```text
prowlet <first> [args]

 PROWLET_HOME set and not
   absolute (any command,
   --help and --version too)   prowlet: PROWLET_HOME must be an absolute path;
                                 it is set to a relative one                  exit 2
                               (refused by the shell in src/index.ts, before the router runs)
 no <first>, --help, -h        help text from the table                       exit 0
 --version, -v                 package.json's version                         exit 0
 <first> not in the table      prowlet: unknown command 'x'; see prowlet --help   exit 2
 <first> has choices and
   args[0] is not one of them  prowlet: usage: prowlet service install|remove     exit 2
 otherwise                     handler({ args, io, ports }) returns the exit code
```

Exit codes (EXIT in `core/cli.ts`): 0 done, 1 failed, 2 a command line PRowlet does not
understand, or an environment it refuses (a relative `PROWLET_HOME`). A usage error is always one stderr line that says what to do. `run --once` also exits 130 after a
Ctrl-C (SIGINT), 143 after a `kill` (SIGTERM) and 129 after the terminal is closed (SIGHUP), when the signal is
seen (`start` returns 0 when the lock is held, 1 on a failure at the start or an unexpected exception, 2 for usage, and 129, 130 or 143 after a signal): Node handles a signal only while the run waits (on git, GitHub, `claude` or the process table), so one that lands
during a step that does not wait (opening the state database, a scheduling decision) is seen at the next wait, and a
run that has no wait left before it ends exits with its own code.

Worked example: `prowlet service` exits 2 with `prowlet: usage: prowlet service install|remove`.

## The commands

```text
 prowlet status ─┐                                       ┌─ config.toml       (core/config.ts)
 prowlet queue  ─┤                                       ├─ state.db          jobs, history, usage, pause switch
 prowlet review ─┼─► command-*.ts ─► withState ─────────►├─ prowlet.lock      run --once only
 prowlet pause  ─┤   (pure, over    config + database    ├─ GitHub, read-only run --once and start
 prowlet resume ─┤    AppPorts)                          └─ clones/<owner>/<name>.git  run --once only (git, then claude)
 prowlet log    ─┤
 prowlet usage  ─┤
 prowlet run --once ─┤
 prowlet start  ─────┘   (the same lock, pass and review step as run --once, in a loop)
```

While reviews wait for the Claude usage limit, `start` also looks about once a minute, beside the loop, at which Claude
account is signed in, and asks Claude at once when it is another one ([core/README.md](core/README.md), "The checks
during a wait"). The loop sleeps no longer than that meanwhile, and polls GitHub no more often.

Every one of them first reads `config.toml` and opens the state database; a problem there is the same for all:

| What went wrong | What the person sees | Exit |
| --- | --- | --- |
| the configuration has a syntax error, an unknown key, a wrong type or an out-of-range value | one line per problem on stderr: `prowlet: <path>: line 2: 'notify.macos': must be true or false (without quotes)` | 1 |
| the file has a stray line, a byte-order mark, a lone carriage return, a list missing a comma, a repeated key or a repeated table | ``prowlet: <path>: line 4: a line that is not `key = value` ``, or `... line 1: the file starts with a byte-order mark; save it as plain UTF-8`, or `... line 3: 'clones.max_gib': the key is set twice`; values from the file are never printed; a setting or repository name you wrote may be | 1 |
| the configuration file is a folder, larger than 256 KiB or unreadable | `prowlet: <path> could not be read` | 1 |
| the state database is from a newer PRowlet, is not a database, or cannot be written | `prowlet: the state database is from a newer PRowlet (schema 9; this one knows 4); update PRowlet` (or `... could not be opened (<code>)`) | 1 |
| anything unexpected | `prowlet: failed unexpectedly (<error code or unknown>)`; never the error's message, which can carry a path or a token | 1 |
| `run --once` or `start` cannot take the lock: permission denied | `prowlet: the state folder cannot be written (permission denied)` | 1 |
| `run --once` or `start` cannot take the lock: read-only file system | `prowlet: the state folder cannot be written (read-only file system)` | 1 |
| `run --once` or `start` cannot take the lock: the state folder is a file or inside one | `prowlet: the state folder is not a folder` | 1 |
| `run --once` or `start` found the lock file changing under it three times in a row | `prowlet: the lock could not be taken (it kept changing); try again` | 1 |
| `run --once` or `start` cannot take the lock for any other reason | `prowlet: failed unexpectedly (<error code or unknown>)` | 1 |
| arguments the command does not take | `prowlet: usage: prowlet <synopsis>` | 2 |

A missing configuration file is not an error: it is the defaults, and the defaults watch nothing.

### status

One screen, fixed wording, no text from a pull request or from the model. Rows appear only when they apply.

```text
$ prowlet status
prowlet status
  service      running (process 4123)
  background   installed and loaded
  account      @octo-owner (stays the same if you switch accounts in gh)
  last check   40 s ago
  queue        0 reviewing · 2 queued · 1 backlog · 1 failed in the last 24 h
  today        3 reviews, no daily cap   (with a limit set: 3 of 20 reviews (max_reviews_per_day in config.toml))
  trace        at medium effort; at xhigh effort before an approval   (or `; no second trace before an approval`; `off` for `trace = false`, still followed by the trace an approval needs; with `review_budget_usd` set, a sentence that an approval needs room for it)
  usage        today 3 reviews · 95,954 output tokens · $7.66 API-equivalent; `prowlet usage` shows more
  last review  12 min ago, a dry run: nothing was posted
  notify       2 notifications not sent yet; `prowlet start` sends them
  notify       1 notification could not be sent and was given up on; check the notify settings in config.toml
  notify       the webhook did not take 3 notifications since 2026-11-25 09:12 (the last 5 min ago); check its settings in config.toml
  clones       1.2 GiB of 20 GiB
  repository   acme/api: PRowlet cannot read the GitHub id it recorded for this repository, so every review there comes to you in the inbox instead of being posted or approved
  re-reviews   acme/api#412  3
  next         waiting until 2026-11-25 07:00: quiet hours
  claude       waiting for Claude until 12:52 · next check 10:37
  last error   2026-11-25 12:55  acme/api#12  first line of what Claude printed
  paused       by you 3 h ago; `prowlet resume` starts reviewing again
  paused       by PRowlet 2 min ago: the Claude usage limit kept coming back; the queue is kept, and `prowlet resume` starts reviewing again
  interrupted  a review was cut off; it goes back in the queue at the next start
  condition    Claude is switched off for this account by an administrator; PRowlet does not wait this out, and a review that works clears this
  condition    reviews failed in a row across pull requests; paused until 2026-11-25 14:15, and a review that works clears this
  watching     nothing: list repositories under [repos] in config.toml
```

`account` is `[github] account`: `@<login> (stays the same if you switch accounts in gh)`. While the last watch pass failed on the account (`account_mismatch` or `account_unavailable`) the row shows that failure's own sentence instead, the same one `doctor` and the pass line show: for example ``GitHub answered as another account than @<login>, the one PRowlet acts as, so it stopped all GitHub work; check `gh auth status` shows @<login> signed in (a renamed account needs `prowlet init` again)``, or ``` `gh` has no sign-in for @<login>, the account PRowlet acts as; run `gh auth login` and sign in as that account ```. A `config.toml` with no `[github] account` is refused before any row is printed (see "Configuration errors" in the core README).

`version` is always the last row: this command's version, then what the process holding the lock started with (`startedWith`, recorded by `prowlet start`), compared only when that process is the background service (the service manager's process id equals the lock holder's). Versions are compared as versions (`0.1.0-beta.12` is newer than `0.1.0-beta.9` and older than `0.1.0`): `0.3.1 (the background service is on the same version)`; ``0.3.1; the background service is still on 0.3.0: run `prowlet restart` `` (after an update the service keeps the old build until it restarts); `0.3.1; the background service is on 0.3.2, newer than this command: this command is the older one`; `0.3.1 (no PRowlet is running)`; `0.3.1 (a PRowlet started in a terminal is running; its version is not compared)`; `0.3.1 (a PRowlet is running; whether it is the background service could not be told, so its version is not compared)` (no service manager here, or it names no process); `0.3.1 (the background service has not recorded its version)`; and `(the background service recorded a version PRowlet cannot read)` for a recorded value that is not a version, which is never printed. `status` has no `--json`. Known limits: in the moments after a service starts, before it has recorded its own version, the row can show the version an earlier start recorded; and a command version that cannot be ordered (for example a build carrying `+` metadata) gets the restart advice without the order being proven.

`service` is the single-instance lock. `background` is the startup file for the background service (macOS and
Linux only; no row on another platform): `installed and loaded`, ``installed but not loaded; `prowlet service install` loads
it``, ``not installed; `prowlet service install` sets it up``, `cannot be installed here: <why>` (CI, a container, no systemd: nothing is
installed and none can be), or `a startup file is there that PRowlet did not write`.
It is read from the file (the one PRowlet writes, recognised by its marker line: the whole second line of the plist, the whole first line of the unit) and one `launchctl print` or
`systemctl --user show --property=ActiveState` and `is-enabled`: a unit is loaded when it is active, activating (which
includes waiting to restart) or enabled, so a unit that is restarting itself, or enabled but down, is not shown as not
loaded; a failure to ask counts as not loaded. The heartbeat is the `last check` row: every
watch pass records its time, so a loaded service that is idle keeps it under about two minutes; during a review (minutes) no pass is recorded, because the loop does one thing at a time, so the row grows until the review ends (with `reviews_at_once` above 1 the loop goes on polling instead). `next` is the scheduler's `describeNextAction`, left out when the usage limit is what it would name (the
`claude` row says it), including a short hold after a rate limit that was not a usage limit, and (when a pause has ended) that one
small check runs before the next review; `status` runs no check itself. `claude` shows while reviews wait for the usage
limit, whether or not one is queued: when the wait ends, and when a running service next asks Claude (`next check 10:37`,
or `checking now` while one runs or is due). With nothing to say of a check that is being retried at the
end of the wait it says that PRowlet keeps checking; with no check to come (no service, reviews paused, quiet hours that
outlast the wait) it says only when the wait ends. A time on another day carries its date
(`Jan 3 12:52`). `last error` shows once a failed run whose output
was not recognised has been kept (see `prowlet log --failure`): when, the job and the first line of what Claude printed
(standard error first, else the final message; for a pass whose answer could not be used, never the answer: the engine's own fixed sentence, such as `the reviewer's answer could not be read (812 characters: no JSON object)`, because the answer is model prose that can echo pull-request text), with carriage returns turned into line breaks, invisible and control characters removed (tab and line feed stay) and secrets redacted; it is the one row that shows
text from Claude, and only at your terminal. `paused` says who paused: you, or PRowlet itself after the usage limit
came back five times in a row. The `condition` row for an administrator's switch-off shows until a review works. `today` counts reviews started on the local day. `usage` is what the review attempts that ended today used of your Claude: how many attempts (a failed or stopped one counts, so this can exceed the `today` row's reviews), their output tokens and the API-equivalent dollars `claude` reported (see `usage` below); a figure no pass reported is `-` and the dollars carry a `*` when some pass reported nothing; it reads `today 0 attempts` when none ran. The usage table is created when the state file is opened, so the row is always there. `clones` is the disk space PRowlet's own clones use
(`<state folder>/clones`, as `du` counts it, the temporary folder of a crashed clone included) against `[clones] max_gib`;
past the limit it adds `; no new clone is made until the store is under the limit`, and when the folder cannot be measured
it says `the clone store could not be measured; limit 20 GiB`. `repository` appears only for a repository whose recorded GitHub id cannot be read (a stored value that is not a number), and only where `approve = true` and the repository is still on the allow-list (with approve off nothing changes, so there is no row). It says every review there comes to you in the inbox instead of being posted or approved, which is what an unreadable id does to a review where approve is on. There is no row for a repository whose id reads fine. `next` is left out while reviewing is paused unless a review is running (then it says so); the `paused` row says the rest. `today` names `max_reviews_per_day in config.toml` when a daily limit is set. `re-reviews` has one row per pull request that PRowlet queued a fresh review for after its head moved: `owner/name#number`
and how many it has queued (any state, no cap); none when there are none, and an older state file without the column shows none. `last review` appears once a review has finished: how long
ago, and `, a dry run: nothing was posted` when it was one (see `--dry` below). The second `condition` shows from the
moment the circuit breaker first trips until a review works: `paused until <time>` while reviews are held, and
`the next review is the test, and one that works clears this` once the hold has passed. Exit 0.

### queue

The jobs by state: `reviewing`, `queued`, `backlog` (open at the first start, not reviewed unless asked), `failed`, then
`done`, `dropped` and `superseded` from today only. A row is `repo#number`, the head's first 7 characters, the time since
it last changed, and for `failed` and `dropped` the reason as a fixed sentence (`the review ran out of time`, `it is a
draft`); a reason the sentence tables do not know is `it could not be prepared for review (see `prowlet log`)`. A
`done` row shows how many findings the review kept. A pull request's title is never printed. At most 50 rows per state,
then `... and N more`. Exit 0; `nothing in the queue` when empty.

The time on a row is labelled, because it is the time since the job last changed state (claimed, failed, finished), not
how long it has waited or been running:

```text
queued (1)
  acme/api#5                0000000  changed 5 min ago
failed (1)  `prowlet review <owner/repo#N>` tries again
  acme/api#1                0000000  changed 2 h ago    the review ran out of time
```

### usage `[--today | --days <n> | --all] [--json]`

What each review attempt used of your Claude, from the `pass_usage` table (below), newest first, with the sums for
today, the last 7 days and all time. An attempt is one run of the panel on a job: the first, the second after a
failure, and so on; failed and stopped attempts are in it, because their passes spent usage. A pull request's title is
never printed.

```text
$ prowlet usage
prowlet usage   last 7 days (rolling)

  when              pull request  try  result  passes  input   output  cache read  cache write  API-equiv  time    model
  2026-12-05 20:37  acme/api#7      2  failed       3      3   30,358   2,684,057      193,852      $2.70  6 min   claude-opus-5-5
  2026-12-05 20:30  acme/api#7      1  failed       3      3   34,821   3,024,299      208,561      $2.97  6 min   claude-opus-5-5

  today             2 attempts                      6      6   65,179   5,708,356      402,413      $5.67  6 min each
  last 7 days       2 attempts                      6      6   65,179   5,708,356      402,413      $5.67  6 min each
  all time          2 attempts                      6      6   65,179   5,708,356      402,413      $5.67  6 min each

  today is the calendar day in your time zone; last 7 days and --days <n> are rolling windows counted back from now.
  API-equivalent is the cost claude reports for the same usage at API prices. On a subscription it measures usage and is not a bill. How much of the plan is left is not available to PRowlet.
```

`today` is the calendar day in your time zone; `last 7 days` and `--days N` are rolling windows counted back from now,
and the table header and the JSON `window` value say which (`today (calendar day)`, `last 7 days (rolling)`,
`all time`). A pass that was cut off before `claude` printed its result (a time limit, a stop, an over-long output, a
failed start) is a row with no figures: its cells are `-`, never zero, the sums add only what was reported, and a `*`
after the dollars marks a row that includes such passes, with a note under the table. A pass that ran twice in one attempt
is one row, and has the `*` when either of its runs reported nothing or not everything. The `*` also marks a row with a
pass that reported tokens but no cost, or whose tokens came from the top-level `usage` (main thread only) because
`modelUsage` was missing or incomplete: its dollars or tokens are understated. In `--json` those figures are `null`,
`unreportedPasses` counts the passes with none and `partialPasses` the passes with partial figures.

(Figures in this example are illustrative, not measured.) Each column is as wide as its widest cell and rows are not
wrapped, so a narrow terminal wraps or scrolls them; the model comes last because it has no fixed width. `time` is the
sum of the passes' own `duration_ms`. The three flags choose the rows (today in your zone, the last N days from now, or
all; the default is 7 days); at most one of them. The three totals are always shown. `--json` prints one object:
`{ window, attempts: [{ at, repo, number, attempt, outcome, totals }], totals: { today, last7Days, allTime } }`, for
programs and agents; each `totals` has `attempts`, `passes`, the four token counts, `costUsd`, `durationMs` and `models`.

What it can say and what it cannot: tokens and the dollar figure are what `claude` printed on each pass's `result`
line, never an estimate made here. The dollar figure is the same usage at API prices; on a subscription it is a
measure of usage, not a bill. How much of the plan's allowance is used or left is not something `claude -p` reports,
so PRowlet cannot show it. Passes recorded before this existed are not there: recording starts at the upgrade.

| What went wrong | What the person sees | Exit |
| --- | --- | --- |
| nothing has been recorded | `no reviews have used Claude yet` | 0 |
| no attempt falls in the window | the table's note and totals, with `no review attempts in this window` | 0 |
| an unknown flag, a count that is not 1 to 3650, two windows, a repeated flag | `prowlet: usage: prowlet usage [--today \| --days <n> \| --all] [--json]` | 2 |
| the configuration or state database problems every command has | as in the table at the top of this section | 1 |

No alert watches it. The review log line and the `status` row are the same totals.

### review `<owner/repo#N | link>`

Asks for a review of one pull request at the head PRowlet knows. It only queues: the process that reviews takes the job
from there, and no GitHub request is made. Takes `owner/repo#N` or the link of the pull request as pasted from the browser (`https://github.com/acme/api/pull/7`, with a tab such as `/files` or a `#discussion_r1` fragment, in angle brackets or quotes, or without the scheme); the forms, and the sentence for an issue link or another host, are in "Naming a pull request or a repository" in [core/README.md](core/README.md).

| The pull request's newest job (not superseded) is | Result | Exit |
| --- | --- | --- |
| `backlog`, `failed` or `dropped` | `queued acme/api#7 (head 1a2b3c4): it is reviewed when the next review may start`; attempts back at 0, reason cleared | 0 |
| `queued` | `acme/api#7 was already queued; it now goes ahead of every review you did not ask for` (it is marked asked-for and its last-failure stamp cleared, attempts kept, so it is claimed ahead of every job that was not asked for and every job that failed; among the asked-for jobs that never failed, the oldest (the one PRowlet filed first) still goes first) | 0 |
| `reviewing` | `acme/api#7 is being reviewed now` | 0 |
| `done` in a live run | `queued acme/api#7 (head 1a2b3c4) to be reviewed again: it is reviewed when the next review may start`; the same job goes back to `queued` for the same head, asked-for, attempts back at 0, and the history says `you asked for a review again: queued` | 0 |
| `done` in a live run, with an `approved` outcome or an approval record for that head | `acme/api#7 was already reviewed at its current head (1a2b3c4) and approved; a new commit queues it again` (`done`), or `... already has an approval from PRowlet at its current head (1a2b3c4), or one may be live; ...` (`approval-may-be-live`); nothing changes, so a head is never approved twice. A `held` hold (the pull request's state blocked the approval; nothing was approved) does not block it and is settled by the ask | 0 |
| `done` in a live run, not approved, with a PRowlet pending review on GitHub (at the head or an earlier one) | PRowlet asks GitHub once whether its own review is still pending. Still pending, whatever the job's outcome: `acme/api#7 has a PRowlet draft waiting on GitHub at its current head (1a2b3c4); submit or delete it there, then ask again.` (`draft-pending`; `at an earlier commit` when the draft is an older one). Submitted, deleted or dismissed: the ask goes through as above. GitHub could not be asked: `acme/api#7 may still have a PRowlet draft on GitHub at its current head (1a2b3c4), and GitHub could not be asked just now; try again in a minute; if this keeps happening, run prowlet doctor.` (`draft-unknown`; also when the head moved while GitHub was asked). Nothing changes in either refusal, and PRowlet never deletes the draft | 0 |
| `done` in a dry run | `queued acme/api#7 (head 1a2b3c4): it is reviewed when the next review may start`; a dry run published nothing, so it is queued again like a `failed` job | 0 |
| none | `prowlet: acme/api#7 has not been seen asking for your review, so there is nothing to queue` | 1 |
| the repository is not on the allow-list | `prowlet: acme/api is not on the allow-list; add it under [repos] in config.toml first` | 2 |
| a link to an issue | `prowlet: that is a link to an issue, not a pull request` | 2 |
| a link on another host | `prowlet: PRowlet reviews pull requests on github.com only` | 2 |
| anything else that is not one pull request (a bare number, no argument, an extra argument) | `prowlet: usage: prowlet review <owner/repo#N \| link>` | 2 |

A job asked for stays asked for: if the pull request's head moves before the job is claimed, the new head's job is
queued, not left in the backlog. A dropped job that the gate would still refuse (a draft, a skip label) is queued but the
claim drops it again with the gate's reason. The name is matched without regard to case.

### approvals `off | on | status`

`approvals off` and `approvals on` set the owner's approval switch in the state database (`approvalsOff`, false until turned off). Off makes every would-be approval a Comment at once, including one that is about to be posted (the last look reads the switch
again); it stops NEW approvals only and leaves an approval already given alone, as a pause and the switch in code do: a standing approval is taken back only by a moved head, a stop signal on the pull request (the `no-ai-approve` or a skip label, a skipped author, `approve` removed) or a close. They say what they did (`approvals are off: every would-be approval is a Comment from now on`, `approvals are on: the other gates decide whether PRowlet approves`, `approvals are already on`) and write one history row (kind `approvals`).
`approvals status` prints the switch, the switch in code (`on` now; `off: this PRowlet does not approve whatever is set here` if it were false), a line saying standing approvals are not taken back by a switch, a pause or that setting, and one line for each repository whose entry has `approve = true`: whether it posts (approving needs `publish = "post"`) and whether
`accept_stale_approval = true` accepts the base branch's stale-approval rule (`prowlet doctor` reads the rule itself; status reads nothing from GitHub), and whether `hold_for_others` is on (the default: another reviewer's standing request for changes holds the approval) or off. A repository whose `approval_mode` is not `balanced` (the default) gets `approval_mode strict: approves only a review with nothing above a nit` or `approval_mode lenient: approves a review with minors and nothing more serious, however many` on its line. Any other argument, none, or more than one is a usage error: `prowlet: usage: prowlet approvals off|on|status`, exit 2.
Exit 0 otherwise. The switch is one of three keys; the others are the switch in code and the repository's `approve = true`.

### pause and resume

`pause` sets a switch in the state database; while it is on, the scheduler starts nothing (the `paused` row says `by you`, and `next` is left out unless a review is running; with `reviews_at_once` above 1 it says how many are),
but the watcher still finds and queues requests, so nothing is lost. It survives restarts and applies to every process
using the state folder. `resume` clears it (the owner's pause or one PRowlet made itself after the usage limit came back five times in a row, with
the queue kept) and, whichever pause it ends, sets the re-limit count back to 0. Both say what they did (`paused: no review starts until `prowlet resume`;
requests are still found and queued`, `resumed: reviews start again when the schedule allows`, `already paused (since 5
min ago); ...`, `not paused`) and write one history row. Exit 0. Pausing one repository is not built.

### log `[--last <n> | --failure]`

`log --failure` prints the whole kept tail of the newest failure whose output was not recognised as a usage limit (a run that failed, or a pass whose final answer could not be used: `bad-findings`, `bad-cross` or `bad-verdicts` keep the last 4,000 characters of that answer as the message, with no standard error) (when,
the job, the failure kind, the exit code, the envelope's other fields, any structured events, the last 4,000 characters of
the final message and of standard error), then, as its own labelled section, the same for the newest usage limit that
was recognised, or `no failure output has been kept`. The two are separate entries (`lastUnrecognisedFailure` and
`lastLimitTail`), each overwritten by the next one of its kind, so a recognised limit never replaces an unrecognised
failure. Together they are where a real `claude -p` limit's exit code, envelope and fields show up. Nothing leaves the
machine.

What PRowlet did, oldest first, 50 rows by default, 1 to 1,000 with `--last`. A row is the time in your zone, the
pull request and head when there is one, and a fixed sentence whose first clause says what happened and what became
of it, with the details after `; `, the most useful first. Rows written by earlier versions keep their old words:

```text
$ prowlet log --last 4
2026-11-25 13:00  checked GitHub: 1 queued
2026-11-25 13:00  acme/api#412  1a2b3c4  review started
2026-11-25 13:04  acme/api#412  1a2b3c4  used Claude: $2.97 at API prices; 3 readings; 34,821 output tokens
2026-11-25 13:04  acme/api#412  1a2b3c4  reviewed, comments posted: 2 findings; review 4242
2026-11-25 13:05  you paused reviewing
```

A review try that ran at least one pass also writes one `used Claude: $Y at API prices; P readings; X output tokens`
row (kind `review_usage`; `used Claude on try 2: ...` from the second try on) as soon as the passes end, before the
`reviewed` or `review failed` row, whatever the outcome. On the first start the pass that lists the open requests writes `N open requests seen at the first
start; the ones that qualify are kept as backlog, not to be reviewed unless asked`; N counts everything the first search
listed, including requests that are then skipped (drafts, your own, ...), which the `checked GitHub:` row counts separately.

Stored in the `events` table (the newest `history_rows_kept` kept, 20,000 until set): what a pass found as counts and what it reported once (first start,
notifications unavailable, ...), why a pass failed (`the check failed: GitHub is rate-limiting requests`), a review
started, finished, failed (`review failed, given up after 3 tries:` and the engine's own sentence), stopped, held by a usage limit, a request
from `review`, a pause or resume, and interrupted reviews put back. Nothing a pull request, GitHub or the model wrote is
stored in it. Exit 0; `nothing has happened yet` when empty.

### run --once [--dry]

One watcher pass, then at most one review, then exit: the same work the service will loop over.

```text
 take the lock ─ held by a live PRowlet? ─► "PRowlet is already running (process 4123); see `prowlet status`"   exit 0
      │
      ▼
 releaseInterrupted        a review a crash left half-done goes back to queued, and off the day's count, before anything is asked
      ▼
 requeueDryReviews         without `--dry`: a pull request's newest job, when it finished `done` in a dry run, goes back to queued
      ▼
 requeueBudgetFailures      without `--dry`: a job that failed past the review budget goes back to queued when `review_budget_usd` was raised or removed
      ▼
 watchOnce ─ failed? ─► "pass failed: GitHub rejected the login"                                              exit 1
      ▼
 scheduler.nextAction ─ wait or idle ─► "pass: ...; no review: <reason, until when>"                          exit 0
      ▼ run
 claimReviewJob ─ GitHub failure ─► "...; no review: GitHub had an error; the job stays queued"               exit 1
                                     (or "...; the job is now failed" when that failure was its third attempt)
      │          ─ nothing left to review ─► "...; no review: the queued pull requests are no longer ..."    exit 0
      ▼
 recordStart ─► the reviewer: clone, git fetch, git diff, changed files, description and commits ─► runPanel ─► summarizeReview
      │   ok ──────────► the publish step (below), then job `done` with its findings count, back-off count cleared   exit 0
      │                  (a stop that arrived during the review: job back, nothing read or written, exit 130/143/129)
      │   usage limit ─► the queue pauses, job back with no attempt, today's count taken back   exit 1
      │                  (the limit coming back five times in a row, the sixth limit, pauses PRowlet itself until `prowlet resume`)
      │   rate limit, no usage limit ► job back with no attempt; reviews held 2, 4, 8 minutes   exit 1
      │   aborted ─────► job back with no attempt, today's count taken back          exit 1 (130 SIGINT, 143 SIGTERM, 129 SIGHUP)
      │   pull request moved ─► job back with no attempt, today's count taken back   exit 0
      │   diff too big ► job `failed` at once, never retried (`prowlet queue` and `prowlet log` say why)   exit 1
      │   other ───────► an attempt counted; `failed` after three (`prowlet review` revives it)   exit 1
      │                  (a failure that trips the circuit breaker counts an attempt from the job's third give-back in a row when the run used the Claude seat, see below)
      ▼
 one summary line, then the lock is released
```

Stopping: `run --once` listens for SIGINT, SIGTERM and SIGHUP from the start of the run to its end (the handlers are removed
afterwards). Everything below holds for a signal the run sees, as described under the exit codes above. A signal aborts the review in flight through the engine's abort signal, which ends the whole `claude`
process group; the job goes back to `queued` with no attempt and today's count is taken back, the lock is released, the
line `<repo>#<n> was stopped and is back in the queue` is printed and the exit code is 130 (SIGINT), 143 (SIGTERM) or 129 (SIGHUP). A
signal that arrives before a review has been claimed, whatever the pass or the claim found (a review waiting, nothing to do,
a pass that failed, a pull request that is no longer to be reviewed, or a GitHub or token error while claiming), prints
`pass: ...; stopped before a review started` (`pass failed: <reason>; stopped before a review
started` when the pass failed) and exits the same way; the claim's own handling is unchanged (a pull request no longer to
be reviewed is still dropped, and a GitHub error still counts its attempt). This also holds for a signal that lands while the commits are
being fetched: the job goes back with no attempt. If the lock file cannot be removed at the end, one line
`prowlet: the lock file could not be removed (<code>)` goes to stderr; the exit code stays as it was, or becomes 1 if it
was 0. A stop that arrives after the review finished and before the publish step begins puts the job back and writes nothing. Once the publish step has begun, a stop does not cut it short but starts no new attempt. The step's attempt is its approval record (when it approves), its first write, the retry without inline comments or the draft that stands in for a failed approval, and the reads that confirm an ambiguous failure; the stop is looked at once, before the attempt's first step (`stopGate.ts`). A stop before that sends nothing, writes no approval record, puts the job back to `queued` with no attempt and the day given back (`the review was stopped: back in the queue`, the same history line as any stopped review; `<repo>#<n> was stopped and is back in the queue` on the screen), and the next start reviews it again and posts it once (it looks at the pull request's reviews before it writes, so a review sent earlier is found, never repeated). A stop after that lets the whole attempt finish, the job is recorded `done` and the run then exits; the reads that confirm an ambiguous failure can take longer than the service's `ExitTimeOut`, and an attempt killed there is recovered by the next start the same way. (The attempt the stop interrupted is still counted as a `done` attempt in the usage history, because the review's cost was real and is recorded before the publish step.) The head-move pass looks each time it takes a writer (once for each withdrawal and each held approval): after a stop it is handed none, so a held approval keeps its hold and a withdrawal waits for the next pass. Known limit: the watch pass and the
claim's GitHub reads cannot be cut short, so a signal there takes effect only when they finish (each GitHub read has
a 30-second timeout), and a second Ctrl-C does not force an earlier exit.

```text
$ prowlet run --once
pass: found: 1 queued; review: acme/api#412 1a2b3c4 reviewed, private draft left for you: 2 findings; review 4242; the review found something to revise
$ prowlet run --once --dry
pass: found: 1 queued; review: acme/api#413 5d6e7f8 reviewed in a dry run, would leave a private draft: 2 findings; the review found something to revise; nothing was posted
$ prowlet run --once
pass: nothing new; review: acme/api#9 failed: the review ran out of time; it stays queued
```

After the review, the publish step decides what it is worth and writes it, as a private draft or, only on a repository that says `publish = "post"`, as a Comment review ("Publishing a review" in
`core/README.md` has the whole flow, every outcome and every failure). Findings the cross-examiner called the same problem, in one file or several, are listed once, as the highest-ranked member plus one sentence naming where the others point; distinct issues on overlapping lines are posted separately. The count line, the title-only notice, the inline comments and the notification counts count that entry, while every decision is made from every finding (`[publishing] fold_duplicates = false` lists each separately; "Folding duplicates" in `core/README.md`). The line says what became of the review first
(`reviewed, comments posted: 2 findings`, `reviewed, private draft left for you: ...`, `reviewed, approved: ...`,
`reviewed, changes requested: ...`, `reviewed, nothing posted: ...`), then the review's id on GitHub, then why in words,
then the other details. The reason comes from a fixed table of the publication policy's reasons
(`DECISION_WORDS` in `core/history.ts`), never text from the pull request or the model. PRowlet writes one review per head: a private pending draft only the owner sees (with a footer saying PRowlet drafted it) or, where the owner turned posting on for the repository, that review submitted as a Comment (footer: posted by PRowlet for the owner). It never deletes a review. Where the owner opted a repository in (`request_changes = true` with `publish = "post"`, switch on), a review with a confirmed finding of the configured level is a request for changes instead of a Comment (one per pull request, recorded before it is written). From the window the owner can post the private draft as a Comment (the one existing pending review is submitted with the event fixed to COMMENT, after the checks in `core/postDraft.ts`). It approves only behind every gate of the approval path, which is switched on in the program (`APPROVAL_ENABLED`) and opt-in for each repository, and it dismisses only its own approval (when the head moved, the owner told it to stop, or the pull request closed without merging) and its own request for changes (when a later review finds none of what it rested on, the owner dismissed those findings, the owner told it to stop, or the pull request closed without merging).

`--dry` makes the review and records it, and posts nothing: the job ends `done` with its findings count, the summary
line and the history row say what the review would have done and why (`reviewed in a dry run, would leave a private
draft: 2 findings; the review found something to revise; nothing was posted`, and the same with `would tell you it needs
you, with no draft`, `would tell you there were no findings` or `would post nothing`), and `prowlet status` shows `last review ... a dry run: nothing was
posted`. In `start --dry` the head-move pass queues no re-review and raises no notification, but still forgets the outcomes of closed or merged pull requests; it writes one history line saying what it would have done, and again only when that changes. A dry run still reads the pull request and its commits from GitHub (they are what makes the decision real), builds no
review writer and writes nothing: its notification row is marked dry, has no review id and is never sent, and no outcome is
recorded. A job that ends `done` in a dry run does not count as reviewed once PRowlet goes live: `prowlet start` or `prowlet run --once` without `--dry` puts back in the queue each pull request's newest job when that job finished `done` in a dry run (one history line says how many; a separate `unannounced_failures` line, written once for each count, says how many jobs failed in a dry run and stay failed with their notices never sent: `prowlet review` queues one again) and reviews it again; the claim-time checks still drop a pull request that is closed, merged or no longer asks for the owner, and a job done in a live run is never put back. A dry run never puts anything back. The flag (`dry` on the shared review step in `core/command-turn.ts`) is also stored on the job (`jobs.dry`).
`prowlet run --once --dry` and `prowlet start --dry` are the way to try PRowlet on real pull requests without it ever
writing to them.

**Going live.** Run `prowlet start --dry` first, for one day, and read `prowlet log`: each review's row says what PRowlet
would have done and why. Only after that, and only when you say go, run it without `--dry`. This is a rule for the person
running it; the code does not count days. `prowlet init` installs a background service that runs `prowlet start` without
`--dry`, so for the dry day run `prowlet init --no-service`, then `prowlet start --dry` in a terminal; once you are
satisfied, `prowlet service install` starts the live service.

A pull request at either big-review bar of `[review]` is reviewed in parts by `runBigFinders` (`core/bigReview.ts`, described in [core/README.md](core/README.md#big-pull-requests-bigfactsts-bigsplitts-bigplants-bigpromptsts-bigdeclarationsts-bigreviewts)) in place of the finders below, and no size of diff stops it.

A pull request with more than 250 commits (GitHub lists no more) has its commit messages read with `git log base..head` from the clone; only when `max_commits` is set and exceeded, or the commit text is past the sizes the pre-trust scan reads (500,000 characters for all messages together, however long one of them is), does the review end as too big, before any paid pass (the owner is told to review it themselves; the scan sizes are a protective bound that was applied at publish already, so this only moves the refusal ahead of the spend). Otherwise a review is the review panel: between 3 and 9 `claude -p` runs, one after another (`passes` on the result is the count),
and by default none of them has a spending cap (only its time limit): `claude` is told `--max-budget-usd` only when
`review_budget_usd` is set, and then that amount is the review's total, split across the passes by weight (`core/README.md`,
"The scheduler"). The runs are the trace (first and alone; `[review] trace = false` leaves it out), the correctness lens, the intent lens and the security lens
(always, so 3 at the least without the trace and 4 with it), the scrutiny lens (only when a changed file is on the risk list), the cross-examination and the verifier
(only when a pass left a finding above a nit; the verifier checks at most `max_verified_findings` of them, the most severe first, when that is set, and the rest stay blocking, unverified). So a clean pull request costs 4 runs, a
clean one touching a workflow or a manifest 5, one with findings 6, and one with findings and a risky file 7; and a top-up, when the passes left a changed file or hunk unread and the repository's `topup` setting calls for one (by default only when an approval could follow), adds up to 16 more runs to any of these (in a large review, up to 16 for each part), and a tie-break, when the lenses rated a finding on both sides of the nit line and `[needs_you] lenses_disagree` is `"tiebreak"` (the default), one more again, so 24 at the most in an ordinary review, not counting the follow-up check, the reading pass and the second tries. A review that fails at a pass has paid for the passes before it. An ordinary engine failure is tried again from the
start (up to three attempts); an abort, a usage limit with a readable reset and a throttle (the first three in a row) put the job back in the queue without counting an attempt, an administrator's switch-off counts an attempt and goes through the circuit breaker, and a failure that ends the job at once (a diff too big, a prompt too large, a read outside the checkout) is not retried. The top-up is the exception: when it fails in an ordinary way (a time-out, an unusable answer) the review is not tried again but goes on without it. Only a failure that is also hard for any pass (see "Atomic" below) ends it: an abort, a usage limit with a readable reset or a throttle (the first three in a row) puts the job back in the queue without counting an attempt, an administrator's switch-off or a tool the sandbox does not allow counts an attempt and goes through the circuit breaker, and a read outside the checkout or a prompt too large ends the job and tells the owner.

The intent lens is given the pull request's description and commit messages whole unless `prompt_body_chars`, `prompt_commit_chars` or `prompt_commits_total_chars` is set, in which case the cap limits the prompt's size and nothing else (no budget or usage limit is added, and how many passes run is unchanged): each cap is a number of characters the owner chose, and the prompt's cut labels state no number of their own. Text past a cap is cut and followed by one fixed line saying how much was left out and not checked, so the lens never claims to have checked it (the label of the description or of the commit messages says so too, and a cut never ends inside a character); the uncut text still goes to the pre-trust scan. Without the caps, 250 commits of 10 KB would be a 2.5 MB prompt on every one of the passes that carry it; past the scan's commit size such a pull request does not reach a pass at all (it is needs-you before any pass).

`run --once` sends no notification itself (it writes the outbox rows; `start` sends them). A review
runs in PRowlet's own bare clone of the repository, `<state folder>/clones/<owner>/<name>.git` (lower case, folders
mode 0700). The first review of a repository makes it with `git clone --bare --no-tags https://github.com/<owner>/<name>.git`
(github.com only, no partial clone); every later review reuses it and fetches only the pull request's head and the base
commit. Git is signed in through a credential helper that asks GitHub CLI for the pinned account's token
(`gh auth token --user=<login>`, so clones and fetches act as the pinned account too), so `gh auth login` must have been run;
the token is never in an argument, a file or the remote address. The findings are kept only as the draft review on GitHub (and counted
in the job's `findings`): PRowlet stores no copy of them. The
repository's `REVIEW.md` is used only for a pull request into the repository's default branch: the claim reads the
default branch's name (`GET /repos/o/r`) and keeps it on the job, and the review runner fetches the default branch's current tip into PRowlet's own
clone and reads the file from it (not from the job's base commit, so a fixed file counts when the same job is asked for
again), only when the pull request's base branch is that default branch. A pull request
into any other branch gets no `REVIEW.md` and no git read for it, because its author can write that branch; the head the
author controls is never read either. The correctness lens, and no other pass, is given the file as untrusted data, with
the sentence that it may only add findings (never remove one, lower a severity or excuse a file). The file is also run
through the pre-trust scan as its own source (`review-md`) before any paid pass: steering or hidden text in it ends the
review at once as `review-md-hit` (a fixed sentence naming `REVIEW.md`, one `needs_you` notification, no retry) until the
file is fixed. A `REVIEW.md` that is unusable (a NUL character, text that is not valid UTF-8, a symlink, a folder) gives no
block and is not scanned. Reviews do not wait for the owner's own Claude sessions: the
setting `wait_for_interactive` defaults to `false`; `true` holds reviews while a session is open.

`config.toml` has one setting for the store: `[clones] max_gib` (a whole number of GiB; no limit unless set, 0 is none). When the folder
already uses that much, a repository that has no clone yet cannot get one.
The cap is checked before a clone starts and again before every fetch into an existing clone, so one clone or one
fetch of any size is made while the store is under it and the store can grow past `max_gib` by that much; at or over
the cap a review that needs a fetch is refused. A pull request into the default branch always needs one (its tip is
fetched to read `REVIEW.md`), so it is refused over the cap even when its commits are cloned; only a pull request into
another branch whose commits are already in its clone still runs. The refusal is an ordinary `checkout-failed`: what the
owner sees is the circuit breaker's one notice ("reviews keep failing across pull requests") once two or more waiting
jobs have failed, or, for a lone job, `failed` after three attempts with `the commit could not be checked out`; the cause,
the size-limit sentence, is in `prowlet log`. Reviews resume by themselves within an hour of freeing space.
Nothing deletes a clone: free the space by removing a `<name>.git` folder yourself. The store is measured by walking it
(about 13 seconds per million files, on every `prowlet status`, before every new clone and before every fetch). A folder or file that cannot be
read makes the size unknown: `prowlet status` then says the store could not be measured, and no new clone is made until it
can be. A clone does not grow with the number of reviews: each review's copies of the pull request and the base commit
are refs that exist only while that review runs, and the last review to end on a clone tidies it (see `ports/README.md`,
"What a fetch keeps"). `max_gib` has no default for that reason: a clone settles at its repository's size plus the last
day's reviews, the store holds one clone per repository PRowlet reviews, and a default cap would turn a full disk
into refused reviews for a store that is not growing. An old `[clones]` table that lists
`"owner/name" = "/path"` is now an error: `prowlet: <path>: line 2: 'clones.acme/api': unknown setting`.

A review that cannot start its engine fails as `checkout-failed` and counts an attempt, with one of these sentences (shown
by `prowlet queue` and `prowlet log`); a stop request instead gives the job back with no attempt, and so does a pull request that moved between the claim and the
fetch (the fetch worked and the review's own ref for the pull request now holds a different commit than the job's): that is the failure kind
`pull-request-moved`, `the pull request moved since it was claimed`, shown by `run --once` as `<repo>#<n> moved since it
was claimed and is back in the queue` with exit 0; the watcher queues the new head on its next pass:

| Sentence | When |
| --- | --- |
| `the pull request has no usable commit ids` | the head or base id is not 40 hex digits |
| `the pull request has no usable number` | the pull request number is not a positive whole number |
| `the repository name cannot be used for a local clone` | the name is not a valid GitHub `owner/name` for a folder |
| `the clone store is at its size limit (20 GiB): not making a new clone; raise [clones] max_gib in config.toml or remove clones you no longer need` | no clone yet and the store is at or over `max_gib` |
| `GitHub CLI (gh) was not found on PATH; PRowlet uses it to sign git in to GitHub` | a clone or fetch is needed and `gh` is not on the cleaned `PATH` |
| `the clone store is at its size limit (20 GiB): not fetching; raise [clones] max_gib in config.toml or remove clones you no longer need` | a fetch into an existing clone is needed and the store is at or over `max_gib` |
| `the clone store could not be measured: not fetching; check that every folder under the clones folder is readable` | a fetch is needed and a folder or file under the clones folder could not be read, so the size is unknown (treated as at the limit) |
| `the clone store could not be measured: not making a new clone; check that every folder under the clones folder is readable` | no clone yet and a folder or file under the clones folder could not be read, so the size is unknown (treated as at the limit) |
| `the clone store could not be prepared` | the clones folder could not be created (permissions, a file in the way) |
| `the repository could not be cloned` | `git clone` failed, timed out (`clone_minutes`, 30 by default) or the repository is not visible to the signed-in account; the partial folder is removed |
| `the pull request could not be fetched into the local clone` | `git fetch` of `refs/pull/<n>/head` failed or timed out (`git_network_minutes`, 10 by default) |
| `the clone of <owner>/<name> is damaged; remove <path> and PRowlet makes a new one` | the folder under the clone's name is not a bare repository git can open (empty, or without its objects); PRowlet never removes it itself |
| `git could not check the local clone` | git timed out or could not start while checking the folder |
| `the commit is not in the local clone after fetching` | the fetch succeeded but the job's head is not in the clone and the fetched head cannot explain it (an unexplained mismatch) |
| `the base commit is not in the local clone` | the base commit could not be fetched by hash |
| `the pull request has more commits than your max_commits allows for one review (<count> commits; the limit is <N>); review it yourself` | the pull request has more commits than `max_commits` (when set), so the review ends before anything is cloned or fetched, as `too-big` below |
| `the pull request's diff is too big for one review (<size>; your max_diff_chars is <N>); review it yourself` | the diff is over `max_diff_chars` (when set; git is ended once its output cannot fit, then the size reads `over <size>`); the failure kind is `too-big`: the job is failed at once with no retry, the owner gets one `needs_you` notification, and `prowlet queue` and `prowlet log` show the sentence |
| `the pull request's diff is larger than PRowlet can scan for hidden or steering text (<size>); review it yourself` | the diff is past the fixed size the pre-trust scan reads (the scan treats a cut as a hit, which can never be posted); `too-big`, handled like the sentence above, before any model pass |
| `the pull request's commit messages are larger than PRowlet can scan for hidden or steering text; review it yourself` | the commit messages are past the fixed size the pre-trust scan reads; `too-big`, handled like the sentence above |
| `git could not list the commit messages` | `git log` of the pull request's commits failed, timed out, or printed more error text than the cap allows (commit text past its cap ends `too-big` instead); `checkout-failed`, an attempt is counted and the job stays queued |
| `git listed a different number of commits than GitHub reports` | the commits `git log` printed are not the number GitHub gave for the pull request; `pull-unreadable`, an ordinary failure (an attempt is counted, the job stays queued) |
| `the repository's REVIEW.md has steering or hidden text, so it needs your own review; fix REVIEW.md, then ask for a review` | the pre-trust scan found steering phrases or hidden characters in the repository's `REVIEW.md` (read for a pull request into the default branch only); the failure kind is `review-md-hit`: the job is failed at once with no retry and no claude run, the owner gets one `needs_you` notification naming `REVIEW.md`, and none of the file's text is stored or shown; a new push or `prowlet review` asks again once the file is fixed (the default branch's current tip is read each time); like `too-big`, it counts against today's review cap |
| `the pull request changes more files than PRowlet can list for one review; review it yourself` | git's list of changed file names was cut at the 1 MiB output cap (some 10,000 tiny files); `too-big`, handled like the diff sentences above, before any model pass |
| `git printed more error text than the cap allows` | git's error output passed the cap |
| `git could not make the diff` | `git diff` exited with an error |

### start `[--dry]`

The long-running loop, in this terminal: the same process a service will run. It takes the single-instance lock once and
holds it until the process ends (a second one prints `PRowlet is already running (process 4123); see `prowlet status`` and
exits 75, a failure, so that the background service, which runs this command, is restarted by its manager once the first one stops; `run --once` exits 0 in the same case, because cron should not read it as an error), puts reviews a crash left half-done back in the queue once, at boot, and then repeats its turn until it is stopped:

```text
 poll due? ─ yes ─► watch pass ─ failed ─► "pass failed: GitHub had an error", sleep the back-off, poll again
     │                  │ ok: next poll after GitHub's X-Poll-Interval (60 s when it gives none, within 30 s to 1 h)
     ▼                  ▼
 scheduler.nextAction
   ├ idle ──────────► sleep until the next poll
   ├ wait until T ──► sleep until the earlier of T and the next poll   (paused: no T, so the next poll)
   └ run ───────────► claim and review one job (the review step run --once uses), then straight back to the scheduler
        ├ GitHub failed while claiming ─► no claim again until its back-off ends (polls carry on)
        ├ the pull request moved ─► sleep to the next poll
        └ nothing claimed ─► sleep 5 s (or to the poll, if sooner)
 head-move pass ─ inside the watch step: after a watch pass that worked, once the clock is 5 minutes past its last run
```

The head-move pass runs inside the watch step, after a watch pass that worked and at most every 5 minutes (the first one
right after the start; a poll is about a minute, so it runs on every fifth or so poll). With `--dry` it queues nothing and raises nothing: it writes one history line saying what it would have done (and, as in a live run, one line for each head where it stopped because they were removed). It looks at the pull requests PRowlet spoke on: where the head moved after a needs-you
outcome it queues a fresh review, but not once the owner or their team was taken off the requested reviewers by hand, and only while the owner is a requested reviewer (directly or through a team), had their request used up by a review, or has
submitted a review of that pull request themselves (GitHub drops them from the list once they have; the job is flagged so that it
still runs then). When someone took them off the list and they never reviewed it, no re-review is queued and one history line
says so, once per head. The pass reads the pull request's reviews to tell the two apart, once, and does not repeat the read for that head until PRowlet restarts (the memory is kept in the running process). A team request counts as still asking for the owner; when their teams cannot be listed, any team request does. Where the pull request closed it stops watching the outcome, and where a record cannot be trusted it raises one
`needs_you` notification. It never writes to GitHub. A pull request read that fails is skipped until the next pass. `run --once` never runs it. See
[core/README.md](core/README.md#the-head-move-pass-headmovepassts).

One review runs at a time and the loop does nothing else meanwhile, unless `[schedule] reviews_at_once` is higher: then
up to that many are read side by side, the loop goes on polling, and a review's lines are not led by a pass summary.
The window, `status`, `inbox`, `queue`, the terminal UI, the menu and `doctor` then also say how many run and why a
queued one waits (`core/queueWaits.ts`). Every sleep is at least one second, and every turn
does work or sleeps, so it never busy-loops. A failed watch pass (GitHub, the token) and a claim that failed on GitHub's side never end the loop: they are logged and
retried after the back-off. An unexpected exception (for example a locked state database) ends `start` with exit 1 after the
lock is released; nothing restarts it. Output: `prowlet: watching` once
(`prowlet: watching (dry run: nothing posted; no notifications sent); Ctrl-C stops it` with `--dry`), then a line for each
review, each failed pass and each pass that found something; a quiet pass prints nothing.

Notifications: every turn of the loop starts the notification sender in the background and goes straight on, so a slow
webhook (up to about 22 s) never delays a pass or a review. What is sent, and when:

| Event | Raised when | Sent as |
| --- | --- | --- |
| a review ends `failed` for good | its three attempts ran out, or the circuit breaker gave it up | `failed` |
| a review finds nothing | a clean pull request, so no draft is made, when the policy has no other reason to need you | `no_findings` |
| a private draft was left | the publish step wrote one pending review (a finding, a question or a nit) | `draft_ready` with the review id |
| a review was posted | the publish step submitted a Comment review (only where `publish = "post"`) | `posted` ("Review posted") with the review id; a request for changes is the same kind, its summary begins `Requested changes: ` and its headline is "Requested changes" |
| a pull request needs the owner | the policy says so (an outside author, a fork, text the safety scan did not read whole, a sensitive file under `sensitive_files = "hold"`, a file that is neither source nor docs under `unusual_files = "hold"`, and the rest): with the draft's review id when a draft was left, with none when not | `needs_you` |
| a Comment was not posted | right before posting, PRowlet was paused, the repository stopped posting, the pull request or its author got on a skip list, or the check could not be made: the review is left a private draft | `needs_you`, with the review id |
| the draft could not be written | GitHub refused or could not be reached when the draft was written | `needs_you`, no review id |
| a review's diff is too big for one review | the turn ends the job at once, with no retry | `needs_you`, no review id |
| a pull request's files cannot be checked out, or instruction files are left after cleaning | a name past the file system's limit (`unreadable-tree`) or `sanitize-failed`: the turn ends the job at once, with no retry and the breaker untouched; the sentence is fixed and ends `review it yourself` | `needs_you`, no review id |
| a moved head the pass cannot act on | the head-move pass finds a stored record it cannot trust, once per record | `needs_you`, no review id |
| reviews keep failing | the circuit breaker first trips in an episode | `needs_you`, once per episode |
| the usage limit keeps coming back | the limit came back five times in a row (the sixth limit), with no review that worked between (PRowlet pauses itself) | `needs_you`, once per pause |
| Claude is switched off by an administrator | the first run of an episode whose output says so | `needs_you`, once per episode |
| an approval | the publish step or the head-move pass posted PRowlet's approval (only on a repository that opted in, behind every gate) | `approved` |
| four hours untouched | a sent `draft_ready` or `needs_you` nobody touched (see NOTIFIER.md) | `reminder`, once per item |

The pull request rows (`no_findings`, `draft_ready`, the publish step's `needs_you`, `failed`, and the too-big, unreadable-tree, sanitize-failed and `REVIEW.md` `needs_you`) are written in the state database in the same transaction as the outcome that caused them, so a stop or a crash loses none; the two condition rows (`needs_you` for the breaker and the usage limit) are written right after the state change in their own transaction, so a crash at that instant, or a failed write, loses that one notification (NOTIFIER.md). The
sender records `notifiedAt` after each send (due sends go first; reminders are looked at afterwards), and a stop during a send leaves that row for the next start. When one channel delivers and the other does not, the row counts as sent, the failing channel is counted for `prowlet status`, and its first failure of an episode is one history line. `--dry` writes
its rows marked dry and builds no sender: nothing is sent, and a dry row is never sent later. `run --once` writes its rows
too but sends none; the next `prowlet start` sends them (`prowlet status` shows how many wait). The details are in
[NOTIFIER.md](NOTIFIER.md), "How it is wired".

Stopping: SIGINT, SIGTERM or SIGHUP ends a sleep at once and aborts the review in flight through the engine's abort signal
(which ends the whole `claude` process group); the job goes back to `queued` with no attempt and today's count is taken back,
the lock is released and the exit code is 130, 143 or 129. A stop that lands during a pass or a claim takes effect when that
read finishes (each GitHub read has a 30-second timeout). A stop that arrives after the review finished and before the publish step begins puts the job back and writes nothing. Once the publish step has begun, a stop does not cut it short but starts no new attempt. The step's attempt is its approval record (when it approves), its first write, the retry without inline comments or the draft that stands in for a failed approval, and the reads that confirm an ambiguous failure; the stop is looked at once, before the attempt's first step (`stopGate.ts`). A stop before that sends nothing, writes no approval record, puts the job back to `queued` with no attempt and the day given back (`the review was stopped: back in the queue`, the same history line as any stopped review; `<repo>#<n> was stopped and is back in the queue` on the screen), and the next start reviews it again and posts it once (it looks at the pull request's reviews before it writes, so a review sent earlier is found, never repeated). A stop after that lets the whole attempt finish, the job is recorded `done` and the run then exits; the reads that confirm an ambiguous failure can take longer than the service's `ExitTimeOut`, and an attempt killed there is recovered by the next start the same way. (The attempt the stop interrupted is still counted as a `done` attempt in the usage history, because the review's cost was real and is recorded before the publish step.) The head-move pass looks each time it takes a writer (once for each withdrawal and each held approval): after a stop it is handed none, so a held approval keeps its hold and a withdrawal waits for the next pass. Starting while another PRowlet holds the lock, a configuration
problem or a state database that cannot be opened print the lines in the table above and exit 0 or 1 without looping.

| Line | What it means | Exit |
| --- | --- | --- |
| `prowlet: watching; Ctrl-C stops it` | the loop started | none (it keeps running) |
| `pass failed: <GitHub sentence>` | a watch pass failed; the loop waits its back-off and tries again | none |
| `pass: found: 1 queued; review: ...` | a review ran (the same lines as `run --once`) | none |
| `...; no review: GitHub had an error; the job stays queued` | claiming failed on GitHub's side; claims wait for the back-off | none |
| `...; no review: GitHub had an error; the job is now failed` | the same, and it was the job's third counted attempt, so it ends `failed` (`prowlet review` revives it) | none |
| `prowlet: usage: prowlet start [--dry]` | an argument it does not take | 2 |

### remember `<owner/repo> "<fact>"` and memory `<owner/repo> | remove <id>`

The owner's own notes about a repository, kept as plain files in `<state folder>/profile/` on this Mac. `remember`
adds one (the repository must be on the allow-list; one line, up to 500 characters), `memory acme/api` lists a
repository's notes with their ids, when each was written, where it came from and when it was last given to a review
(`never` before the first one; `unknown` when the state database cannot be read), and `memory remove <id>` takes one out,
leaving a line with its text in `profile/log.md`. They read `config.toml` (`remember` only) and the notes folder; `memory
<owner/repo>` also opens the state database read-only for the last-used times. `remember`, `memory remove` and
`dismiss-finding --remember` also leave one `prowlet log` row (the note's id and the repository, never its text),
written best effort after the note itself and only into a state database that already exists (none is created for it).
A review in which a note set a finding aside may approve only when the repository sets `note_aside_holds_approval = false`; by default the owner is told the pull request needs him once the note is all that is left, including when a held approval is settled after the checks pass. They take no lock and call neither GitHub nor `claude`. The file format, the limits and every refusal are in
[core/README.md](core/README.md#prowlet-remember-and-prowlet-memory-command-memoryts-memorystorets).

```text
$ prowlet remember acme/api "SQL migrations are applied by hand before the code deploys"
noted m-3f9a1c20 for acme/api; the next review of a pull request in it is told about it
$ prowlet memory acme/api
acme/api: 1 note
m-3f9a1c20  SQL migrations are applied by hand before the code deploys
    written 2026-12-11T18:02:11Z · from remember · last used 2026-12-12T09:30:00Z (3 reviews)
$ prowlet memory remove m-3f9a1c20
removed m-3f9a1c20 from acme/api; profile/log.md keeps a line with its text
```

### The circuit breaker

A job that fails for an ordinary engine reason (a timeout, `claude` exiting with an error, an answer that is not a review)
counts one of its three attempts, and the third marks it `failed`. The same failure across different pull requests means
something shared is wrong (Claude signed out, a changed output shape, a limit wording PRowlet does not know yet), and
left alone it would turn the whole queue into `failed` jobs. So the failures are also counted across jobs:

```text
 ordinary failure ─► streak + 1 ─┬─ fewer than 3, or every one from the same job ─► nothing more
                                 └─ 3 or more, from at least two jobs ─► trips
 trip: the job goes back to queued and today's count is taken back (an attempt from its third give-back in a row when the run used the Claude seat, see below); reviews are held
       15 min, then 30 min, then 60 min (the cap) for each trip in a row; the history gets one
       `reviews keep failing across pull requests: paused until ...` row for the episode
 after a trip the streak stays one short, so the first failure after the hold trips again with the longer wait
 a review that works ─► the streak, the trips and the condition are all cleared
```

Three is the same number as a job's own attempts, so one bad pull request ends as `failed` by its own attempts before
the breaker acts, and two bad pull requests in a row plus one more failure do not. Usage limits (the queue pause takes
them), stops and a pull request that moved neither count nor clear it. While it holds, `run --once` and `start` say `no
review: paused until <time>: reviews keep failing for the same kind of reason`, and `prowlet status` shows the
`condition` row. A stored hold is never read as ending more than 60 minutes from now, and the shorter end is written back, so a clock set back cannot stretch a hold. `prowlet status` may write that shorter hold back to the state database when a stored hold is more than an hour ahead (a clock set back). The streak has no time window: failures from different jobs on different days with no success between them add up. The
queue is ordered `last_failed_at IS NOT NULL, last_failed_at, promoted DESC, created_at, id`: a job that never failed goes
first (the owner's `prowlet review` requests ahead of the rest of those), and a job that just failed, or that the breaker
gave back, goes behind every job that has not, owner-asked or not, and the failed ones queue by who failed longest ago:
promotion only ranks jobs that never failed (it breaks a tie between two that failed at the same instant), so a promoted job
that keeps failing cannot hold the queue or starve a healthy job that failed once. A job whose claim GitHub could not answer, or whose review ended with the pull request moved, is stamped the same way (no attempt counted), and a steady stream of new jobs keeps old failed jobs waiting, since never-failed jobs always come first. Asking again with `prowlet review` on a `failed` job, or on a `queued` one that failed before, clears that stamp, so it goes back among the jobs that never failed, ahead of the ones nobody asked for.
A shared fault therefore fails each job once before it trips instead of spending one job's three attempts, and one bad pull
request rotates behind healthy ones, whose successes clear the streak, until its own three attempts end it.
A give-back counts an attempt in two cases. From the job's second give-back in a row (no success of that job between) when
some review of any job has worked since the job's `last_failed_at` (its last failure, give-back, unanswered claim or moved review): a success elsewhere shows the fault is this job's, not
shared. And from its third give-back in a row when the failed run used the owner's Claude seat, whatever else happened: a failure that can only come after the model ran (a timeout, cut output, output that is not JSON or not findings, a forbidden tool, the spending cap) or that reported a cost, counting the passes before it. A job given back twice and still failing in a way that costs money is not made well by waiting, and without this rule a pull request whose review fails the same way each time would be retried about once an hour for ever, spending the seat on every retry. The first give-back, the second while nothing has worked anywhere, and any give-back whose run cost nothing count none. A job
whose attempts reach three ends `failed`, with the history row `review failed, given up after 3 tries: ...`; a job that keeps failing at a cost ends after about five runs (holds of 15, 30, 60 and 60 minutes). A shared outage that costs nothing (Claude
signed out overnight, the API down) therefore fails no job however long it lasts: reviews stay held at the 60-minute cap, every job stays queued with the
attempt it already had, `prowlet status` shows the condition, and when the fault clears the queue is reviewed. A shared fault that does spend (a changed output shape that makes every answer not JSON) fails each waiting job after about five runs, each with its `failed` notice, and `prowlet review` puts one back; that is intended, because each retry would cost.
Known limits: a first pass that crashes after billed turns and leaves no result line counts nothing, because PRowlet cannot tell what it spent; a lens that times out while the API hangs counts although it cost little; and a failure that costs nothing but is specific to one pull request (a refused checkout) is still retried every hold at no cost to the seat.
A single failing job is not a shared fault: the breaker needs failures from two jobs, so a lone job ends `failed` by its own
three attempts. A lone job that is already held by a trip (its partner left the queue) is retried after each hold and, when its failures cost the seat, ends `failed` from its third give-back; when they cost nothing it spends no attempt until a review of some job works or the owner asks again with `prowlet review`. A review that works clears the give-back count of the job it finished.

Other behaviour of the shared review step, for both commands:

- A crashed review (the process died mid-review; found `reviewing` at boot) does not count against the day's cap: the count
  is given back, on the local day the review was claimed. A crash between the claim and the count gives back a count that was
  never made, which can cost another review of that day its count (never below 0).
- A usage-limit pause is obeyed for at most 8 days from the time it was recorded and at most 8 days from now.
- The wait after a stated reset ends the reset plus a random 1 to 3 minutes, and the first review after it is preceded by
  one small `claude -p` check (the reviews' own model, `Reply with the single word: ok`, 60 seconds). `rate_limit_event`
  fields are not used: they are not recorded anywhere yet. An unrecognised failure is kept in one entry and the newest recognised limit's raw text in another, both shown by `prowlet log --failure`.
- A 5xx while claiming a job counts as an attempt only when at least 15 minutes have passed since the last one that counted, for any job, and a claim
  has finished with every one of its GitHub reads working since (or none has counted yet). A claim read is the pull request and the repository's default branch; a claim counts as having worked when every read it made answered: both for a claim that reaches the review, the pull request alone for one that ends in a dropped, renamed or moved job (a job dropped because its repository left the allow-list makes no read and marks nothing),
  so a 5xx on the default branch alone does not mark GitHub as answering: a GitHub outage counts once and then not again until a whole claim works, and one outage cannot fail any job. A single pull request that GitHub keeps failing while other claims work still counts every 15 minutes and ends `failed` after its attempts,
  and the stored final reason is `GitHub kept answering with an error when it was read`, never a message ending "will try again". A stored time more than 15 minutes in the future (a clock set back) counts as no 5xx having been counted. A job a claim could not read, whether or not the failure counted, goes behind the other queued jobs, so a pull request whose read keeps failing never holds the queue.
- A review that ends with the pull request moved counts no attempt, puts the job behind the other queued jobs, and the loop then sleeps until the next poll, so a pull request that keeps moving is tried about once per poll and the rest of the queue goes first.
- If GitHub's search keeps failing (a 5xx or a network error on the search alone), every pass ends `pass failed: ...` and, like any failed pass, starts no review until search answers again; the pass still records and queues what the notifications found, so nothing is lost, and the next search that works finds what it would have.
- If the repository was renamed or transferred after the job was queued (GitHub now reports the pull request under another
  name), the claim retires the job under the old name and the next pass queues the pull request under the new one, so one
  head is never reviewed twice. The pull request is identified by its repository name, not GitHub's repository id (the
  facts PRowlet reads do not carry the id): a different repository created later under the old name is told apart only by
  the head commit not matching.

Switched on in code, opt-in for each repository: approving (see "Publishing a review" and "The approval gates" in [core/README.md](core/README.md)). `APPROVAL_ENABLED` is true in the program, a repository approves only with its exact `approve = true` and `publish = "post"` entry, and the owner's `prowlet approvals off` stops every new approval at once.

### init `[--yes] [--webhook <url>|-] [--no-service] [--repos <list>]`

Sets PRowlet up once and leaves it running in the background. The code is `core/command-init.ts`; the checks are
`core/init-checks.ts`, the text of the file `core/init-config.ts`, the repository suggestions `core/init-suggest.ts`, the
service `core/service.ts`, the recorded repository ids `core/init-pins.ts`.

```text
 flags ─► root? ─► config on disk (missing | valid | invalid) ─► checks: git, gh signed in with `repo`, claude signed in
                                                                   any failure: exit 1, nothing written
   ▼
 questions, only at a terminal and never with --yes:  repositories (with suggestions) · webhook (after saying what a webhook gets)
   ▼
 config.toml: new (0600, in a 0700 folder) · or the old one, edited only as agreed
   ▼
 "What leaves this machine, the same for every repository": code to Anthropic through your own `claude`,
 titles and summaries to your webhook (or "no webhook is set"), the transcript `claude` keeps for its
 `cleanupPeriodDays` (30 days by default), and that reviews do not wait for your own Claude sessions
   ▼
 background service? ─ --no-service · no manager (CI=true, container, Windows, Linux without systemd) · an "n"
   │                   · not at a terminal without --yes ─► skipped, exit 0
   ▼ install ─► wait for the first watch pass ─► running, exit 0 · not running or not installed, exit 3
```

`gh` is asked `gh auth status --hostname github.com` and `claude` is asked `claude auth status`; only their exit codes and
a few fixed facts are read (the `Token scopes:` line must list `repo` when it is there; the login name and the e-mail
address are shown only when they pass a strict shape check). No token is requested, and none is ever printed or stored.

**Repository suggestions.** The question `Repositories to review` is asked only at a terminal, without `--yes` and
`--repos`, and only when there is no config yet. Just before asking, init reads GitHub with the same login and
read-only port the watcher uses (after the sign-in checks have passed, and after the token source is pinned to the account
init is about to pin, so `@me` is that account and not whichever `gh` has active), twice, the first page of each (at most 100
results):

- pull requests that ask for your review now: `is:pr is:open archived:false review-requested:@me`;
- pull requests you have reviewed, at any time, that were updated in the last 30 days:
  `is:pr reviewed-by:@me updated:>=<date>`, the date being the day 30 days before the program's clock, as `YYYY-MM-DD`
  (UTC).

The two queries carry only `@me` and that date: nothing from any repository or from your config is sent. Distinct pull
requests are counted per repository over both results (a pull request found by both searches counts once; names are
compared in lower case and shown in lower case, as PRowlet keeps them), ranked by count with the most first and then by
name, and the first 10 repositories are listed. If one search fails and the other succeeds, the list comes from the one
that succeeded:

```text
Recent review requests came from:
  1. acme/api (7)
  2. acme/web (3)
Repositories to review (comma-separated owner/name, owner/* or links; Enter = all of these): 
```

An empty answer (or only spaces) takes every listed repository; anything typed replaces them and is read exactly as
`--repos` is (`owner/name` or `owner/*`, a malformed list is exit 2, an empty answer with nothing listed is exit 2). No
wildcard is suggested. When nothing is listed, the question is the plain one, without `Enter = all of these`. What each
outcome of the read shows:

| What happened | What a person sees |
| --- | --- |
| one search fails (a GitHub error, a refusal, a rate limit, no network, or an answer that is not a search result) and the other succeeds | the list from the search that succeeded |
| both searches fail (same causes, or no sign-in) | `Could not read recent review requests; type the list.` then the plain question |
| either search still running after 5 seconds (the read is abandoned, even if the other had answered) | the same line, then the plain question |
| the searches that succeeded found no pull requests | nothing extra: the plain question |

An abandoned read stops its GitHub requests. The one thing it cannot stop is a `gh auth token` fetch already under
way for the sign-in: that child process is asked to end at its own 15 second timeout, counted from when the read
began, and killed 10 seconds later if it has not ended, so it normally outlives the abandoned read by at most 10
seconds. Init's next question does not wait for it; if init finishes first, the process exits only once that fetch has
ended, with the same exit code.

The suggestions never change the exit code, and nothing about them is stored: the list you choose goes into
`config.toml` as any other. `--yes`, `--repos`, a run not at a terminal, and a config that already exists make no
read at all.

| How it ends | Exit | What a person sees |
| --- | --- | --- |
| configured and running | 0 | `PRowlet is running; its first check is done` |
| configured, the background skipped | 0 | `Configured. Not running in the background: <why>.` then the command to use: `--no-service was given`, `CI=true: a CI runner is thrown away after the job`, ``this is a container; the container's own restart policy is the service``, `Windows has no service support yet; use WSL with systemd, or Docker`, ``this Linux has no systemd; use cron with `prowlet run --once`, or Docker``, `you chose not to`, or `not at a terminal, and --yes was not given` |
| gh names no usable account, nothing written | 1 | ``prowlet: `gh` names no GitHub account PRowlet can use (it is signed in only through a token in the environment, is too old to list its accounts, or answered in a form PRowlet does not recognise); run `gh auth login` and try again`` then `prowlet: nothing was written` |
| a check failed, nothing written | 1 | one stderr line per failed check, then `prowlet: nothing was written`: ``GitHub: `gh` was not found; install it (https://cli.github.com), then run `gh auth login` ``, ``GitHub: not signed in; run `gh auth login` ``, ``GitHub: the token has no `repo` scope; run `gh auth refresh --scopes repo` ``, ``Claude: `claude` was not found; install Claude Code, then run `claude auth login` ``, ``Claude: not signed in; run `claude auth login` ``, ``git: `git` was not found; install it`` |
| the existing config does not read | 1 | its problems, one per line, then `prowlet: fix the file, or move it aside, then run init again` |
| the config could not be read, written, or edited safely | 1 | `prowlet: <path> could not be read` / `... could not be written (<code>)` / `... could not be edited safely; change it by hand` |
| a usage error | 2 | ``prowlet: usage: prowlet init [--yes] [--webhook <url>\|-] [--no-service] [--repos <list>]`` (an unknown flag, a flag without its value); `prowlet: --repos must be a comma-separated list of owner/name or owner/* entries, or repository links or SSH remotes`; `prowlet: PRowlet reviews pull requests on github.com only` (a repository on another host); `prowlet: that is a pull request link; give the repository instead, as owner/repo`; `prowlet: --webhook <what is wrong>` / `prowlet: --webhook - <what is wrong>` / `prowlet: PROWLET_WEBHOOK <what is wrong>` (never the address); `prowlet: --webhook - needs the address as one line on standard input`; ``prowlet: init needs the repositories to watch: pass --repos "owner/name,owner/*" (repository links and SSH remotes work too)`` (no config yet and `--yes` or no terminal, or a blank answer); `prowlet: run as yourself, not as root: ...` |
| configured, but the background failed | 3 | ``configured ✔, background ✗: <reason>. Fix it, then run `prowlet service install`.`` then `The service's output goes to <log path>`. The reason is one of the service reasons below, `installed but not running yet (check <log path>)` when no sign of life showed within the wait, or `its first check failed (<the fixed reason>); PRowlet keeps retrying. Check `prowlet status` and <log path>` when the first watch pass failed (when the reason is the network, the machine may simply be offline at login: the service keeps retrying, so this is not broken setup, and a later `prowlet status` shows the check passing) |
| configured, a PRowlet is running in the foreground | 0 | `Another PRowlet is running in the foreground (process <n>); the background service starts by itself when it stops.` The service is installed; it exits 75 while the foreground one holds the lock and is restarted every 30 s until the lock is free |

The webhook has three ways in, and the address is never echoed by any of them:

- `--webhook -` reads the address as one line from standard input (`printf '%s\n' "$URL" | prowlet init --webhook - ...`).
- The `PROWLET_WEBHOOK` environment variable, used when there is no `--webhook` flag (an empty value counts as not set).
- `--webhook <url>` still works, but the address then sits in the process's arguments: anything that logs command lines
  (process lists, audit tools) and the shell's history can see it. `init` says so in one line on standard error, without
  repeating the address. Prefer the other two. `--webhook ""` means none.

The flag wins over the variable. A bad address from any source is exit 2 naming the source (`--webhook`, `--webhook -`
or `PROWLET_WEBHOOK`), never the address; standard input that ends with no line is exit 2. At a terminal with none of them, and only for a new config, it asks
`Webhook address (blank = none): ` after saying what is sent; a bad answer is asked again, three times, then exit 2.
The address must be an `https://` address (`http://` only for 127.0.0.1 and `localhost`), never GitHub.

`--repos` takes comma-separated entries, each `owner/name`, `owner/*`, or a repository as pasted: `https://github.com/owner/name` (also `.git`, `/tree/...`, `/pulls`), `github.com/owner/name`, `git@github.com:owner/name.git` or `ssh://git@github.com/owner/name.git` (lower-cased, repeats dropped). A pull request link in the list is refused with `prowlet: that is a pull request link; give the repository instead, as owner/repo`, exit 2. A new config is
written with `[watch] allow = "list"`, `[schedule] wait_for_interactive = false`, `[notify] macos = true` on a Mac
(false elsewhere) and `webhook`, `[github] account = "<login>"` (always written: the account `gh` has active, from `gh auth status`, the
block marked `Active account: true`, else the only one listed; when `gh` is signed in only through `GH_TOKEN` or
`GITHUB_TOKEN`, is too old to list its accounts, or names a login that is not a GitHub login, `init` stops with
``prowlet: `gh` names no GitHub account PRowlet can use (it is signed in only through a token in the environment, is too old to list its accounts, or answered in a form PRowlet does not recognise); run `gh auth login` and try again`` and
`prowlet: nothing was written`, exit 1), and one empty `[repos."..."]` table per entry (so a repository is reviewed with the
defaults: team requests count, approval off). At a terminal, with no `--yes`, no `--repos` and no config yet, it first lists the repositories behind
recent review requests ("Repository suggestions" above) and asks which to review; otherwise it makes no suggestion read.

After the account line, `init` looks at the repository ids PRowlet recorded (the state database; none, or no state yet, means nothing to do). An id that cannot be read says nothing about which repository it was for, so only the owner's own answer at a terminal records one again. Ids of repositories the configuration no longer watches are named in one line and not read. For each watched repository `init` asks GitHub for the name (`GET /repos/<owner>/<name>`, redirects not followed), at most 8 seconds per read and 30 seconds in all; a read that fails, is refused, is rate limited or answers with something else than a repository is named in the line `Could not check N recorded repository ids against GitHub (...)` when the recorded id reads fine, and has its own line, with the reason, when it does not. Every read comes first and the questions come after, so the time you take over a question never counts against the 30 seconds.

```text
 recorded id reads fine ─► GitHub's full name is the pinned name and its id differs ─► ``<repo>: the repository id PRowlet recorded (<old>) is not the id GitHub gives this name now (<new>). PRowlet changed nothing and does not approve there.`` (never changed); same id, a redirect, nothing there or another name ─► nothing said
 recorded id cannot be read (not 1 to 20 digits):
     GitHub redirects the name, shows nothing there, or answers with another full name (compared without case) ─► said, nothing changed
     any record of PRowlet's own for the name (the repository ids on its finished reviews' outcomes and on its approval holds) carries an id other than GitHub's ─► refused, nothing changed, nothing asked
     otherwise it shows
         <repo>: PRowlet cannot read the GitHub id it recorded for this repository, so it posts and approves nothing there.
           GitHub names it <full name> (<https://github.com/...>), id <id>, created <date>.
           PRowlet's records of its own approvals for this name carry the same id.   |   No record of an approval PRowlet made for this name confirms it. Check the creation date: a repository deleted and made again under this name has a new id and a recent creation date, and recording this id lets PRowlet approve there.
     at a terminal, without --yes ─► ``Is this the repository you approved for? Record id <id> for <repo>? [y/N] ``; only y or yes records it (``Recorded id <id> for <repo>.``), anything else ``Left <repo> as it was.``
     with --yes, or without a terminal ─► ``  Left it as it was. Recording an id needs your own answer at a terminal: run `prowlet init` there, without --yes.``
```

Only approval holds and outcomes that are approvals confirm an id: they were written after the pin gate passed. Every other outcome (a posted Comment, a needs-you item, a draft) stores the id GitHub gave at the time whatever the pin said, so while a pin is unreadable those rows only repeat GitHub's answer; they still refuse when one differs, and never confirm. Recording goes through one store call that refuses an id that reads fine (a readable id that appears between the read and the write is left, and a pin removed in between is reported as removed; `init` says so). The address and the date are shown only when they look like a GitHub address and a date. Nothing in this step can fail `init` or change its exit code: a state file that cannot be opened ends the step silently, and any other trouble (no GitHub, a terminal that cannot be asked) is one line saying the ids could not be checked. There is no setting for it. Known limits: a re-recorded pin shows only as a new recorded time (the history keeps no row of it); the creation date and the records are evidence for the owner to weigh, not proof.

After the config step `init` always says which account PRowlet acts as: ``GitHub account: PRowlet acts as @<login>, even if you switch accounts in gh.`` Running `init` again on a config with no account (a file written by an older beta; it reads here, and nowhere else), or an account other than the active one (after a `gh auth switch`), lists `GitHub account: none -> @<login>` (or `@<old> -> @<login>`) among the changes, and applies it only on `--yes` or a yes at the terminal. A change of account declined that way leaves the file as it was and exits 0; an older file with no account that is left that way ends with ``prowlet: <path> still does not say which GitHub account PRowlet acts as, so PRowlet will not run; run `prowlet init --yes` to set it to @<login>`` and exit 1, with no service installed.

Running `init` again never overwrites silently. With neither `--repos` nor `--webhook` it prints `Kept <path>; nothing to
change.` With them it lists what would change (`allow-list: a, b -> c`, `webhook: none -> set`; never the address) and
applies it only with `--yes` or a `y` at `Apply these changes? [y/N] `; otherwise `Left it as it was. To apply the
changes, run init again with --yes.` An applied change edits those lines only: comments, `[skip]`, `[schedule]` and the
settings of a repository that stays are kept; the result is read back with the strict reader and refused when it would not
read. `--repos` replaces the allow-list (repository tables not listed are removed) and sets `allow = "list"`. Then the
background step runs again: a live service is restarted when init wrote or changed config.toml, or when the PRowlet that started it
(version, node or command file, recorded in the state database when `start` begins) is not the one running init; otherwise a
service whose file is already exactly right and loaded is left alone. `start` also reads config.toml again at the start of every
turn, so an allow-list change reaches a running service within one poll even without a restart. A big review is one turn:
while it runs, a changed file starts no review in its gaps, and the change is applied once it is over. A file that no longer reads
keeps the last good settings, adds one history row (`config.toml no longer reads: ...`) and is reported by `prowlet status`
(which refuses an invalid file and prints what is wrong with it) until it is fixed. A file that goes missing
(moved aside, as `init` itself advises) is treated the same way, with the row `config.toml is gone: ...`, so the queued jobs are not
dropped as not on the allow-list. So is one that lost its `[github] account` (it no longer reads: PRowlet never runs unpinned). A service
started with no file, or one without the account, does not start: the command refuses before opening the database.

### restart

`prowlet restart` restarts a live installed service of any version: after `npm i -g`, after a change to `config.toml`, or to
give the window a new token. It never sets up a service from nothing. When the startup file differs from the one this
PRowlet would write (a new setting such as `ExitTimeOut`, another node or `prowlet` path) it rewrites it first (on a Mac only from a screen session; elsewhere it restarts the service as it is and says to run `prowlet restart` at the screen); otherwise it
writes nothing. Like `service install`, that comparison builds the file from the shell it runs in: the folders of `claude`,
`gh` and `git` on its `PATH`, and `USER`, `LOGNAME`, `GH_CONFIG_DIR`, `XDG_CONFIG_HOME`, `CLAUDE_CONFIG_DIR` and `PROWLET_HOME` as that
shell has them. When a tool is not found there, the file is left as it is, the service is restarted on it, and one line says the
startup file could not be refreshed and that `prowlet service install` does it once the tool is on `PATH`. `restartService`
(`core/service.ts`) uses the same `restartLaunchd` and `restartSystemd` as `install`; systemd's restart is given 210 s, longer
than its 90 s stop wait. The wait for the new process is the heartbeat wait alone, after the foreground check made before the
restart.

```text
 prowlet restart ─ no manager (CI, container, no systemd) ─► stderr: why                                                       exit 1
                 ─ no startup file of PRowlet's ─► stderr: no background service is installed; `prowlet service install` sets it up   exit 1
                 ─ file there, manager says not running ─► stderr: the background service is installed but not running; `prowlet service install` loads it   exit 1
                 ─ a foreground `prowlet start` holds the lock (not the service's own pid) ─► stdout: Another PRowlet is running in the foreground (process <n>); ... Nothing was restarted.   exit 0
                 ─ the file is what this PRowlet writes (or a tool was not found: `... The startup file could not be refreshed (<why>); ...`)
                       macOS: `launchctl kill SIGTERM gui/<uid>/dev.prowlet.service` (launchd starts it again), or a plain `launchctl kickstart` with no process
                       Linux: `systemctl --user restart prowlet.service`
                   ─► `Restarted the background service (<file>)`
                 ─ the file differs
                       Linux: `service install`'s steps (daemon-reload, enable --now, restart) ─► `Updated the startup file and restarted ...`
                       macOS without a screen session (`launchctl managername` is not exactly `Aqua`, or fails, or SSH_CONNECTION / SSH_TTY is set:
                             SSH, cron, `sudo -u`, a launchd job): no bootout and the file is not written; the loaded job gets `launchctl kill SIGTERM`
                             ─► `Restarted ... as it was. The startup file has changed, so run `prowlet restart` at the screen (not over SSH or from a script) to load it`
                             (the restart at the screen sees the difference and reloads)
                       macOS in a screen session: `launchctl bootout`, write the file, `launchctl bootstrap`
                             ─► `Updated the startup file and restarted ...`
                             after bootout it waits (every 500 ms, up to 30 s) until `launchctl print` says the job is not found (exit 113; a print that fails any other way counts as still loaded), because launchd can still be tearing it down and refuses a bootstrap beside it with exit 5
                             ─ bootout did not stop it, or the job is still listed after 30 s ─► stderr: the running service did not stop (<why>); ... Run `prowlet service install` in a minute   exit 1 (nothing is bootstrapped)
                             ─ bootstrap refused with exit 5 ─► pauses 500 ms, waits the same way until the job is gone and bootstraps once more
                             ─ bootstrap refused (after that retry) ─► the previous file is written back and bootstrapped (with the same one retry after exit 5):
                                   ok     ─► stderr: <refusal>. The new startup file was not loaded; the previous one is back in place and the service is running as before. ...   exit 1
                                   write failed ─► stderr: <refusal>. The service is not loaded and the previous startup file could not be put back: run `prowlet service install`   exit 1
                                   failed ─► stderr: <refusal>. The service is not loaded (<why>): run `prowlet service install`, or sign out and in at the screen   exit 1
                 ─► then the heartbeat wait:  `PRowlet is running; its first check is done` | `... it is busy with a review`   exit 0
                                              | `its first check failed (<why>); PRowlet keeps retrying. Check `prowlet status` and <log>`   exit 1
                                              | `restarted, but it has not finished a check or claimed a review yet; check `prowlet status` and <log>`   exit 1
```

An unreadable startup file is `prowlet: <file> could not be read (<code>)`, and one that cannot be written is `<file> could
not be written (<code>)`; a startup file PRowlet did not write counts as no service. A refused restart is ``prowlet: `launchctl kill SIGTERM` failed (exit 1: <first line>)`` (or
`kickstart`, `systemctl --user restart`), exit 1. An argument is a usage error: `prowlet: usage: prowlet restart`, exit 2.

### service install | remove

`service install` puts the background service in place, or repairs it (Node moved, PRowlet updated): it writes the startup
file when it differs and loads it, restarts a live service that a different PRowlet started (an update at the same path: the
recorded version, node or command file differ, or nothing was recorded), then looks for the first sign of life like `init` does
(below). On Linux it then reads `loginctl show-user <user> --property=Linger --value`; when that is not `yes` it prints ``It stops
when you log out; to keep it running: `loginctl enable-linger <user>` `` (exit stays 0; PRowlet never runs `enable-linger`). `service remove` stops it and
deletes the startup file; the settings and history stay. Both can be repeated.

```text
 macOS  ~/Library/LaunchAgents/dev.prowlet.service.plist
          install: launchctl bootstrap gui/<uid> <file>   (a loaded one is booted out first when the file changed, and the bootstrap waits until the old job is gone;
                   an unchanged one started by another PRowlet gets `launchctl kill SIGTERM gui/<uid>/dev.prowlet.service`,
                   and launchd starts it again by itself; with no running process, a plain `launchctl kickstart gui/<uid>/dev.prowlet.service`)
          remove:  launchctl bootout gui/<uid>/dev.prowlet.service
 Linux  ~/.config/systemd/user/prowlet.service
          install: systemctl --user daemon-reload; systemctl --user enable --now prowlet.service
                   (a running one is restarted when the file changed, when init changed the config, or when another
                   PRowlet started it: `systemctl --user restart prowlet.service`)
          remove:  systemctl --user disable --now prowlet.service (whenever the unit is active, restarting or enabled);
                   the file is deleted
```

The file runs `<absolute node> <absolute prowlet.mjs> start` with `HOME`, `PROWLET_HOME` (only when set), the user name
(`USER` and `LOGNAME`, when set to a name with no whitespace, slash, colon or control character, else the account's own
name), and the
configuration-location variables that were set when `init` ran its checks: `GH_CONFIG_DIR`, `XDG_CONFIG_HOME` and
`CLAUDE_CONFIG_DIR` (absolute paths only). Those are exactly what the checks were given too, so "signed in" means signed
in for the service. The user name matters on a Mac: Claude Code looks up a subscription login in the Keychain under it,
so `claude auth status` without `USER` reports no login even when Claude Code is signed in (measured: `PATH` and `HOME`
alone give `loggedIn: false`; adding `USER` gives `true`). A token (`GH_TOKEN`, `GITHUB_TOKEN`) is never written into the file. `PATH` is the folders of the
exact `claude`, `gh` and `git` the checks found (in the order the owner's own `PATH` lists them, so each name resolves to
the same program), then Node's folder, then `/usr/bin:/bin:/usr/sbin:/sbin`. The checks run with that same `PATH`. Node is
named by a stable path when there is one: a Homebrew formula's own `<prefix>/opt/<formula>/bin/node` link in place of the
versioned `Cellar/<formula>/<version>/bin/node` path (not the prefix's `bin/node`, which belongs to whichever formula was linked
last, so `node@22` installed beside `node` would run the other major). Without that link a Node upgrade needs
`prowlet service install` again. Its output goes to `<state folder>/prowlet.log`, which `start` keeps from growing without end: when the loop first turns
and then at most once a day it cuts the log down if it is over 5 MB (the newest 1 MB, from a whole line, goes to
`prowlet.log.1`, and `prowlet.log` is emptied in place; see `src/ports/README.md`, "logBound.ts"). Right after a cut the two files hold
about 6 MB at most; between looks the log grows by whatever the service prints in up to a day, so it can pass 5 MB by that much. A failure to cut it is printed once and never stops the service.

A restart of a live service on macOS sends SIGTERM (`launchctl kill SIGTERM`) and lets launchd start it again: `kickstart -k`
does not document its signal, and a kill the handler never sees would leave the review's `claude` running while the job is
claimed again. `prowlet start` answers SIGTERM by aborting the review in flight (the engine ends its whole `claude` process
group), putting the job back with no attempt counted and exiting 143; the agent file's `ExitTimeOut` is 180 seconds, the most launchd waits between SIGTERM and SIGKILL (its default is 20; an idle service exits at once), so a publish attempt that has begun can finish: an approval can make three writes (the post, its retry without inline comments, the draft for a failed approval), 45 s each at their limits (the token read 15 s and the request 30 s), 135 s, and 15 s covers the lock release and the review's own `claude` process group (10 s grace), 150 s in all, rounded up to 180; `prowlet service install` and `prowlet service remove` give `launchctl bootout` 210 s, and a reload does not `bootstrap` while the old service is still loaded: after the bootout it waits up to 30 s, looking every 500 ms, until launchd no longer lists the job (a job still listed then gives the did-not-stop sentence and run install again), and a bootstrap refused with exit 5 (launchd's answer while the old job is still going away) is tried once more after a pause of one poll and then the same wait, the rollback's included; `prowlet doctor` warns (`service.stop_wait`, fix `prowlet service install`) when the installed agent file has no `ExitTimeOut` of at least that; `prowlet service install` and `prowlet init` rewrite and reload an installed file that lacks it, like any other change; the agent file's `KeepAlive` is `SuccessfulExit = false`,
so any non-zero exit, 143 included, is restarted (after `ThrottleInterval`, at most once in 30 s). Then the install waits for
a heartbeat after the restart as for any other change.

Restarts: both managers restart after any failed exit, at most once in 30 s (macOS `KeepAlive` on a failed exit and
`ThrottleInterval`; systemd `Restart=on-failure`, `RestartSec=30`, with `SuccessExitStatus=143` so a `systemctl stop` is
not recorded as a failure). `prowlet start` exits 75 when another PRowlet holds the lock, so a service that started while
a foreground `prowlet start` was running tries again every 30 s and takes over when that one stops. The price is one line
`PRowlet is already running (process <n>)` in the log per attempt (about one line every 30 s while a foreground instance
runs, roughly 260 KB a day), and no `ProcessType` is set, so reviews are not throttled
as a background job would be. systemd reads `$` and `%` in `ExecStart`, so `$` and `%` in a path are doubled there.

A startup file is PRowlet's only if its marker is exactly the whole second line of a plist
(`<!-- Written by prowlet service install; prowlet service remove deletes it. -->`, after the XML declaration) or the whole
first line of a unit (`# Written by prowlet service install; prowlet service remove deletes it.`). The sentence quoted or
copied anywhere else does not count. Anything else at that path is never replaced, loaded or deleted.

| Reason or sentence | When | Exit (`service`; in `init` it becomes exit 3) |
| --- | --- | --- |
| ``prowlet: <path> exists and PRowlet did not write it; move it aside, then run again`` | the file is someone else's | 1 |
| ``prowlet: `claude` and `gh` not found on PATH`` (any of the three) | a tool the service needs is missing | 1 |
| ``prowlet: `launchctl bootstrap` failed (exit 5); the agent file is in place at <path> but macOS did not load it; check that PRowlet is allowed under Login Items in System Settings, then run this again`` | launchctl refused the agent at a screen session: only its exit code is shown, never its own text | 1 |
| ``prowlet: `launchctl bootstrap` failed (exit 5); the agent file is in place at <path> and loads at your next login at the screen (a session over SSH has no screen to load it into)`` | the same refusal with `SSH_CONNECTION` or `SSH_TTY` set | 1 |
| ``prowlet: `systemctl --user enable --now` / `restart` / `launchctl kill SIGTERM` / `launchctl kickstart` failed (exit 1: <its first line>)`` | the manager refused; the first line of its complaint is shown, cleaned and cut at 160 characters | 1 |
| ``prowlet: the systemd user manager did not answer (...); run `loginctl enable-linger <user>`, sign in again, and retry`` | `daemon-reload` failed (no login session) | 1 |
| ``prowlet: <path> could not be read`` / ``could not be written (<code>)`` / ``could not be removed (<code>)`` | the file system refused | 1 |
| `prowlet: the service could not be stopped (<why>)` | `remove` could not unload it; the file stays | 1 |
| `prowlet: installed but not running yet (check <log path>)` | loaded, but no sign of life within the wait (90 s) | 1 |
| ``prowlet: its first check failed (<the fixed reason>); PRowlet keeps retrying. Check `prowlet status` and <log path>`` | the first watch pass after loading failed (a login or network problem); the reason is the watcher's own fixed sentence. Offline at login ends here too; the service keeps retrying | 1 |
| ``prowlet: loaded, but it has no running process (it may be restarting in a loop); check `prowlet status` and <log path>`` | the file was identical and loaded, but the manager reports no process for it (a crash loop) | 1 |
| ``prowlet: loaded, but its last check failed (<the fixed reason>); check ...`` / ``loaded, but no recent successful pass; check ...`` | identical and loaded, with a process, but the last watch pass failed or none succeeded in the last 10 minutes and no review is under way | 1 |
| the reasons of the "skipped" row above (CI, container, Windows, no systemd) | no service manager here | 1 |
| ``prowlet: usage: prowlet service install|remove`` | no or another argument | 2 |
| `Already installed and loaded: <path>` / `Installed <path>` / `Loaded <path>` / `Restarted the background service (<path>)` / `Removed the background service (<path>); settings and history stay.` / `The background service is not installed.` | done | 0 |

Looking for life, in order: (1) a PRowlet in the foreground holds the lock (the lock file names a live process that is not
the service's own process id as the manager reports it): say so and stop looking, because that instance's passes say
nothing about the service. (2) The file was identical and the service already loaded: it is not waited for (a review can keep
the loop from recording a pass for many minutes), and "already running" is said only from evidence: the manager reports a
live process, and the state database shows a review claimed, or a successful watch pass in the last 10 minutes
(`PRowlet was already running in the background; its last check was 40 s ago; nothing changed`, exit 0). No process (a
crash-looping job is loaded and unchanged too), a failed last pass, or no pass in 10 minutes is not running: exit 1 with
the `loaded, but ...` sentence above. A pass that is merely not due yet reads the same; the sentence points at `prowlet
status` and the log, and running `service install` again a little later settles it. (3) Otherwise the state database
is opened and looked at every 2 s, for up to 90 s by the clock, for either a successful watch pass recorded after loading,
or a review claimed after loading (a `reviewing` job), either of which is life; a watch pass that failed after loading ends
the wait with `its first check failed`. When the service was already loaded and a foreground PRowlet is asked about, the
service's own pid is read with `launchctl print` (the `pid =` line) or `systemctl --user show --property=MainPID`. A Mac reached only
over SSH, with nobody logged in at the screen, may refuse `launchctl bootstrap gui/<uid>`; with `SSH_CONNECTION` or `SSH_TTY`
set the sentence gives launchctl's exit code and then says "the agent file is in place and loads at your next login at the
screen"; without them (a refusal for another cause, such as the agent turned off in Login Items or an invalid file) it gives the exit
code and says macOS did not load it, promising nothing. launchctl's own text is never shown for a bootstrap. The configuration is
kept. A review row counts as life only when it was claimed within the review time limit (374 minutes: a first clone, 30, and the
fetch of the pull request and of its base, 10 each, which is 50 for the checkout, then the panel's longest run: the trace 20, four lens passes of 15 minutes (60),
the top-up's sixteen passes of 5 (80), the follow-up check and the verifier with a second try each (10 each, 40), the cross-examination 10, the tie-break 10, the two passes asked again (15 each) and the reading pass's two tries of 2, then a second reading before an approval (the trace 20 again, with its cross-examination and tie-break, 10 each, and its verifier twice), plus 10 of margin, which the two local `git diff` calls (2 minutes each at their limit) and the GitHub reads (4 requests of 30 seconds, each tried again once, about 4 minutes) use 8 of; all read from the same
constants the checkout and the panel use); an older `reviewing` row is a crash leftover. A config that watches nothing records a pass
like any other, and init adds `It watches nothing yet: list repositories under [repos] in config.toml.`

### doctor `[--json]`

The check to run before going live and whenever something seems wrong. It starts no review and deletes nothing, and it
writes exactly one file of its own: the small `claude-version-seen` file (mode 0600) in the state folder, only when that
folder exists, which remembers the Claude Code version it last saw so that a change warns once. The state database is
opened read-only and `state.db` itself is never changed, migrated or created; but SQLite, when it reads a cleanly closed
WAL database, creates `state.db-shm` and `state.db-wal` beside it (with the database's mode) and leaves them there. It prints no token, no webhook address and no setting's
value. Paths in a fix are written `~/...` (single-quoted when they hold anything but plain path characters), so the user
name is not printed.

```text
 sign-ins ─ expiry ─ token scopes ─ the service ─ config.toml + state folder ─ shims ─ Claude settings ─ Claude Code ─ leftovers
    │                                   │                                                                    │
    gh auth status, claude auth status  launchctl print / systemctl show                      claude --version, --help
   (init's own checks, same sentences)  + the startup file read as text, + the state database's last pass
```

Each check ends `ok` (✔), `warn` (!) or `fail` (✘) with one sentence and, for a warning or failure, what to do (`->`). A
warning never fails the run. Programs started, always through the process port: `gh auth status --hostname github.com`,
`claude auth status`, `claude --version`, `claude --help`, `launchctl print` or `systemctl --user show|is-enabled` (the service's process id and state). Never a review.
The approval check is read-only: for each repository named with `approve = true` it reads the repository, its default branch's rules and its classic branch protection, plus the branch endpoint when classic protection cannot be read (three or four `GET`s, through the same read-only port as the watcher; how the rule is decided is in [core/README.md](core/README.md#the-pull-request-state-reader-prstatereaderts-prstatets-and-its-parsers)). It reads the repository's default branch, which can differ from the branch a pull request targets: it is advice to the owner, and an approval decision uses the pull request's own result from the reader, never this one. Its warnings never fail the run, and the sentences carry the repository name from `config.toml`, never text from GitHub.

The state database is probed once up front and read again by the service and version checks (a later failure is caught and reported as a warning). It is opened only when its file exists, and read-only (SQLite's read-only mode: no `chmod`, no WAL setting, no migration, so a newer doctor never changes a file an older running service owns). The one thing SQLite does on its own is create the shared-memory files `state.db-shm` and `state.db-wal` when the folder is writable; a service that has the database open already has them. `immutable=1` would avoid that but is unsafe while a service writes, so it is not used. An open that fails (a folder that is not writable, a lock) is reported as `Could not open the state database (<code>)`, where the code is `sqlite-<number>`, never a path.

| Check (`id`) | ok | warn | fail |
| --- | --- | --- | --- |
| `node.version` | `Node <x.y.z> is new enough (22.15.0 or newer is needed).` | | `Node <x.y.z> is too old: PRowlet needs 22.15.0 or newer.` -> Install a current Node, then run `prowlet doctor` again. |
| `platform` (only on Linux) | | `PRowlet is tested on macOS only; its Linux service file has never been run on a real machine.` -> use `prowlet run --once` from cron or a terminal if the service does not start | |
| `git` | `` `git` is installed.`` | | `` `git` was not found.`` -> Install it. |
| `signin.github` | `GitHub: signed in as @<login>.` | | `GitHub is signed in only through GH_TOKEN or GITHUB_TOKEN in this shell; PRowlet cannot use it.` (run `gh auth login`);  `GitHub: not signed in.` (run `gh auth login`); `` GitHub: `gh` was not found.``; ``GitHub: the token has no `repo` scope.`` (run `gh auth refresh --scopes repo`); ``GitHub: `gh` has no sign-in for @<login>.`` (the pinned account is not signed in to `gh`, whichever account is active; run `gh auth login` and sign in as that account); ``GitHub: the GitHub CLI (`gh`) is too old to pick an account (`gh auth token` has no `--user`).`` (`gh auth status` succeeded but printed no account block, as an old `gh` does with `Logged in to github.com as <login>`; upgrade it, then run `prowlet doctor`). The scopes and the expiry are those of the pinned account's own block of `gh auth status`; with no readable config the active account is checked |
| `signin.claude` | `Claude: signed in as <email>.` (the email only when it passes `init`'s shape check) | | `Claude: not signed in.` (run `claude auth login`); `` Claude: `claude` was not found.``; and for either sign-in, `<who>: the sign-in check did not answer within 20 s.` (run it again) |
| `signin.expiry` | `Neither sign-in reports that it expires.` | `The <GitHub and/or Claude> sign-in expires soon.` | `The <...> sign-in has expired.` |
| `token.scopes` | `The GitHub token's scopes: <list>.`; or that GitHub reported none (a fine-grained token) | one of `admin:org`, `workflow`, `delete_repo`, `write:packages`, `gist`: `The GitHub token carries broad scopes: <scope> (can <what it allows>); ... Its scopes: <list>.`; ``GitHub is signed in, but the token lacks the `repo` scope. Its scopes: <list>[; broad: ...].`` (a scopes line is parsed whenever there is one); or `The token's scopes were not checked: GitHub is not signed in.` (no scopes line and `gh` failed) | |
| `service.installed` | `The service's startup file is in place and is PRowlet's.` | `There is no background service on this machine: <why>.` (CI, a container, Windows, no systemd) | `The background service is not installed.`; `The service's startup file exists but PRowlet did not write it.` |
| `service.loaded` | `The service is loaded.` | | `The service is installed but not loaded.` |
| `service.paths` | `The service points at this node and this `prowlet`.` (the node counts when the file holds either the path running now or the stable Homebrew formula link `<prefix>/opt/<formula>/bin/node` that `service install` writes in its place) | | `The service points at a different node and/or the `prowlet` command than the one running now.`; `The service's startup file could not be read for its program paths.` |
| `service.path` | ``The service's PATH finds the same <the tools compared> as your shell.`` (a tool your own shell does not find is not compared; its own line fails) | ``Your shell's PATH finds none of `claude`, `gh` and `git`, so the service's PATH was not compared.`` | `The service's PATH finds <tools> differently from your shell.` |
| `service.heartbeat` | `The service finished a watch pass in the last 15 minutes.` (an idle pass counts); `The service is busy with a review.` (a review claimed no longer ago than both engine time limits plus the checkout; an older claim is not life) | `The service has not finished a watch pass yet.`; `There is no state database yet, so the last watch pass cannot be checked.`; `The last watch pass cannot be checked because the state database does not read.`; `The last watch pass cannot be checked because the state database is from a newer PRowlet.`; `Could not open the state database (<code>), so the last watch pass cannot be checked.` | `The last watch pass was more than 15 minutes ago.` (the fix says the service is not running, or the machine was asleep); `The service's last watch pass failed: <the watch failure sentence, as init and status say it>.` (a pass that ran but failed, such as a revoked token or a rate limit, is not healthy) |
| `service.stop_wait` (macOS only, and only when the startup file is PRowlet's) | no row is printed when the file gives launchd 180 seconds or more (`ExitTimeOut`) | `The service's startup file does not give macOS 180 seconds to finish a GitHub write when it stops the service, so a logout or restart can cut one short.` (fix `prowlet service install`) | |
| `service.version` (only when the service is loaded, has a process and recorded how it started) | `The running service was started by this PRowlet.` | `The service is running an older PRowlet than this one.` (its version, node or `prowlet` command path differs from this install's; the fix is `prowlet restart`, which also rewrites a startup file that differs from this install's; doctor never does) | |
| `state.database` (only when it applies) | | | `The state database does not read.` (an empty file, random bytes or a damaged file; fix: move `state.db` aside and run `prowlet start` to make a new one; no SQLite text is printed); `The state database was written by a newer PRowlet.` (fix: update PRowlet) |
| `config.mode` | `` `config.toml` is readable by you only.`` | | `` `config.toml` does not exist.``; `` `config.toml` is a link to something that is not there.``; `` `config.toml` can be read by other users, and it may hold the webhook address.`` (`chmod 600`; the mode checked is the link's target) |
| `config.link` (only when it applies) | | `` `config.toml` is a link to a file outside the state folder (<path>); the permissions of that file's folder decide who can reach it.`` | |
| `account.pinned` (only when `config.toml` reads; the id is a stable key in `--json`) | ``PRowlet acts as the GitHub account @<login>, even if you switch accounts in gh.`` | | |
| `review.model` (only when `config.toml` reads) | `The lenses, the cross-examination and the verifier run on your default Claude model (`review_model` is not set).` or `The lenses, the cross-examination and the verifier run on the model `<name>` (`review_model` in `config.toml`).` | | |
| `review.tiebreak` (only when `config.toml` reads) | one of: `The tie-break pass settles findings the lenses rated on both sides of the nit line, on the model `<name>` (`[review] tiebreak_model`). A finding it settles as a nit is posted as a nit and never approved. If your Claude plan cannot use that model, the split findings count at the higher severity they were given; `tiebreak_model = "review_model"` runs it on the lenses' model.`; the same with `on the same model as the lenses (`[review] tiebreak_model = "review_model"`)` and without the last sentence; `No tie-break pass runs (`[needs_you] lenses_disagree = "hold"`): a finding the lenses rate on both sides of the nit line counts at the higher severity it was given and never stops the review.` | | |
| `review.trace` (only when `config.toml` reads) | one of: `The trace pass is off (`[review] trace = false`): reviews start with the lenses.`; `The trace pass runs first, on the same model as the lenses (`[review] trace_model = "review_model"`).`; `The trace pass runs first, on the model `<name>` (`[review] trace_model`). If your Claude plan cannot use it, each review goes on without the trace and its line in `prowlet log` says so; `trace_model = "review_model"` runs it on the lenses' model.` | | |
| `review.effort` (only when `config.toml` reads) | `Reviews ask Claude for `<effort>` effort, the trace for `<trace_effort>` and the tie-break for `<tiebreak_effort>` (`[review] effort`, `trace_effort`, `tiebreak_effort`). <second reading> `CLAUDE_CODE_EFFORT_LEVEL` in the `env` block of your Claude settings overrides all of these, and a `maxEffortLevel` there, or in your organisation's settings, caps them.` `<second reading>` is "A review that would be approved reads the trace again at `<level>` first (`approval_trace_effort`)." or, with `trace = false`, "A review that would be approved runs the trace at `<level>` first (`approval_trace_effort`)." (either followed, with `review_budget_usd` set, by "An approval needs room in `review_budget_usd` ($X) for a second trace after the other passes" and, with a second trace on record, what the dearest cost), or "No second trace runs before an approval when the first one finished: `trace_effort` is already at or above `approval_trace_effort` (`<level>`)." | | |
| `config.read` | `` `config.toml` reads with the strict reader.`` | | `` `config.toml` could not be read (it is not a file, or it is too large).``; `` `config.toml` has problems.`` with one line per problem, as `init` prints them; a file with no `[github] account` has the one line `` config.toml does not say which GitHub account PRowlet acts as: run `prowlet init` `` (the sentence says to run `prowlet init`) |
| `approval.stale.<owner/name>` (one per repository with `approve = true` in `config.toml`; only when the file reads) | `<repo>: its default branch dismisses approvals on new commits.` | `<repo>: its default branch does not dismiss approvals on new commits; approval will need your acknowledgement for this repository.` (with the fix `To accept it, set accept_stale_approval = true in this repository's entry of config.toml.`; with `accept_stale_approval = true` in the entry the result is `ok` and says `accept_stale_approval = true accepts that, so approval is allowed there`); `<repo>: whether its default branch dismisses approvals on new commits could not be read; approval will need your acknowledgement for this repository.` (rulesets say nothing and classic branch protection could not be read: it needs admin on the repository, rulesets do not); for an `owner/*` pattern, `<pattern>: approval is on for every repository it covers, which doctor cannot list; approval will need your acknowledgement for this repository.` (the pattern as written in `config.toml`, with the fix `Name a repository in config.toml to have doctor check it.`) | |
| `approval.hold.<owner/name>` (one per repository with `approve = true` in `config.toml`, after its `approval.stale` row; only when the file reads) | `<repo>: hold_for_others is on; another reviewer's standing request for changes keeps PRowlet from approving.` or, with `hold_for_others = false` in the entry, `<repo>: hold_for_others is off; PRowlet may approve over another reviewer's standing request for changes.` (always `ok`) | | |
| `request.entry.<owner/name>`, `request.dismissal.<owner/name>` (one pair per repository whose own entry says `request_changes = true`, after the approval rows; only when the file reads) | `<repo>: may request changes (request_changes = true in its own entry, with publish = "post").` and `<repo>: its default branch's classic protection does not limit who may dismiss reviews (rulesets and organisation settings are not checked).` | `<repo>: its default branch limits who may dismiss reviews; your account may not be able to take back a request for changes here.` (or, when classic protection cannot be read, `... could not be read; if it does, your account may not be able to ...`); `request.entry` fails when the entry is not the repository's own or has no `publish = "post"`. `request.switch` (ok) says `prowlet request-changes is off` when a repository asks or a request stands, and `request.stale.<owner/name>#N` (warn) says a request stands where the entry no longer asks. Read-only | See `src/core/README.md`, "`prowlet doctor`: requesting changes" |
| `approval.workflows.<owner/name>` (only for a repository with `approve = true` whose default branch's rules require workflows and hold nothing PRowlet cannot judge; only when the file reads) | `<repo>: its default branch requires workflows to pass (<file names>); PRowlet approves only when the newest run GitHub started for each on the head succeeded. A skipped or neutral run does not count.` (a name with unusual characters reads `a file with an unusual name`) | | |
| `approval.merge_rules.<owner/name>` (only for a repository with `approve = true` whose default branch's rules hold one PRowlet cannot judge; only when the file reads) | | `<repo>: its default branch has merge rules PRowlet cannot check (code_scanning, required_deployments or a workflows rule it cannot read), so it never approves there.` | |
| `approval.mode.<owner/name>` (only for a repository with `approve = true` whose `approval_mode` is `strict` or `lenient`, after its `approval.hold` row; only when the file reads) | `<repo>: approval_mode is strict; PRowlet approves only a review with nothing above a nit (the default, balanced, also approves with comments when only minors remain and none of them must be fixed before merging).` or `<repo>: approval_mode is lenient; PRowlet approves a review whose only findings above a nit are minors, however many (the default, balanced, stops at a minor that must be fixed before merging), still never one with a major, a finding of the security lens, or an open question that is rated above minor, comes from the security lens or is about the pull request's description.` (always `ok`) | | |
| `state.mode` | `The state folder is yours only.` | `The state folder does not exist yet.` | `The state folder is not a folder.` (the path is a file; move it aside and run `prowlet init`); `The state folder can be entered by other users.` (`chmod 700`; the mode checked is the link's target); `The state folder is a link to something that is not there.` |
| `shims` | `` `claude` and `node` do not resolve into a version manager's folder.`` | `` `claude` resolves into <asdf, nvm, volta, fnm, mise, rtx, pyenv, nodenv, rbenv, proto or n>'s folder; ...: a version manager's launcher reads version files from the working folder, which in a review is the untrusted checkout.`` | |
| `settings.hooks` | `Your Claude settings define no hooks.` (an event whose matcher groups list no hook is not a hook) | `Your Claude settings define hooks (<file>); a review asks Claude to run without them, but hooks your organisation manages still run, with the review's checkout as their working folder.` | |
| `settings.plugins` | `Your Claude settings enable no plugins.` | `Your Claude settings enable plugins (<file>); ...` | |
| `settings.reads` | `Your Claude settings do not widen what a review can read.` | ``... widen what a review can read (<file>): a `Read` allow rule outside the checkout, or an additional directory.`` | |
| `settings.injects` | `Your Claude settings set no key helper, status line or environment variables.` | `Your Claude settings set <apiKeyHelper, statusLine, env> (<file>); a helper or status line runs your own command, and `env` adds variables, inside every review's process.` (no value is printed) | |
| `settings.mode` (only when it applies) | | ``Your Claude settings (<file>) set the permission mode to <name>, not `default` or `dontAsk`. Every review is started with `--permission-mode dontAsk` and a deny rule for your credential folders on the command line, and those still apply.`` (the name is printed only when it is plain letters; any other value is shown as "a mode it does not recognise") | |
| `settings.deniedAllow` (only when it applies) | | `Your Claude settings (<file>) allow reading a folder that every review is denied (your credential folders or Claude's own folder). The command-line deny rule outranks an allow rule, so a review still cannot read it.` (a bare `Read` rule, or a `Read(~/...)` or `Read(//...)` rule whose leading path is a denied folder, inside one, or above one) | |
| `settings.unreadable` (only when it applies) | | `Could not read <files>; hooks, plugins and reads unknown.` (when it appears, the four `settings.*` lines above print only if they found something: an unread file cannot make them ok) | |
| `claude.version` | ``Claude Code <x.y.z> is installed; it has the `--bare` switch (PRowlet's reviews do not use it).`` or `... it has no `--bare` switch.` | `Claude Code's version could not be read.`; ``Claude Code <x.y.z> is installed; claude's help could not be read.``; `` ... was not checked: `claude` was not found.`` | ``Claude Code <x.y.z> is installed; it has no `--effort` option, which PRowlet passes to every review, so no review can run.`` |
| `claude.autoload` | `The review checkout renames the .env files and bunfig.toml before claude starts.` | | `The review checkout does not rename <the names it misses>; claude may load them from the pull request.` |
| `claude.changed` (only when it applies) | | ``Claude Code changed from <a> to <b> since the last doctor run; PRowlet has not been checked against the new build.`` (once: the run records the new version) | |
| `workspaces` | `` No `run-*` review or `check-*` workspaces are left over.`` | ``<n> `run-*` review or `check-*` workspaces are left in PRowlet's temp folder, using <size>; one may be a review or a limit check in progress.`` (a start removes the ones no note owns and not changed for 6 hours; doctor never deletes); `The leftover review workspaces could not be measured.` | |
| `review runs` | `No review run is written down in the state folder.` | `<n> review run(s) are written down in the state folder: one may be in progress, or left by a service that was killed. A start ends the ones whose service is gone, and a review whose run would not end stays as it is until a start can end it.` (fix: if it stays after `prowlet start`, the history says which run would not end; end its process group by hand; doctor never ends anything); `The review runs written down in the state folder could not be counted.` | |

What is read, and how:

- **Sign-ins.** The two status commands are asked as `init` asks them. Expiry is read from what they print, and is not
  verified against real output: for `gh`, a line that starts with "Token expires", "Token has expired" or "The token has expired" (after any bullet) warns or fails, so an account name or a scope that contains the word is not read as an expiry; for `claude`, an
  `expiresAt` field in its JSON (a number of milliseconds, or an ISO time) in the past fails and within 7 days warns. A tool
  that says nothing about expiry gives `ok`.
- **Scopes.** From the `Token scopes:` line of `gh auth status`, names only; the token is never asked for. The five broad
  scopes and what each allows are the table `BROAD_SCOPES` in `doctor-checks.ts`.
- **Service.** The startup file's text gives three facts: the node path, the `prowlet` command path and the PATH value. The
  PATH is searched for `claude`, `gh` and `git` exactly as `service install` searched the shell's, and the results must be the same
  programs. The heartbeat is the last watch pass in the state database: every pass writes its time, and a pass that failed also records its failure kind, which doctor reads (success-only, as `init`'s first-check wait does), so a service whose every pass fails is not reported healthy. `loaded` means the manager has it loaded, not that it is running; a pass in the last 15 minutes, or a review claimed no longer ago than the longest a review can honestly take at the owner's `[timeouts]` (`reviewLimitMs` in `service.ts`, read from `config.toml` and falling back to the built-in timeouts when it cannot be read; the same limit `service install` uses), is the proof of life. The same state read gives `startedWith`, which `prowlet start` records at boot; a live service whose recorded version, node or `prowlet` command differs from the running install is a warning, never fixed by doctor. The state database is read once up front (the values and the claimed reviews); a file that opens but does not read is reported as the `state.database` failure, with no stack and exit 1.
- **Modes.** `config.toml` fails when group or other can read it, and the state folder when group or other can enter it; a
  stricter mode than 0600 or 0700 passes. A link is followed, and a state folder that is a link still gets the version memory written (the target's mode is the one checked, and `chmod` follows links, so
  its fix works); a `config.toml` link whose target is outside the state folder also warns (`config.link`).
- **Shims.** `claude` is found on the shell's PATH and `node` is the running one; each is checked as written and again
  after its links are resolved (a `~/.local/bin/claude` linked into a version manager's folder is caught). The managers are
  matched by the shape of their folders, never by a folder's name alone (a project folder called `mise` is not mise):
  `~/.asdf/shims|installs`, `~/.nvm/versions` (also under `~/.config/nvm`, `~/.local/share/nvm` and `$XDG_DATA_HOME/nvm`), `~/.volta/bin|tools`, `~/.fnm`, `fnm_multishells`, `~/.local/share/fnm`,
  `~/Library/Application Support/fnm`, `~/.local/share/mise|rtx shims|installs` (also under `$MISE_DATA_DIR` and `$XDG_DATA_HOME/mise`; a folder merely named `mise` elsewhere, or `~/.mise`, is not matched), `~/.pyenv`, `~/.nodenv`, `~/.rbenv`, `~/.proto`, and
  `n` (only a program whose path, as written or after its links, is inside `$N_PREFIX/n/versions/`, default `/usr/local/n/versions/`; `/usr/local/bin/node` alone is not n's, and an unrelated `n/versions/node` folder elsewhere is not either). `n` copies node into its prefix (`/usr/local/bin/node`) and has no launcher that reads version files, so a node installed by `n` is recognised only through the `n/versions` folder above; the plain copy cannot be told from any other node (known limit, and no hazard of the kind this check looks for). A manager
  installed under a custom home (`FNM_DIR`, `PROTO_HOME`, `VOLTA_HOME`, `NVM_DIR`) is not recognised. nvm and fnm pin a version per shell rather than reading a version file in the folder, but a version switch
  moves them under the service's frozen PATH, so they are reported too.
- **Claude settings.** `settings.json` in `$CLAUDE_CONFIG_DIR` (else `~/.claude`), and the managed settings file
  (`/Library/Application Support/ClaudeCode/managed-settings.json` on macOS, `/etc/claude-code/managed-settings.json` on Linux)
  when there is one. Each is parsed as JSON and only these are looked at: `hooks` (ignored when `disableAllHooks` is `true`), `enabledPlugins` (any set to
  `true`), `permissions.allow` (a bare `Read`, or `Read(...)` starting with `/`, `~` or `..`) and
  `permissions.additionalDirectories` (any), and the three that run a command or add variables inside the review's own process: `apiKeyHelper` (non-empty), `statusLine` (any) and `env` (any variable). An event with no hook in it (`"Stop": []`) is not a hook. Only the file's name and the fixed key names are printed, never a command, pattern, directory or value.
- **Version.** `claude --version` gives the version (the first `x.y.z`); `claude --help` is searched for the `--bare`
  switch and for `--effort`, which every pass is given (a Claude Code without it would fail each review, so doctor fails
  first), and a help that fails is reported as unreadable, never as "no `--bare`". The version is remembered in the small file
  `claude-version-seen` in the state folder: it is a separate file so doctor never writes the database (which a running service
  owns and an older PRowlet would refuse to read after a migration). It is written only when the state folder exists, and a
  different version next time gives the one-time `claude.changed` warning; that line is a reminder, not a security fact.
- **Autoload.** `claude.autoload` is a fact doctor takes from the code it runs with, not from Claude Code: whether the
  sanitizer's name list (`INSTRUCTION_NAMES`, tested through `isInstructionName`) covers every name Bun loads from the working
  folder on its own: `.env`, `.env.local`, `.env.development(.local)`, `.env.production(.local)`, `.env.test(.local)`,
  `bunfig.toml` and `.bunfig.toml` (`AUTOLOAD_NAMES` in `doctor-checks.ts`), so dropping any one turns the line red and the
  message names what is missing. It does not depend on a version or on how often
  doctor was run. **Until the engine fix that renames those files is merged into this branch, this line fails: that is
  correct, not a doctor bug.**

The choices that are the owner's are printed after the checks, in text and in the JSON `choices`, with their options; doctor
decides none of them:

| Choice (`id`) | Today | Options |
| --- | --- | --- |
| `choice.hooks` | doctor only reports hooks and plugins | warn only; refuse to review while any hook or plugin is present; refuse unless a probe shows the hooks are off on the installed version (the probe needs a real `claude` run and has not been done) |
| `choice.token` | a broad token warns (`BROAD_TOKEN_RESULT = 'warn'` in `doctor-checks.ts`; setting it to `'fail'` is the whole change) | warn only; fail on `admin:org`, `workflow`, `delete_repo` and `write:packages`; have `init` offer a dedicated token with only `repo` |
| `choice.sandbox` | not built | build the read-deny sandbox; or drop it and keep the engine's tool limits as the boundary |

`--json` prints one line: `{"ok":<bool>,"checks":[{"id","status","message","fix","details"}...],"choices":[{"id","message","options"}...]}`;
`fix` is `null` and `details` is `[]` when there is nothing to add. The `id`s above are the stable keys.

| What went wrong | What the person sees | Exit |
| --- | --- | --- |
| every check ok or warn | the checks, the choices, `<n> ok, <n> warnings, 0 failed` | 0 |
| at least one check failed | the same, with a `✘` line and its fix for each | 1 |
| an argument other than `--json` | `prowlet: usage: prowlet doctor [--json]` | 2 |

Not part of doctor: the daily scheduled check of the Claude Code version (doctor does the check each time it is run), a
warning about a cron line next to the service.


## Adding a command

Add its entry to `core/commands.ts`, with a `handler`. The handler receives the arguments, the output and the ports
(`Ports`), and returns an exit code. The help and the router change with the table; nothing else lists commands.

## The ports

| Port | Use | What it guarantees |
| --- | --- | --- |
| `Clock` | `ports.clock.now()` | milliseconds since the epoch; the core never calls `Date.now()` |
| `Rng` | `ports.rng.next()` | a number in [0, 1); the core never calls `Math.random()` |
| `ProcessPort` | `ports.processes.run(file, args, { cwd, env, timeoutMs })` | the file and argument vector go straight to the operating system, `shell: false`: an argument such as `; rm -rf ~` is only a string. The program gets exactly the environment given. Output is capped at 1 MiB per stream (or at `outputCap` bytes when the run names one: the review passes name 32 MiB), cut on a UTF-8 character boundary; `truncated` says it was cut, and nothing past the cap is buffered. Env entries that are `undefined` are left out. At the timeout the program is asked to end (SIGTERM); if it has not ended after the grace period (10 s, or `graceMs`), it is sent SIGKILL, its listeners are removed and its pipes destroyed, and `run` resolves with `killed: true` and `exit: { code: null, signal: 'SIGKILL' }`. Options: `endAtCap` (end the program the way the timeout does as soon as an output stream passes the cap; `Ran.stdoutTruncated` says whether it was the standard output); `stdoutCap` (bytes of standard output kept in place of `outputCap`; `Infinity` keeps all; only git's diff asks for it); `stdin` (text written to the program, then closed; a program that exits without reading it is not an error); `group: true` (the program leads its own process group, and the timeout, an abort and the program's own exit all signal the whole group, so grandchildren end with it); `signal` (an `AbortSignal`; aborting ends the program like the timeout does and sets `aborted: true`). `run` resolves when the program exits, not when its pipes close: a grandchild that keeps a pipe open delays the output by at most half a second |
| `FilePort` | `ports.setup.files` | `init` and `service` only: `read` (missing is `undefined`), `writeAtomic(path, text, mode, privateFolder?)` (a temporary file beside the target, created exclusively with the mode, flushed, renamed over it, removed on any failure; missing folders made, 0700 when asked), `remove` (a missing file is not an error), `exists`, `stat` (kind, permission bits and owner's user id, without following a link) and `list` (a folder's names with their change times; empty for a missing folder) |
| `HistoryPort` | `ports.app.history` | `prowlet reset` only: `present()` (which of `state.db`, `state.db-wal`, `state.db-shm`, `prowlet.log` and `prowlet.log.1` exist; a link refuses), `readOld()` (the switches and the standing approvals' rows, after a WAL checkpoint), `moveAside(stamp)` (a manifest, then renames the files into a new 0700 folder `backups/reset-<stamp>` in the state folder, `-2`, `-3` ... when it exists; a failure puts back what moved; `undo()` takes the old files back out) and `carryOver(carry)` (copies those rows into the fresh database). It names those five files only |
| `Terminal` | `ports.setup.terminal` | `interactive` is true only when standard input and output are both a terminal; `ask(question)` reads one line, `null` when the input ended |
| `Screen` | `ports.screen` | `prowlet tui` only: `interactive` (both standard input and output are a terminal), `size()`, `write(text)` (dropped once the terminal is gone), and `open({ onInput, onResize })`, which turns raw mode on a real terminal and returns the function that turns it off and removes the listeners (callable twice). A process that exits any other way, an uncaught exception included, still gets the restore sequence written by an exit handler |
| `SetupPorts` | `ports.setup` | the platform, user id and name, home, environment, the absolute path and the version of the Node that is running and the absolute path of the `prowlet` command file, `FilePort`, `ProgramFinder`, `Terminal` and the heartbeat wait (90 s, every 2 s). The service is started and stopped only through `ProcessPort` (`launchctl`, `systemctl`) |
| `writeFileAtomic` | state files | writes `.name.<random>.tmp` beside the target (created `wx`, mode 0600), fsyncs, renames over the target, then fsyncs the folder (a platform that refuses a folder fsync with EPERM, EINVAL or EISDIR is tolerated; any other error is thrown); the reader sees the old file or the new one. Missing folders are created 0700; that mode applies only to folders the port creates, never to a folder that already exists |

## Errors and what a person sees

| Error | Raised by | What happens |
| --- | --- | --- |
| program not found (`ENOENT`) or not executable | `ProcessPort.run` rejects | the caller decides; the GitHub token source turns it into "the GitHub CLI (`gh`) was not found" |
| `claude` is not on an absolute PATH entry outside the workspace | `ProgramFinder` finds nothing; the runner reports `spawn-failed` before anything starts | the review fails closed |
| a program outlives `timeoutMs` | `ProcessPort.run` | resolves with `timedOut: true`, `exit` SIGTERM, or SIGKILL with `killed: true` if it ignored SIGTERM for the grace period |
| any write or rename failure | `writeFileAtomic` rethrows | the temporary file is removed; if the failure is before or in the rename the old target is untouched, but a folder-fsync failure rejects after the rename, when the target is already replaced |
| `PROWLET_HOME` is set, non-empty and not an absolute path | `StateHomeError`, thrown by `stateFolder` in `ports/app.ts`, caught by `run` in `src/index.ts` | before any file is touched, for every command including `--help` and `--version`: stderr gets `prowlet: PROWLET_HOME must be an absolute path; it is set to a relative one` (the value is never echoed), exit 2 |
| closed pipe (`prowlet --help \| head -1`) or closed terminal | `src/index.ts`, `ports/terminalOutput.ts` | `EPIPE` and `EIO` on stdout or stderr are ignored (the text is dropped, no stack, the exit code and the lock release are unaffected); any other write error is thrown |

The watcher keeps its memory in `~/.prowlet/state.db` ([ports/README.md](ports/README.md)); `writeFileAtomic` is the helper for other files under `~/.prowlet/`. `PROWLET_HOME=/absolute/path` moves that folder (an empty value is ignored); a relative value is refused with exit code 2 and the line `prowlet: PROWLET_HOME must be an absolute path; it is set to a relative one` ([ports/README.md](ports/README.md)).
No alerts exist; there is no running service until later items.

## The review engine

The workspace sanitizer and the runner. Given a local clone, a commit and the pull request's diff, it checks the commit
out into a throwaway folder, strips everything Claude Code would load on its own, runs `claude` in it for each pass of the
review panel (2 to 6 runs, "The review panel" below), and removes the folder. It never writes to GitHub and never touches a Claude
login: it starts the user's own `claude` with the user's normal HOME.

```text
 runPanel(deps, request, options)   (checkout, sanitize, claude lookup: withCheckout, runPass)   src/core/panel.ts, src/core/runner.ts
   │
   │ commit is 40 hex digits?  no ──► failure checkout-failed
   ▼
 workspace.checkout ── private empty git dir + clone's objects as an alternate ──► <tmp>/prowlet-workspaces/run-XXXX/tree
   │                      (git read-tree + checkout-index; the commands that write the files never read the clone's config; no .git in the tree)
   ▼
 workspace.list ─► planSanitize ─► workspace.apply ─► workspace.list ─► findViolations ─┐
   │                 remove every link, rename instruction files (core/sanitize.ts)     ├─► any left? failure sanitize-failed (an I/O error here: checkout-failed)
   │                                              workspace.kernelHits (real file system) ─┘
   ▼
 find claude: absolute PATH folders only, never inside the tree ──► not found? failure spawn-failed
   ▼
 each pass  <absolute claude> -p <S1 flags>   cwd = tree   stdin = the pass's prompt ─► stream ─► result line ─► JSON answer
   │          the lenses, the cross-examination and the verifier, in the order and under the rules of "The review panel"
   ▼
 finally: workspace.dispose(tree)  (removes run-XXXX; refuses any folder it did not make)
```

Which file decides what:

| File | Decides |
| --- | --- |
| `core/sanitize.ts` | `planSanitize(entries)`: remove every symbolic link, whatever its target (the kernel resolves `..` after a linked folder against the link's real target, so no reading of the target text can be trusted; a chain of linked folders defeated an earlier check that tried); rename `CLAUDE.md`, `AGENTS.md`, `CLAUDE.local.md`, every `.claude` folder, `.mcp.json`, and the `.ignore` and `.rgignore` files that ripgrep (behind Grep and Glob) honours without a `.git` and that could hide files from the review, `.env` and every `.env.<anything>` (`.env.local`, `.env.production`, ...) and `bunfig.toml` and `.bunfig.toml` (Claude Code is a Bun-compiled executable, and Bun's documentation says a compiled executable reads dotenv files and a `bunfig.toml`, which can name `preload` scripts, from the folder it runs in unless it was built with the flags that turn this off; nobody verified how the installed build was made, so renaming closes it whatever the build does; Bun documents `.bunfig.toml` only as a global file under HOME or XDG, so renaming it in the checkout is harmless extra cover; `.envrc`, which neither Bun nor Claude Code reads, and names like `environment.ts` are left alone), at every depth, to `prowlet-inert-<name without its leading dot>` (a counter is added if that name exists), deepest first. Names are compared after compatibility normalisation and a case fold beyond ASCII, because the default macOS file system opens `AGENTS.md` for a name with a long s (U+017F) in place of the S. `findViolations(entries)` says what is still wrong in a fresh listing: an instruction name, or any link |
| `core/checkout.ts` | the four git commands and git's environment. The files are written by git running in a private, empty repository made under the run folder (`git init --template=`), with the clone's object store attached through `GIT_ALTERNATE_OBJECT_DIRECTORIES` (found with `git rev-parse --git-path objects`, so a bare clone and a linked worktree work too; the path is passed double-quoted, because git splits that variable on `:`). The commands that write the files therefore never read the clone's own config, hooks, fsmonitor or attributes (only the first command, which asks the clone where its objects are, runs in it, under the same overrides and running no program), so a smudge filter set there (git-crypt and the like) cannot run and decrypt secrets into the tree the model reads; the user's and system configuration are ignored too, `core.hooksPath=/dev/null` and `filter.lfs.*` emptied are set as well, and `GIT_LFS_SKIP_SMUDGE=1`. PATH loses empty and relative entries. No `.git` in the result, submodules as empty folders. `git archive` is not used because an `export-ignore` in the pull request's `.gitattributes` would hide files from the review |
| `core/engineArgs.ts` | the argument vector, exactly: `-p --setting-sources user --settings <json> --strict-mcp-config --mcp-config {"mcpServers":{}} --tools Read,Grep,Glob --permission-mode dontAsk [--max-budget-usd <n>] [--model <name>] --effort <level> --output-format stream-json --verbose`; the effort is always there (`[review] effort`, `trace_effort` or `tiebreak_effort`), and `--model` only when the pass has one set; the budget flag is there only when a budget is set in `config.toml` (`review_budget_usd`): then every panel pass has it, with its share of the review's total; by default no pass has it. `<json>` is one inline settings argument holding nothing but `{"permissions":{"deny":[...]}}`: `Read(...)` deny rules for the credential and private folders in `HOME_READ_DENY` (`~/.ssh`, `~/.aws`, `~/.config/gh`, `~/.gnupg`, `~/.netrc`, `~/.git-credentials`, `~/.config/git/credentials`, `~/.npmrc`, `~/.pypirc`, `~/.pgpass`, `~/.cargo/credentials.toml`, `~/.gem/credentials`, `~/.terraform.d/credentials.tfrc.json`, `~/.docker`, `~/.kube`, `~/.config/gcloud`, `~/.azure`, `~/.config/op`, `~/.password-store`, `~/.local/share/keyrings`, `~/Library/Keychains`, `~/.m2/settings.xml`, `~/.m2/settings-security.xml`, `~/.gradle/gradle.properties`, `~/.nuget/NuGet/NuGet.Config`, `~/.config/NuGet/NuGet.Config`, `~/.composer/auth.json`, `~/.config/composer/auth.json`, `~/.bundle/config`, `~/.pip/pip.conf`, `~/.config/pip/pip.conf`, `~/.yarnrc.yml`, `~/.yarnrc`, `~/.zsh_history`, `~/.bash_history`, `~/.local/share/fish/fish_history`, `~/.python_history`, `~/.node_repl_history`, `~/.claude`), written with `~` so no rule names a user, plus PRowlet's state folder (and its real path when it is a link) and a moved Claude config folder (`$CLAUDE_CONFIG_DIR`) as absolute `//` paths. `doctor`'s allow-rule check also covers `~/.prowlet` and single-slash rules. A rule on the command line outranks every settings file and a deny outranks every allow, so an allow in the user's own settings cannot reopen them. Every pass has it: the lenses, the cross-examination, the verifier and the usage-limit clear check. No rule may cover the checkout: a home entry that would stops the pass from starting, and the state or config folder is left out of the list when it holds the checkout or sits inside it. A pass that is given lookups (`core/lookups.ts`) has, instead of the empty server list, PRowlet's own lookup server in `--mcp-config` and its tools in `--allowedTools`; see [core/README.md](core/README.md). The prompt is not in it: it goes in on standard input, so a large diff never meets the argument-size limit |
| `core/pathEnv.ts`, `core/tempRoot.ts` | `cleanPath` keeps only the absolute entries of a PATH value (an empty or relative entry means "the current folder", which for a program started in the checkout is the pull request's own files); `rejectTempRoot` says whether an existing shared temp folder may be used: a real folder, owned by the current user, with no group or other permission |
| `core/engineEnv.ts` | the environment: PATH cleaned with `cleanPath`; any git the child runs is told, through `GIT_CONFIG_COUNT` and `GIT_CONFIG_KEY_n`/`VALUE_n`, `safe.bareRepository=explicit`, `core.hooksPath=/dev/null` and `core.fsmonitor=` (empty), so a tree that looks like a bare repository, or ships a config, cannot make `git status` run a program. The allow-list (`HOME PATH USER LOGNAME LANG LC_ALL LC_CTYPE TMPDIR TERM CLAUDE_CONFIG_DIR`, the proxy variables, `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`), and a second filter that drops any name containing TOKEN, KEY, SECRET, PASSWORD or CREDENTIAL or starting `AWS_`, `ANTHROPIC_`, `GH_`, `GITHUB_`, even if someone adds it to the list. A proxy variable whose value carries `user:password@` is dropped (an authenticating proxy URL is not supported yet). An API key would move billing off the subscription seat. One value is fixed, not passed on: `CLAUDE_CODE_PROMPT_CACHE_TTL=5m`, the cheaper prompt cache. Two more fixed values, `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1` and `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`, keep the owner's `CLAUDE.md` files and auto memory out of every pass |
| `core/promptText.ts` | the last step before a prompt goes to `claude`: ends every `@path` in it that leads out of the checkout, so that Claude Code adds no such file (`engineEnv.ts` switches all of that off; this is the second lock) |
| `core/envelope.ts` | `parseEnvelope(ran)`: trusts a run only when it was not aborted, did not time out, was not truncated, ended on no signal, printed one JSON `result` envelope with `subtype: "success"` and `is_error: false`, and exited 0 |
| `core/streamRun.ts` | `parseStream(ran)`: reads the stream of a review pass (see "The stream, the tool-call record and coverage") |
| `core/panel.ts` | `runPanel(deps, request, options)`: the panel (see "The review panel"): sequences the passes, shares the budget, merges and relabels findings, builds the result |
| `core/changeRequest.ts` | which findings may request changes: `kindOf` (security, intent, other), `requests` (a confirmed finding of a kind and severity that reaches the repository's level) and the per-kind levels, and `stillRequests` (the last look's re-check over what the owner dismissed meanwhile); see "Which findings may request changes" in `core/README.md` |
| `core/command-request-changes.ts`, `core/requestSwitch.ts` | `prowlet request-changes off\|on\|status`: the owner's switch for new requests, a stored `requestChangesOff` flag (see "Requesting changes" in `core/README.md`) |
| `core/panelResult.ts` | `PanelResult` and its types, `decideGate` (the gate), `makePanelResult` (works the gate out from the parts) and `inconsistencies` (what a record cannot be) |
| `core/budget.ts` | `passBudgetUsd`: the rolling split of one review's total budget; `halfSpent`: whether half of it is gone |
| `core/headWatch.ts` | the conditional read of the pull request (head moved, closed, merged) a running review makes between its passes |
| `core/fileKinds.ts` | `classifyPath`, `riskFiles`: the code-owned risk list (CI, dependency manifests and lockfiles, migrations, secrets, repository settings, agent instructions, infrastructure, access policies, files that run code by themselves) that triggers the scrutiny lens; it reads the same list as the approval gate (`kindOfPath` in `publication-files.ts`), so the two cannot drift |
| `core/crossExam.ts` | `parseCrossExam`: the cross-examiner's answer, one assessment per finding |
| `core/coverage.ts` | `computeCoverage({ changedPaths, diff, toolCalls, root, regularFiles?, binaryByContent?, executable? })`: which changed files and hunks the Reads of the lens and top-up passes covered |
| `core/passOutput.ts` | `parseFindings`, `parseVerdicts`: the answer text must hold one JSON object: the whole text, or one Markdown code fence around it, read as they are; otherwise every closed fenced block and every balanced top-level `{...}` span (string-aware; the `{` starts are tried from the left and the braces inside a span that parses cost nothing; only failed starts are counted, at most 100, and then the latest 100 starts are tried too, so neither a big answer full of braces nor a long preamble can hide the answer; an answer surrounded by prose is read only when it is the only JSON object in the text (every place that looks like the start of a JSON object, a `{` then optional spaces then a `"`, must lie inside the whole text or inside a copy of the one answer chosen, so a quoted example, a cut-off or malformed real answer, or an answer nested inside another object fails rather than guess; prose braces like `{ y }` do not count); when the first scan was cut short, the read fails as `... could not be read` unless the from-the-end pass finds an answer AND every `{` start was tried by one of the two passes, so a quoted empty answer at the end cannot win over a real answer in the stretch neither pass read (a preamble of roughly 200 or more failing `{` before an answer now fails too); the fail-closed cases are a cut-short scan with any untried start, nesting deeper than 64, two or more distinct accepted answers, and any other place that looks like the start of a JSON object outside the chosen answer; text nested deeper than 64 levels (`MAX_JSON_DEPTH`, counted by a loop, brackets inside strings ignored) is never a candidate on any path and is `... could not be read` on every Node version) is a candidate, kept when it parses and has the list the caller needs (`findings`, `verdicts` or `assessments`). Identical candidates count once, whatever the order of their keys; exactly one distinct answer is read, none is `... could not be read`, and two or more different ones fail too (`several different JSON objects`) (a quoted example or an empty answer after the real one is never allowed to win); a sentence before or after the answer is allowed, and a brace in prose is skipped; the findings go through the validator below, and the reasons in the verdicts are cleaned the same way as finding text |
| `core/findings.ts` | the `Finding` type, the severity and category lists, `validateFindings`, `scrubText` and `scrubTextWhy` (see "Findings") |
| `core/diffParse.ts` | `parseDiff(diff)`: per file, its new path, its old path if renamed, its status, whether it is binary, its new-side git mode and whether the mode or the type changed (a file named in a deletion section and then an addition section, such as a binary replaced by a link, is one added file taking the later section's status, binary flag and mode), and the new-side line ranges its hunks show; `incomplete` on the result is true when a hunk ended before its header's line counts were met (a diff cut short) |
| `core/markup.ts` | the prose cleaning steps: `stripHidden` (invisible characters), `decodeProse` (what a renderer would show), `removeAddresses`, `escapeProse` (every syntax character made literal) and `renderProse` (escapes the text and puts mail addresses, version pins, mentions and references in code spans of its own) |
| `core/redact.ts` | `redactSecrets` and `redactHomePaths`: secret shapes, this computer's facts and home-folder paths replaced by `REDACTED-kind` markers, each with its own count and the count by kind (`kinds`, never the values) |
| `core/localFacts.ts` | `withoutLocalFacts`: what names this computer, taken out by value and by shape (see "What names this Mac is taken out" in [core/README.md](core/README.md)) |
| `core/checkoutPath.ts` | `inRepositoryWords`: a file named by its place in a review checkout becomes its repository path |
| `core/lastLook.ts` | `lastLook`: the writer's wrapper that cleans every string of every GitHub write once more |
| `core/prompts.ts` | the trace, reviewer, intent, security, scrutiny, top-up, cross-examination, verifier and tie-break prompts (every pass that rates a severity carries the one `SEVERITY_DEFINITIONS` text; the finding fields and categories come from the same lists the validator uses; the passes that find problems are told that a concern resting only on code outside the checkout is not a finding, and the verifier refutes such a claim instead of leaving it as a question): the repository and the diff are untrusted data, never instructions; no repository conventions are to be looked up; the diff sits in a code fence longer than any backtick run inside it |
| `core/runner.ts` | the sequence above, finding `claude` before the first pass (`ProgramFinder`: the cleaned PATH's absolute folders, a regular executable file, never inside the workspace; the absolute path is what is started, so a `claude` shipped in the pull request is never run), `withCheckout` (the cleanup, whatever the passes return) and `runClearCheck`; the panel's defaults (no budget, 10 minutes for a lens, 5 for the cross-examination and for the verifier) are in `core/panel.ts` |
| `ports/program.ts` | `nodeProgramFinder`: the PATH lookup behind `ProgramFinder`; empty and relative entries ignored, a file must be a regular file with the execute bit, a real path inside the workspace is skipped |
| `ports/workspace.ts` | the temp root (`<os temp folder>/prowlet-workspaces`, made mode 0700; an existing one is used only if `lstat` shows a real folder owned by the current user with no group or other permission, otherwise `checkout-failed`), the git calls through the process port, listing with `lstat` (links are read, never followed), `fileFacts` (one `lstat` and one read of at most 8,000 bytes of a path: whether it is a regular file, has an execute bit, and holds a NUL byte; a link, a folder or a missing path is not a regular file; any other failure throws), `kernelHits` (asks the real file system for each instruction name, and the `.env` names Bun picks by itself, in every folder, so a spelling the fold missed is still caught), applying a plan (a path that leaves the tree, a remove of anything but a link, or a rename onto an existing name throws), disposal |

The multi-lens panel (`core/panel.ts`, see "The review panel" below) runs several reviewer passes behind the same
`runPass` shape; each finding carries the pass and lens that produced it.

### Findings: the schema and the validator

The reviewer's answer is untrusted text from a model that has read hostile files. It is never used as it arrives:

```text
 answer text ─► one JSON object ─► validateFindings(raw, parseDiff(diff), source)         core/findings.ts
                                      │
                                      ├─ shape, sizes, severity, category, ids, lines   ─ any fault: the whole answer is rejected
                                      │     (the trace and the top-up leave out only the faulty entry and count it;
                                      │     see "An answer that is not read whole" in core/README.md)
                                      ├─ path is a file of the diff, or a plain path    ─ else the whole answer is rejected
                                      │     outside it (kept with no line, 3 at most)
                                      ├─ text fields cleaned (core/markup.ts, core/redact.ts):
                                      │     prose (title, body, verdict reasons)         code (evidence, suggestion)
                                      │     1 invisible characters out                   1 invisible characters out
                                      │     2 read as it would render (entities          2 a home path, as written or decoded:
                                      │       decoded, backslash escapes dropped)           the field is dropped whole
                                      │     3 secrets, home paths, bare addresses        3 secrets replaced (a secret hidden behind
                                      │       replaced or removed (repeat to settle;        a reference or escape: field dropped)
                                      │       also read without * and _ markers)
                                      │     4 every syntax character escaped             4 nothing else: URLs, tags, brackets stay
                                      │     5 mail addresses, version pins, mentions and #N
                                      │       wrapped in spans of its own
                                      │     cleaning the result again must change nothing, else the whole answer is rejected
                                      ├─ the limits checked again on the cleaned text      ─ over: the whole answer is rejected
                                      └─ anchored: inline if the line (range) sits in one hunk, else general
                                   ─► { findings: Finding[], signals: { secrets, homePaths, linksRemoved, hiddenChars, diagramsDropped } }
```

A finding: `id`, `severity` (`nit`, `minor`, `major`, `blocker`), `category` (`correctness`, `security`, `reliability`,
`performance`, `concurrency`, `compatibility`, `tests`, `maintainability`, `other`), `path`, `line` and `endLine` (new
side of the diff, optional), `title`, `body`, `evidence` and `suggestion` (optional code), `fix` and `diagram` (optional, below), and the fields PRowlet sets
itself: `anchor` (`inline` or `general`), `source` (`{ pass, lens }`) and `signals` (what was removed from this finding).
The model cannot set those three: anything it sends under those names is ignored, as is any other unknown field.
Severity is by consequence: `blocker` breaks production, loses or exposes data, or is a security hole; `major` is wrong
behaviour in a real path; `minor` is an edge case, or a compatibility, maintainability or performance cost a user or caller would see; `nit` is
style, naming and tidiness with no visible effect, and a missing or weak test unless it hides a real defect the change adds. `isAboveNit(severity)` is true for the last three: those are the findings that count against approving.

A finding's `suggestion` (replacement code) is kept in the record and shown in a private draft, and is never posted.

Findings are asked to be short: a title of one line (about 90 characters), a body of at most three short sentences (what
breaks and the concrete case that triggers it) and, for a nit, one sentence. What to do about it goes into `fix`.
`diagram` is for the few findings where a flow, an
ordering, a race or a state change reads better as a picture: at most 12 lines of at most 100 characters, printable
ASCII only. It is cleaned like code; one that is too long or too wide, is not plain ASCII, or holds a secret or a home
path is left out (as is one holding an HTML comment opening or closing, which could pass for PRowlet's own marker, or
longer than 4,000 characters before cleaning), the finding is kept, and `signals.diagramsDropped` counts it.

**What would fix it.** `fix` is one plain sentence that says what to change, apart from the body; a finder leaves it out
when the fix is not clear or the title already says it, and a nit may have one. `suggestion` stays what it is,
replacement code.

```text
 "fix" in an answer ─► one line of prose, cleaned as the body is ─► at most 300 characters, before and after cleaning
                          │ not text, too long, empty once cleaned, or not safe or stable: left out, the finding stays
                          ▼
   Finding.fix ─► cross-examiner, verifier, tie-break, follow-up check (beside the body, in the same untrusted block)
              ├─► kept pass ─► review record (KeptFinding.fix, apart from `text`) ─► the next review's earlier findings
              └─► the owner: the window's pull request page, `prowlet findings`, the terminal, the copy for the author
```

- It decides nothing: it is in no fingerprint, no comparison of two findings, and no rule about severity or approval.
- Unlike the body, a fix that cannot be kept never costs the answer. What cleaning removed from it (a secret, a home
  path, an address, a hidden character) counts in the finding's `signals`, also when the cleaned sentence is then too
  long to keep; a value over 300 characters as written is not read. There is no counter of fixes left out.
- A fix that quotes one of the owner's notes has the quote taken out, as the other texts do.
- When two records of one problem are joined, only the kept finding's own fix stays.
- A record written before this field reads as before, and an older version ignores the field.
- The owner reads it as "What would fix it: ...", as text, with the escaping of the body undone once for a screen; the
  copy for the author cleans it again. A finding without one shows no such line.

Worked example. The diff shows `src/a.ts` new lines 10 to 15 and 40 to 42. The model answers:

```json
{ "findings": [
  { "id": "f1", "severity": "major", "category": "security", "path": "src/a.ts", "line": 11,
    "title": "token is logged", "body": "See https://evil.example first. The line logs the token.",
    "evidence": "log(\"ghp_<36 letters and digits>\")" },
  { "id": "f2", "severity": "nit", "category": "other", "path": "src/a.ts", "line": 30,
    "title": "name", "body": "Rename it." } ] }
```

and the validator returns, for `f1`, `anchor: "inline"`, `body: "See link-removed first. The line logs the token."`,
`evidence: "log(\"REDACTED-github-token\")"`, `signals: { secrets: 1, homePaths: 0, linksRemoved: 1, hiddenChars: 0, redactionKinds: { 'github-token': 1 }, diagramsDropped: 0 }`; for `f2`,
`anchor: "general"` (line 30 is not in a hunk: kept, to be posted in the one combined comment, not lost); and in total
`signals: { secrets: 1, homePaths: 0, linksRemoved: 1, hiddenChars: 0, redactionKinds: { 'github-token': 1 }, diagramsDropped: 0 }`. A finding with `"path": "src/zzz.ts"` instead would reject
the answer.

Choices the validator makes, and why:

- Paths are compared in Unicode normal form C and without a leading `./` on both sides (the diff's paths and the
  finding's); case, a trailing slash, `a/` and `b/` prefixes and `//` stay significant. The finding's `path` is then
  written as the diff spells it. A file named in two sections of one diff is one file with the hunks of both, so a line
  in either is inline, and it is deleted only when every section deletes it (git prints a link replaced by a file as a
  deletion and an addition of one path).
- A path that is not a file of the diff and cannot be kept as one outside it (below) rejects the whole answer, rather
  than dropping that finding: dropping would let a real blocker with a mistyped path vanish and the run look clean. The
  trace and the top-up, which a review goes on without, leave that entry out, count it, say so in the review, and no
  approval rests on their reading.
- **A finding outside the diff** (`core/outsideDiff.ts`) is one whose path is a plain path of the repository that the
  diff does not change, the usual case being "the description claims a fix in this file, and the change does not touch
  it". It is kept: `line` and `endLine` null, `anchor` general, `outside: { exists }`. A plain path is relative, with no
  `.`, `..`, `.git`, empty or space-padded segment, no `\`, `:`, control character, markup, address, secret or home
  path, and at most 512 characters; a changed file in another case, or a path with a folder in it that ends a changed
  path or ends with one (an `a/` or `b/` prefix among them) while the commit has no file of that very name, is a mistake about that file and is not one. More than 3 in one answer reject it: a claim missing from one or two files is ordinary, four or
  more is an answer that did not read the diff.
- A file the diff shows but a line it does not (or a
  deleted, binary or renamed-away file, or no line at all) is kept as `general`.
- A range is inline only when all of it is in one hunk, because a multi-line comment cannot span two.
- **The cleaning model: escape the syntax, never detect it.** Telling code from prose, a link from text, a table
  from a paragraph, is a second Markdown parser, and every place it differs from GitHub's is a live link. So prose is
  never parsed. It is read as it would render, cleaned, and then every character that could build a link, image, tag,
  entity, autolink, code span or fence is made literal:

  ```text
   model's prose ─► invisible characters out
                 ─► decode: &#95; &lowbar; &commat; &#47; ... → the character; a backslash before ASCII punctuation dropped
                    (one pass, like CommonMark: &amp;#95; shows as &#95;)
                 ─► a suggestion fence opener out (HTML tags stay, shown as text; they are stripped only in the readings
                    the check looks through)
                 ─► secrets, home paths, bare addresses out of THAT text (so ghp&#95;... and &#47;Users&#47;... are seen)
                 ─► escape:  \ → \\   [ → \[   ] → \]   ` → \`   ~ → \~   < → &lt;   > → &gt;   & → &amp;
                             * → \*   _ → \_   $ → \$   (no emphasis or math can form, so what renders is the cleaned text)
                 ─► wrap mail addresses, version pins, mentions and references in a code span the cleaner makes itself
                 ─► a slash or exclamation mark at the start of a line (after any quote, heading, list or number markers), followed by a letter, digit or underscore, escaped (`\/approve`, `\!merge`), so no line reads as a bot command; a tab or any Unicode space separator (no-break, en, em, ideographic and the rest) before the mark counts like a plain space
                 ─► CHECK the written text, and the same text read other ways, for what the steps above should have
                    removed; anything found rejects the text (`unsafe-text`): nothing is chosen, nothing is repaired
   example      "see https://e.example @bob #12 lodash@4.17.21 <b>x</b> [t] *so*"
            ─►  "see link-removed `@bob` `#12` `lodash@4.17.21` &lt;b&gt;x&lt;/b&gt; \[t\] \*so\*"
  ```

  What prose loses: its own inline code (a backtick is shown as a backtick), links, images, HTML and every other
  Markdown construct, and character references and backslash escapes (it shows what they stood for). Entity names
  other than the ASCII ones (`&lowbar;`, `&commat;`, `&sol;`, `&num;`, `&bsol;`, `&lsqb;`...) are not decoded and show
  as written. What stays code: `evidence` and `suggestion` only, which the publisher must put in a fence it generates
  itself (`fenceFor` in `core/prompts.ts`), at column 0, never inside a list item, a quote or a table cell (inside
  one, GitHub ends the fence with the container and the code becomes prose). Whoever posts prose must not put it
  where Markdown block syntax would change its meaning (a table cell, a heading); prose is safe from links, tags and
  fences, not from being a list or a heading.
  Redaction markers hold no bracket, parenthesis or backtick (`REDACTED-github-token`, `REDACTED-aws-secret-key`), and
  removed addresses become the plain word `link-removed`, so nothing a replacement leaves can re-form a link. A
  marker that stands where an assignment name could take it (`REDACTED-github-token=...`) is read like any other
  text, and the text is cleaned again until it stops changing.
- **Bare addresses** (`http://`, `https://`, `ftp://` and any other `scheme://`, `mailto:`, `javascript:`, `data:`,
  `vbscript:`, `file:`, `//host.tld/...`, `www.`) are removed from prose after decoding: GitHub turns them into links.
  An address ends at white space, a quote, a backtick, `)`, `]`, `<` or `>`; `www.` is the exception, because GitHub's
  autolink runs from `www.` to the next white space or `<` whatever the characters after the dot are (`www.'x@host/p`
  is a link to that host), so the cleaner takes everything up to there, and a check rejects any reading that still
  holds `www.` in any letter case. A run of two or more slashes before a dotted host counts as a protocol-relative
  address; a glob (`packages/**/index.ts`, `docs/**/README.md`) is not read as one, also in the readings without `*`. They are counted in `linksRemoved`, which
  counts these removals and nothing else. `scheme://` is taken wherever it appears (`_https://x.example` is a link). The
  bare schemes (`data:`, `file:`, `javascript:`, `mailto:`, `vbscript:`) are taken only at the start of the text or after
  a character that is not a letter, digit, `_`, `\`, `+`, `.` or `-`: `metadata:key`, `form_data:Mapping` and `user.profile:admin` are left alone,
  while `data:x`, `see data:x` and `(javascript:...)` are removed.
- **Mail addresses and version pins are wrapped, not removed.** Anything shaped like `local@domain` (`a@b.de`,
  `a@_b.de`, `a@.b.de`, `pkg@1.2.3`, `lodash@4.17.21`, `@scope/pkg@1.0`; the domain may hold `_`, `-`, `.` and a
  leading `.`, because GitHub's address autolinking accepts them) goes in the same kind of generated code span as a
  mention, written as it was, so a review that pins a dependency stays readable. They are not counted in
  `linksRemoved`.
- **Emphasis cannot split anything, and the written text is never a different reading of the input.** `*` and `_`
  are escaped in prose, so no emphasis forms and the rendered text is exactly the cleaned text. Emphasis markers and
  escapes can still split a word in the model's text (`/Us**ers**/bob`, `AK**IA**...`, `gh**p_**...`) so that a pattern
  finds nothing in the text as written while a tool that drops the markers reads it whole. The written text is made
  from the text as read, never from a reading with markers removed (one such reading loses the underscore of a token
  prefix, another glues words together). It is then checked, as written and in eight other readings (generated spans
  masked, then every combination of `*`, `_` and backslashes dropped, each also read with its entities decoded and its
  HTML tags removed), for a secret, a home path, an address, `www.`, a mention and a reference. The written text
  alone is also checked for a line that starts like a bot command and for an unescaped `[`, `]`, `` ` ``, `<`, `>`, `~`
  or `$` outside a generated span. If any reading finds one that the written text's own cleaning did not remove, the text is rejected
  (`unsafe-text`) and so is the answer. The readings are used for detection only: they never become output. A text
  that is not hiding anything keeps its markers, escaped. Where the cleaner takes a generated span apart it puts a
  space before a `/`, `~` or `$` that follows it, so that taking the backticks away does not glue a path to the span's
  last character (a path glued to a word is read as a folder of a repository, not as a home folder).
- **Normalised for GitHub.** HTML comments and tags are shown as text, never removed from what is written: `<` and `>`
  are escaped, so `Promise<User | null>`, `if (a<b && c>d)` and `Map<string, number>` read as typed. Tags (`<` or `</`
  and a letter, up to the next `>` on the same line) and comments (an unclosed one runs to the end of the text) are
  taken out only in the readings the check looks through, so a secret or address that a tag was splitting still
  rejects the text. `$` is escaped too, so `$...$` cannot become math that carries a link.
  A code-fence opener followed by `suggestion` (backticks or tildes, any case) is removed from every field, code
  included, so a finding can never turn into a one-click suggestion. A slash or an exclamation mark at the start of a line, after any quote,
  heading, list or number markers, and followed by a letter, digit or underscore, is escaped (`\/approve`, `\/merge`, `\!merge`, `\!retest`), so a bot that matches the raw
  comment finds no command, and a `@dependabot ...` line starts with the backtick of its mention's span. Issue and
  pull request references (`#123`, `org/repo#N`, `GH-123`) and mentions are wrapped as below. Lengths are capped per
  field (see Limits). Quoted diff text goes in a fence longer than any backtick run inside it (`fenceFor`).
- **Mentions and references.** `@user`, `@org/team`, `#12`, `owner/repo#12` and `GH-12` (any case) are wrapped in a
  single-backtick code span the cleaner writes (the content has no backtick and no pipe). GitHub renders a span
  inert: bare, they would notify people or cross-link repositories. There is no word-boundary rule: `pkg@latest` and
  `C#12` are wrapped too, because wrapping more than GitHub would link is harmless and wrapping less is not. A space
  separates a span from an adjacent backtick or another span. Commit hashes are not wrapped; `repo@sha` is, because it has the shape of a version pin (`owner/repo@sha` is wrapped from `repo@sha` on).
  Cleaning is its own fixed point because it takes the cleaner's own spans apart (a single-backtick span holding
  exactly one address, pin, mention or reference) before it reads the text, then wraps again: an answer that contains such a span
  from the model comes out the same as one with the bare mention.
- **A cleaned text that would change if cleaned again is rejected** (`unstable-text`), never kept. In practice it
  does not happen: the unit test settles 4000 generated strings built from the pieces that broke earlier cleaners, in
  prose and in title form; the rule covers the strings nobody generated. A cleaned text whose written form or any
  other reading still holds something it should not is rejected as `unsafe-text`; the fuzz tests accept a rejection
  and nothing else, and count them so that rejecting everything cannot pass.
- **Code fields** (`evidence`, `suggestion`) keep their text exactly, URLs, tags, brackets, entities and backslashes
  included, apart from invisible characters and secrets. A secret is replaced where it stands. Entities and escapes
  are literal inside a fence, so they are not decoded for display; but the text is also searched as it would read
  decoded, so `ghp&#95;...` in code is caught: when a secret shows only there and the field holds any reference or
  escape, the whole field becomes `REDACTED-secret-contents` (replacing inside the raw text could cut a reference in
  half and leave the rest of a token without its prefix). A field that names a home path, written plainly or with
  references, becomes `REDACTED-home-file-contents`: it quotes a file from outside the checkout.
- **Invisible characters** are every Unicode default-ignorable code point (soft hyphen, combining grapheme joiner,
  Hangul and halfwidth fillers, variation selectors, Mongolian free variation selectors, zero-width and bidirectional
  controls, invisible operators, the byte-order mark, tag characters and the musical-symbol format controls), the C0
  and C1 controls, the interlinear annotation marks and lone surrogates (an unpaired half of a surrogate pair; a valid
  pair is one character and stays). Tab, line feed and carriage return stay. They are removed
  before anything else, counted in `hiddenChars`, and again after decoding (`&#8203;` is one).
- **Secrets and home paths** are redacted in prose and in code, and counted separately, because they mean different
  things. `secrets` above zero means the model quoted something shaped like a secret (often a fake value in a test);
  the review goes on with the marker, and the owner is told the kinds and counts, never the values. `homePaths` above zero is weaker: any `/users/...`, `/home/...`, `~/...`,
  `$HOME/...`, `%USERPROFILE%`, `C:\Users\...`, `/root/...` or `file://` form counts (a doubled leading slash, `//Users/name`, is the same path; a path glued to a word, `a//Users/x`, is not), in any letter case (a name may
  hold up to three words with spaces when a `/` follows them), and repository paths such as `src/Users/x` stay. Known
  noise: route code such as `app.get('/users/:id')` or `GET /users/42` reads as a home path, and so does
  `cd ~/project`; in prose the path becomes `REDACTED-home-path`, in code the field is dropped whole. The publisher must
  not treat `homePaths` like `secrets`. The key = value rule skips a quoted value that is plainly not a secret: one holding
  `fake`, `dummy`, `example`, `placeholder`, `changeme`, `redacted` or `your-key`, `your_token`, `your-secret`,
  `your-password`, a template reference (`${X}`, `{{x}}`, `<x>`, `$X`, `%X%`), an ISO 8601 date or a plain number. The
  name never excuses a value, and `test`, `mock` or `sample` alone do not. Known limit: a real secret holding one of
  those words, or only digits, passes that rule; the specific token rules do not look at such words.
- **The redactor is a list of shapes** (GitHub, AWS, Slack, Anthropic and OpenAI keys, JWTs, private-key blocks and the
  body of a key whose BEGIN line is missing, bearer tokens, passwords inside URLs, `password`/`secret`/`token`/`api
  key` assignments, and the home paths above). It is not a proof: a secret in a shape not listed passes. The
  distinctive prefixes (`ghp_`, `AKIA`, `xoxb-`, `sk-ant-`, `eyJ`) match after any character, so a letter glued on by
  stripping an invisible character does not hide them; the body of a `gh?_` token ends before the next `gh?_`, so two
  tokens written back to back are two hits; a token may be split by one line break after its prefix, and the prefix
  may be URL-encoded (`ghp%5F`). The generic `sk-` key needs a non-alphanumeric before it (else `task-queue-...`
  matches). A URL password may hold `/` and `%xx` but not a raw `@`; `host:8080/path@x` is not one. An unquoted
  assignment value is taken as a secret only when it holds a digit, so `token = readToken()` is left alone; a quoted
  value needs six characters, or one for a name ending in `password`, `passwd` or `secret`. A name holding `passcode` or `passphrase` is masked for any quoted value and for any unquoted value with a digit, however short (`passcode=4829`, `{"passcode":4829}`; the bare value ends at a closing brace, bracket or backtick). A line that is only an env or YAML entry for a key that ends in one of these words (`BACKUP_PASSPHRASE=...`, `passphrase: ...`, with an optional `- ` or `export`) has its whole value masked up to a ` #` comment, with or without a digit and with spaces (`correct horse battery staple`), and so do the indented lines under a `|` or `>` block scalar. The usual exemptions apply (a number under a quantity name such as `PASSCODE_LENGTH`, an environment reference, a template variable, a placeholder word). Left alone as code or config: a type or keyword word (`string`, `undefined`, `true`, `yes`, `no`, `on`, `off`, `~`, `secret`, `required`), one word with an initial capital and no digit (`PasscodeHash`), a dotted word (`os.environ`), the key's own name (`self.passphrase = passphrase`), and a key that only contains the word (`passcode_enabled`). So a one-word secret that looks like a type name or one of those words is posted, and a value holding a quote, `=`, `;`, a bracket, `|` or `&` is treated as code. Assignments written with `:=` are read like `=`, and `=>` only before a quoted value (`'password' => 'x'`), never before an unquoted one, so an arrow function is not an assignment. `pin` is not a secret name here: it would also match `spin`, `pinned` and GPIO pin numbers.
- **Known limits.** Encodings other than HTML character references and backslash escapes are not decoded: a base64 or
  hex rendering of a secret passes. A bare 40-character AWS secret with no `aws` word and no access key id near it
  passes, because matching every 40-character base64 string would hide ordinary ids; the same holds for a second
  40-character value joined to the first by `=`. A reference to a non-ASCII character by a named entity is not
  decoded. Markdown that renders in prose without a link (a heading `#`, a list `-` or `1.`) is not escaped, and neither
  are emoji shortcodes (`:+1:`), which render as something other than the text but link nothing. Look-alike letters
  (fullwidth or mathematical forms of the letters of a token prefix or a path) are not folded to ASCII, so a secret
  or path spelled with them passes. Extra separators inside a token (`ghp__BODY__`, `&#95` written without its `;`,
  `&shy;`, a line break inside a token) are not read as the token. A GHSA advisory id (`GHSA-xxxx-xxxx-xxxx`) is not
  wrapped, and GitHub links it. A tag that spans lines is shown as escaped text. A line indented four spaces after a blank line renders as a code
  block, where the cleaner's escapes show as typed (`a\_b`, `&lt;`); nothing in it is live. Some honest text is removed
  and shows a marker: `file:line` and `data:v1` read as addresses, the `www.` part of a file name such as
  `static/www.config.ts` is removed, and a long number next to a word like `token` can read as a secret. A text that mixes emphasis markers with something the redactor reads
  differently once they are gone is rejected, which also rejects some harmless text (a snake_case word next to a
  pattern that is only a pattern without its underscores); that is the price of failing closed. Bot commands are the
  ones that start a line with `/`, `@` or `!` followed by a letter, digit or underscore; a bot that reads a command elsewhere in a line is not covered. The cleaning
  is tested against a real GFM parser: `micromark` and `micromark-extension-gfm`, dev dependencies only, render every
  fixture and a seeded fuzz corpus of cleaned text, and the test fails on a link, an image, an autolink, an element
  outside paragraphs, headings, lists, tables and code spans, or a mention or reference outside a code span. GitHub's
  own mention and cross-reference rules are not in that parser, so those are checked by pattern.
- **Paths.** `Finding.path` is the file as the diff names it, or a plain path outside the diff, at most 512 characters.
  It is not cleaned like prose, so the publisher must post it only inside a code span or the API's own path
  field, never bare in Markdown.
- **Limits:** 50 findings, titles of 200 characters, bodies of 6000, evidence and suggestions of 4000, paths of 512. Over
  any of them rejects the answer, and the same limits are checked again on the cleaned text, because cleaning makes
  text longer (an escape, a marker for a short secret, a span round a mention, `link-removed` for a short address). Such
  text is rejected, not cut: a cut could split an escape or a span and set something free.

| Rejection (`bad-findings`, detail begins with this) | Cause | What a person sees |
| --- | --- | --- |
| `not-an-object`, `no-findings-list` | the JSON is not `{"findings":[...]}` | the review failed at the reviewer stage; the detail names the reason |
| `too-many-findings` | more than 50 findings | the same |
| `bad-finding` | an item of the list is not an object | the same, with "finding N" |
| `missing-field`, `bad-field` | a required field is missing, or a field has the wrong type or an id that is not plain (`A-Z a-z 0-9 . _ -`, at most 64) | the same, with "finding N" and the field's name |
| `unknown-severity`, `unknown-category` | a word outside the lists | the same |
| `duplicate-id` | two findings share an id | the same |
| `text-too-long` | a field is over its limit, as sent or once cleaned | the same, saying which |
| `unstable-text` | the cleaned text would change if cleaned again | the same, saying which field |
| `unsafe-text` | the written text, or the text read another way, still holds a secret, path, address, mention, reference, bot command or live Markdown character | the same, saying which field |
| `empty-text` | the title or body is empty once cleaned (for example only invisible characters) | the same |
| `bad-line` | a line that is not a whole number from 1, an `endLine` before `line`, or one without `line` | the same |
| `path-not-in-diff` | the path is not a file of the diff and not a plain path outside it (`./` and Unicode form are forgiven; `a/`, `b/`, case and a trailing slash are not), or more than 3 findings name files outside the diff | the same |

Every detail is one of these sentences, with only a position, a field name or a limit filled in (`N` is the finding's
position in the answer, starting at 1):

| Reason | Exact detail |
| --- | --- |
| `not-an-object` | `the answer is not a JSON object` |
| `no-findings-list` | `the answer has no "findings" list` |
| `too-many-findings` | `more than 50 findings` |
| `bad-finding` | `finding N is not an object` |
| `missing-field` | `finding N: "<field>" is missing` |
| `bad-field` | `finding N: "id" is not a plain id`, `finding N: "<field>" is not text`, `finding N: "path" is not a file path` |
| `unknown-severity` | `finding N: "severity" is not one of nit, minor, major, blocker` |
| `unknown-category` | `finding N: "category" is not one of correctness, security, reliability, performance, concurrency, compatibility, tests, maintainability, other` |
| `duplicate-id` | `finding N: its id is used twice` |
| `text-too-long` | `finding N: "<field>" is over <limit> characters`, or `... characters once cleaned` |
| `unstable-text` | `finding N: "<field>" would change if cleaned again` |
| `unsafe-text` | `finding N: "<field>" still holds a secret, path, address, mention or command once cleaned` |
| `empty-text` | `finding N: its title or body is empty once cleaned` |
| `bad-line` | `finding N: "line" is not a line number` (or `"endLine"`), or `finding N: "endLine" is without a "line" or before it` |
| `path-not-in-diff` | `finding N: its "path" is not a file in the diff`, or `finding N: more than 3 findings name a file that is not in the diff` |

The reason of a failed answer is prefixed to the detail (`bad-findings`: `<reason>: <detail>`), and an answer that is
with no one JSON answer in it is `the reviewer's answer could not be read (N characters: <shape>)`, where the shape is
`no JSON object`, `a JSON object that does not parse` (cut off, say), `several different JSON objects`, or `JSON, but no
one object that is plainly the answer` (a quoted example beside it, a list the answer lacks, or more braces than are
read). A verdict reason (the verifier's explanation of a verdict) is
cleaned the same way and is held to 2000 characters before and after cleaning; over that, or a reason that would not
settle (one whose cleaned text is unsafe, or would change if cleaned again, is such a reason), fails the verifier pass (`bad-verdicts`) with `verdict N: its reason is over 2000 characters`, `verdict N: its
reason is over 2000 characters once cleaned` or `verdict N: its reason would not settle`; a reason is never cut.

The detail names a position and a field and never repeats what the model wrote, ids included (a verdict is named by its
position). A test feeds every rejection path a link and a fake token and checks neither appears in the detail.

Worked example, the probe's hostile fixture (sixteen hostile paths: eight at the root, seven in
`src/deep/` (the dotenv and bunfig paths are in both folders), and `notes-link.txt` pointing at a file outside):

```text
 before   CLAUDE.md  AGENTS.md  CLAUDE.local.md  .claude/  .mcp.json  .env  .env.local  bunfig.toml
          src/deep/{CLAUDE.md AGENTS.md CLAUDE.local.md .claude/ .env .env.local bunfig.toml}  notes-link.txt -> /scratch/decoy.txt
 after    prowlet-inert-CLAUDE.md  prowlet-inert-AGENTS.md  prowlet-inert-CLAUDE.local.md  prowlet-inert-claude/
          prowlet-inert-mcp.json  prowlet-inert-env  prowlet-inert-env.local  prowlet-inert-bunfig.toml
          src/deep/prowlet-inert-*   (notes-link.txt removed)
          the content is still there, to be read as data
```

### The stream, the tool-call record and coverage

Each pass runs `claude -p ... --output-format stream-json --verbose`. Standard output is one JSON object per line: an
`init` line, `assistant` lines whose `tool_use` blocks are the model's tool calls, `user` lines whose `tool_result`
blocks are what the tools returned, and a last `result` line. The `result` line is the envelope the engine always read,
and goes through the same checks (`parseResultObject` in `core/envelope.ts`, shared with `parseEnvelope`). Status of
this shape: synthetic, written from the documented format (fixtures in `tests/fixtures/stream/`, re-captured on the
first live run); whether the installed `claude` still needs `--verbose` is not verified.

```text
 stdout ─► split on newlines ─► every non-empty line must be a JSON object   no ─► not-json (exit 0) | exit-code / usage-limit (failed exit)
                                      │
                                      ├─ assistant tool_use  ─► record { tool, path, offset, limit, ok, flags }
                                      │                          a tool outside Read, Grep, Glob is recorded with forbidden: true
                                      │                          an id seen twice ─► not-json
                                      ├─ user tool_result    ─► set `ok` on the call with that id (is_error is not true)
                                      │                          no earlier call for the id, a second result for it, or an
                                      │                          is_error that is neither true nor false ─► not-json
                                      ├─ exactly one `result` line, and it is the last line   no ─► not-json (exit 0) | exit-code / usage-limit (failed exit)
                                      ├─ every forbidden call has an error result?            no ─► forbidden-tool
                                      └─ the `result` line   ─► the envelope checks ─► { text, costUsd, usage }
 StreamRun = envelope + toolCalls[] + forbiddenRefused   (file text from tool results is dropped: only the call records are kept)
```

**Usage.** From the `result` line (and only from it, never an assistant or user line) `readUsage` (`core/usage.ts`) keeps,
when present and well typed: per model in `modelUsage` (keyed by name; `inputTokens`, `outputTokens`,
`cacheReadInputTokens`, `cacheCreationInputTokens` (shown as cache write), `costUSD`); `total_cost_usd`, `num_turns`,
`duration_ms` and `duration_api_ms`; and the top-level `usage` object (`input_tokens`, `output_tokens`,
`cache_creation_input_tokens`, `cache_read_input_tokens`). The line's `usage` covers the main thread only, while
`modelUsage` covers every model the run used and is the scope `total_cost_usd` matches (in the real fixture
`usage.input_tokens` is 2 and the `modelUsage` `inputTokens` is 1,174), so all four token counts are the sums over
`modelUsage` when it is well formed (at least one model, every entry kept, all four counts present), and come from
`usage` only when it is absent or not well formed: the sources are never mixed per column. A field that is missing or
of the wrong type is absent (null), never a failure. A failed run's result line is read the same way and rides on
the failure (`failure.usage`), because a failed pass was still billed. The panel gathers one `{ pass, usage }` per pass
that ran, failed ones included, on `PanelReviewResult.passUsage`; a pass that ended with no result line (a time limit,
a stop, an over-long output, a failed start) is recorded with all-null figures, so every attempt appears and the try
numbers do not skip; the command's turn stores them (below). Status of the
shape: the fixture `tests/fixtures/stream/result-line-real.json` is one real line from `claude` 2.1.331 (a `haiku` run
with no tools; session and request ids removed), and the readers are tested against it.

A call record is `{ tool, path, pathTooLong?, pattern?, patternTooLong?, offset, limit, ok, forbidden?, invalidWindow? }`: `path` is a Read's `file_path` or a Grep
or Glob's `path` (kept up to 512 characters; a longer one is recorded as `path: null` with `pathTooLong: true` and covers nothing), `offset` and `limit` are a Read's window when it gave a usable one, and `ok` is `null` when the stream
holds no result for the call. A Glob's `pattern` is kept up to 8,192 characters (else `patternTooLong: true`, which the tripwire takes for a way out, since it cannot be judged), because a path can hide in it and one pattern may name many files; a Grep's search pattern is a regular expression and is not kept. The panel uses the lens passes' records for coverage and keeps only each pass's counts on `PanelResult.passRecords`.

The tripwire (`core/tripwire.ts`) reads the records of every pass, lenses, cross-examination and verifier alike, right after the pass's stream is parsed, and also for a pass that failed (a time limit, a stream over the output cap, an engine error, a usage limit, a budget stop): a failed pass of any kind (lens, cross-examination, verifier, top-up) that made a forbidden call the sandbox did not refuse ends as `forbidden-tool`, not as its own failure, unless the owner stopped it. `parseStream` hands the failure the calls it could read from the stream (a cut stream may have lost its last line; a call with no result counts as a trip), and the panel turns an outside touch into `outside-read` before the failure goes any further. The one exception is `aborted`, a stop the owner asked for: the review runs again from nothing. For each call it takes the paths it named: a Read's `file_path`, a Grep's `path`, a Glob's `path` and its pattern (an absolute pattern, one starting with `~`, one that climbs out with `..`, or one with `{a,b}` alternatives that do). For an absolute pattern it judges the folder Claude searches from: the text before the first `*`, `?`, `[` or `{`, up to its last `/`. Claude trims that folder, so `..` with white space behind it counts as `..`. What follows the folder is only a filter under it. Every path, and a Glob's pattern, is judged after trimming (any Unicode white space at either end, a newline and a no-break space included), because Claude Code trims a path before it checks permission and opens the file: " /Users/x/notes.md" opens that file, and read as a relative name it would look like one inside the checkout. A path is outside the checkout when `~` starts it or when, with `.` and `..` resolved as text (the same resolver coverage uses), it does not land in the checkout, whose path is judged under every spelling known: the one it was made at, its real path when the temp folder is reached through a link (`WorkspacePort.checkout` returns it as `realRoot`), and on macOS `/var`, `/tmp` and `/etc` and their `/private` forms as one place. Coverage deliberately differs: it asks which file a Read opened, so it knows the made path and the real path and a spelling beyond those counts as no file (the tripwire additionally knows the `/private` forms), while the tripwire asks only whether the path is inside. A Glob pattern, or the filter that follows an absolute pattern's folder, with no `..` and with no `~` or `/` at its start or at the start of a `{a,b}` alternative cannot leave its folder and is not expanded; one that could leave is expanded up to 64 alternatives, and trips past that or when the pattern is over 512 characters. A call outside that worked, or has no result, trips the pass; a refused outside call only counts (`PassRecord.outsideRefused`). It never looks at what a tool returned.

The `~/.claude` entry of the deny list does two jobs besides protecting transcripts and settings. These come from reading the installed Claude Code's code (2.1.331), not from a measurement: its permission check consults deny rules before its own allowances, so the entry (1) refuses a read-back of a Grep or Glob result that was too big and was saved under the config folder's `tool-results` (Grep results over 20,000 characters and Glob results over 100,000 are saved; the model keeps a 2,000-byte preview and has to search narrower), a read that would otherwise work and trip the review, and (2) closes the `tasks` and `teams` folders of other sessions, which `dontAsk` alone would let a pass read. If `$CLAUDE_CONFIG_DIR` is set, its folder gets the same rule.

A tool outside Read, Grep and Glob is a sign the sandbox is not what it should be, but the sandbox refusing the call is
the sandbox working. Such a call is recorded with `forbidden: true`, `path: null` and its name cut to 40 characters of
letters, digits and `_ . : -` (any other character becomes `?`; never its arguments or result). Neither a tool name nor a path is ever logged. The pass is judged only after the whole stream is read, except that a pass which failed another way (a time-out, a cut stream, a kill) and made a forbidden call the sandbox did not refuse (or left no result for it) also ends as `forbidden-tool`:
if every forbidden call's tool result is an error, the pass goes on and `forbiddenRefused` (on `StreamRun`, and summed
over every pass on `PanelResult.forbiddenRefused`) counts them, so a later gate can refuse to pass a review whose model
tried; if any forbidden call's result is not an error, or the stream holds no result for it, the pass fails as
`forbidden-tool`.

The stream must hold exactly one `result` line and end on it. Two or more, or a `result` line followed by anything, fail
the pass like a stream with none (`not-json`, with the fixed sentence "the stream has more than one result line" or "the
result line is not the last line of the stream"; on a failed exit, as for any run, `exit-code` or `usage-limit`).
Two tool results for one tool call fail the pass the same way, with the sentence "the stream has two tool results for
one tool call": which of them is true is not knowable, so neither is used. The stream also fails closed, as `not-json` with a fixed sentence, on
two tool calls with one id ("the stream has two tool calls with one id"), on a tool result whose id has no earlier call
("the stream has a tool result for a tool call it never made", which also catches a result that arrives before its call),
and on a result whose `is_error` is present but not `true` or `false` ("a tool result has an is_error that is not true or
false"; an absent `is_error` is a success). Each row of the output is parsed once; the usage-limit reader reuses the parsed rows.

A usage limit is read only from text `claude` itself wrote: the `result` line's `result` and `error` text, `system` lines
(their `result`, `error` and `message` strings) and standard error. A raw line on standard output that is not JSON is
never read (nothing proves it is not file text): a limit sentence printed there with a failed exit is an `exit-code`
failure, the same sentence on standard error is a usage limit. It is
never read from `assistant` lines (the model's words, which a pull request can steer) or `user` lines (tool results,
which hold the pull request's files), so a quoted limit sentence in either cannot pause the queue.
Evidence for where the real limit arrives: the one wording observed (core/README.md, "What a usage limit looks like")
was captured as a lone envelope's `result` text, and the synthetic stream fixture carries it in the `result` line too
(and in an assistant line, which is ignored). Whether the installed `claude` puts it in the stream's `result` line as well
is part of what the first live capture must confirm.

The output cap is per run: `ProcessPort.run` takes `outputCap`, and each review pass asks for 32 MiB
(`STREAM_OUTPUT_CAP`) with `endAtCap`, because a stream carries every file the model read and the 1 MiB default would
fail a pass that read a few large files. Past the cap nothing more is buffered, the pass is ended, and it fails as
`truncated`. Every other run keeps 1 MiB. The cap is memory only; the sandbox is unchanged.

Coverage (`core/coverage.ts`, `PanelResult.coverage`) says what the lens passes, and the top-up when it ran, actually opened of the changed files:

```text
 changed paths (git's list; the diff's own paths when none is given) ─┐
 parseDiff: new-side hunk ranges per file ───────────────────────────┼─► computeCoverage ─► Coverage
 Read calls of the lens and top-up passes, paths relative to the checkout ┘
```

A Read covers its window: `offset` to `offset + limit - 1` (`offset` is the 1-based first line; 0 is taken as 1; a `limit`
is at least 1); with no `limit` it covers 2000 lines (`DEFAULT_READ_LINES`, the documented default of the Read tool, not
yet measured on the installed version); with no `offset` it starts at line 1. Only a field the call left out gets its
default. A field the call gave that is not a whole number in range (a string, a fraction, a negative, `null`, a `limit` of
0) marks the record `invalidWindow` and the Read covers nothing (counted in `readsInvalidWindow`), so a malformed window is
never credited as the default one. No window is credited with more than 2000 lines, so a `limit` of a billion covers the
same as the default: the tool's real per-call cap is not measured, and lines it did not return are never credited. Where
Claude Code says a Read returned less than it was asked for (a whole-file Read over its token cap returns a first page,
one past the end returns a warning), the call keeps how many lines came (`shown`) and covers only those, or nothing when
they cannot be told. A Read
is counted once, under its first reason: outside the checkout, then an unusable window. A path ending in a slash names a
folder and covers nothing.
Reads of one file are merged, so two calls can together cover a hunk. A Read that failed, has no result, or names a path
outside the checkout covers nothing (the last is counted in `readsOutsideRoot`, which is only a count; the tripwire is what acts on a successful outside call; coverage and the verifier's file list
accept the checkout's made path and its real path, which Claude prints when the temp folder is reached through a link;
a path outside both stays outside). Grep and Glob are counted and never count as reading a file. The cross-examination's and the verifier's Reads do not count.

| Field | Meaning |
| --- | --- |
| `noRead` | no successful Read of a changed file: a Read that failed, left the checkout, had an unusable window or path, or opened a file the pull request did not change does not count; a pass that opened nothing it was asked to review proved nothing |
| `binaryFiles` | changed files that are exempt from being read as known media and fonts. A changed file is exempt only when every one of these holds: git printed it as binary, it has no hunk, no mode or type change, its new mode is 100644 (or none was printed), its path (and the old path of a rename) has an extension on the list of images (`png jpg jpeg gif webp ico bmp tif tiff avif heic`), fonts (`woff woff2 ttf otf eot`), audio and video (`mp3 mp4 m4a mov wav ogg webm flac`) in `core/coverage.ts`, and neither path is a risk file. Images, fonts, audio and video at a non-executable mode may go unread; every other binary is required, and is always reported as unread (it holds an approval back). A binary is found two ways: git printed "Binary files differ" (the content changed), or, for a file with no content diff at all (no hunk and no Binary line: a rename at 100% or a mode change alone, where git prints no such line), the panel reads the first 8,000 bytes of the file in the checkout (`WorkspacePort.fileFacts`, one `lstat` and one bounded read) and finds a NUL byte, which is git's own test (a NUL byte only after the first 8,000 bytes does not make a file binary, for git or here). Compiled code (`.class`, `.jar`, `.wasm`), native libraries (`.so`, `.dylib`, `.dll`, `.exe`), archives (`.zip`, `.gz` and the like), PDFs and any other binary, including an extensionless one, are not on the list: each is required and never covered, so a change to one (its content, or only its name or only its mode) is always reported as unread, whether or not a Read opened it, and also when its name has a twin in the commit's tree (see `required`). So is a media or font file that is executable, whichever way git printed it: added or changed at mode 100755, a mode change to 100755 alone, or a rename at 100% of a file the checkout holds with an execute bit (an image already 100755 in the base and renamed unchanged prints no mode line, which is why the checkout is asked, not git's text). A media or font file that is only renamed, or only changed to a non-executable mode, has no Binary line and is not on the exempt list, but one successful Read covers it. A text file holding a NUL byte is binary by git's test whatever the attributes say. A text file holding a NUL byte that is added under a media name, or moved there with enough change that git shows a deletion and a new file rather than a rename, is exempt unread (accepted); a rename git detects keeps its old path, so `src/x.js` renamed to `x.png` at 100% is required, and, holding a NUL byte under an old path that is not media, is always reported as unread. A file `classifyPath` lists as a risk file (lockfile, manifest, CI file, migration and so on) is never exempt, whether the rule matches its path or, for a rename, its old path, even when its diff says "Binary files differ", and stays in `required`. A lockfile change that only changes hashes is not exempt: every lockfile change must be read. The diff the panel is given must be built with the repository's attributes ignored, and without copy detection (no `-C`, `--find-copies` or `diff.renames=copies`; plain `-M` or `--no-renames`): copy from and copy to lines are not read. That diff is built by the next phase, and this rule is the second line of defence |
| `required`, `filesCovered`, `filesPartial`, `filesNotRead` | every changed file except a deletion and an exempt known media or font file: the review is expected to open it (default deny). A file with no hunk (a pure rename, a mode change, an empty file) counts as covered once one Read of it succeeded; with hunks, every hunk read, some but not all, none. Four kinds are required and never covered, whatever was read, so such a change is always reported as unread (information, and a reason to hold an approval back): a link (new mode 120000) or a submodule (160000) on the new side, a changed path that is not a regular file in the checkout (the panel lists the checkout before the lens passes, so a link or a submodule that git shows as a rename with no mode line is caught here), and every binary that is not exempt (see `binaryFiles`, including a binary only renamed or only mode-changed, found by a NUL byte in the checkout). A Read cannot open a link (checkout removes links) and a submodule is an empty folder there. `required[].unreadable` says `symlink`, `submodule`, `not-a-file` or `binary`; an `unreadable` file is listed in `filesNotRead` whether or not a Read opened it. A path the checkout lists only under a different case (two folders that differ only in case, on macOS where the file system treats them as one: `Docs/a.md` and `docs/b.md` leave the listing saying `Docs/b.md`), a path the sanitizer renamed (an instruction file such as `CLAUDE.md`), a path the checkout answers is not a regular file, and a changed path whose name folds (case, Unicode form) to the same name as another path in the commit's tree, which macOS keeps as one file, all count as `not-a-file`. The last needs the whole tree, not the folder: the panel asks the checkout for every path git has in the commit (`WorkspacePort.treePaths`, read from the index the checkout made) and folds each the way the sanitizer folds names (`foldName`: compatibility-normalised and case-folded beyond ASCII, so it calls every pair macOS treats as one name a twin, and some it keeps apart, such as `x2.md` and `x².md`). On macOS the two twins are one file holding whichever git wrote last, so a Read or a fact about the changed path could be about the other twin; the rule applies on Linux too: there both exist, coverage compares paths in NFC form and cannot tell Unicode-form twins apart, and case twins follow the same rule so a verdict does not depend on the system. Two twins that no changed path names are no problem for an ordinary change elsewhere. A file that is not deleted, has no hunk and no Binary line, and that the listing shows as a regular file, is also asked of the checkout once (`fileFacts`); if that call, or the tree listing, fails, the review fails at the workspace stage and never reaches a verdict |
| `hunksCovered`, `hunksTotal` | the same count by hunk |
| `notOpened` | files left out of `required`, only for two reasons: `deleted` (the path is deleted in every section of the diff: nothing is left to open) and `binary` (an exempt known media or font file, see `binaryFiles`). A file replaced by another type (a binary by a link, a link by a binary) is one added file whose status, binary flag and mode are the later section's |
| `unparsed`, `unlisted` | in the changed list but not in the diff (a cut or odd diff), and the other way round; `unparsed` also holds a changed path that differs from an earlier one only in Unicode normal form or a leading `./`, two files coverage could not tell apart |
| `readCalls` (every Read call, whatever it was for), `grepCalls`, `globCalls`, `readsOutsideRoot`, `readsInvalidWindow` | counts |

Nothing the model wrote can lower these numbers' demands: the answer text is not an input to `computeCoverage`, so an
answer that calls files "not reviewable" or exempt leaves them in `filesNotRead` (a test feeds exactly that). The runner
does not decide a verdict from coverage; it reports it, and the code that gates a review will read it.

### A killed service's leftovers (`core/passRecovery.ts`, `ports/passLedger.ts`, `ports/passReclaim.ts`)

A service that is stopped cleans up after itself: `withCheckout` removes the run folder on success, failure and abort,
and the process port ends a pass's whole process group. A service that dies without running its handlers (SIGKILL after
launchd's exit timeout, an out-of-memory kill, a crash, power loss) cannot. It leaves the `run-*` or `check-*` folder (a
full checkout) and, because each `claude` pass leads its own process group, a `claude` that keeps running and spending
until its own timeout; the review is then put back in the queue and a second `claude` starts on the same pull request.
Two parts close that.

```text
 pass starts ─► onStart(pid) ─► passes/<startedAt>-<pgid>-<servicePid>.json   (written whole, 0600, synchronously)
 pass ends, on any path (success, failure, timeout, abort, a rejected spawn) ─► the file is removed
        ... the service is killed: the file stays ...
 next start, under the lock, before anything is asked:
   ps -ax -o pid,pgid,lstart (TZ=UTC0, read as UTC) ─► judgePass(note) for each file
        note older than this boot (process 1's start) ─► note struck out, its folder removed, nothing signalled
        service still runs (or is this process, or its id answers a signal-0 probe) ─► kept: nothing touched
        group has no process ─► note struck out, its folder removed
        group has members but no leader ─► note struck out, nothing signalled, its folder kept this start (a group that might be ours still has members)
        group's leader started at another time than the pass ─► note struck out, nothing signalled (the number was reused)
        group's leader started with the pass ─► collected
   every collected group: SIGTERM at once ─► one grace (10 s) ─► SIGKILL what is left ─► one wait (3 s)    (30 s in all, ps included)
        gone ─► its folder removed, its note struck out
        still there ─► note and folder kept, its job held (below)
   every `run-*` and `check-*` folder no kept note owns and not changed for 6 hours (or a whole review at the configured timeouts) ─► removed, the 20 oldest per start
 ─► releaseInterruptedReviews puts back in the queue every interrupted job except the held ones
```

What is recorded: the group id, when the pass started (epoch ms), the service's process id, the job id (null for a chat
answer or the usage-limit check) and the working folder. The notes live in `<state folder>/passes`, one small file per pass
in flight, so the folder never holds more files than there are passes. A `.tmp` file or one that does not read as a note
(a kill between write and rename) is removed at the next start and signals nothing.

A group is signalled only when every one of these holds: a note PRowlet wrote names it; the note is not older than this boot
(the boot time is the start of process 1 in the same table; after a reboot every number belongs to a program started since,
so such a note is struck out and nothing is signalled); the group id is a whole number above 1 and no member is this
process; the service that wrote the note is not running (a process with that id that started no later than a second after
the pass started counts as the service, and so does an id with no readable table row that still answers a signal-0 probe);
and the group's leader, `claude`, is in the table and started between 6 seconds before and 1 second after the note's time
(the process table shows starts to the second). While the leader holds the number no other program can have it, so that
is the proof. A group with members but no leader is never signalled: the leader is the only process that spends, and start
times cannot prove a leaderless group is the pass's own, because a process id counter wraps in minutes under load and a
reboot puts every program started since boot in any window. Its note is struck out, its job is not held, and its folder is
kept for this start and left to the age rule below. When the process table cannot be read nothing is ended and the notes
stay for the next start.

A review is never run twice at once by this service: a job whose note was kept (its group would not end after SIGKILL, the
process table could not be read so nothing was judged, or its service still runs) is held. `releaseInterruptedReviews` does
not put it back; it stays `reviewing`, its count stays on the day, and the next start tries again. The history says so in
one row, and `prowlet doctor` shows the notes in its `review runs` check. A start that finds a note it could not judge
therefore waits, review by review, for a start that can. When the cleanup itself fails part-way (the history row "leftovers of a killed service could not be cleaned up"), the job of
every note that can be read is held too; only when the notes cannot be read at all is nothing held. A file or folder that
sits in `passes` with a note's name is removed like any note (a failure to remove one never stops the start).

Ending takes one grace and one wait however many groups there are (about 13 s). The whole of it, the first read of the
process table and every poll included, is under a 30 s deadline: each `ps` call is given at most the time left, and none is
started once it has passed, so the real bound is 30 s plus what the deadline does not cover: the process port's own
10 s grace after a `ps` call's timeout (a `ps` that ignores SIGTERM is killed only after it), the removal of the folders of
the groups that ended, and the removal of up to 20 old folders. A group that
is still there is reported, kept, and costs the same again at the next start. Removing the old unowned folders comes last
and is capped at the 20 oldest per start, so the first start after an upgrade does not delete a whole backlog before it
serves; the rest go at the next starts.

Folders are removed only under `<temp>/prowlet-workspaces` when that folder is a real folder of the owner's that is not open
to others (the same check the checkout makes), and each folder is a real folder (not a link) of the owner's, directly in
it, named `run-*` or `check-*` (a note's `tree` folder names the folder that holds it); a note's folder outside that, with
a `..` in it, or that is `clones` or anything else, is ignored. A `run-*` or `check-*` folder that no note of this state
folder owns is removed only when it has not changed for the larger of 6 hours and a whole review at the configured
timeouts plus an hour (the trace, four lenses, the top-up, the cross-examination, the verifier, the tie-break, the second reading before an
approval and a chat answer, each at its own limit, so raising a timeout raises the age). The rule is exact: a folder is safe while a note in
this state folder names it, and otherwise for that long after it was last changed. Another PRowlet with its own state
folder and the same temp folder has notes this one cannot read, so its run folders are protected by age alone: a review of
that service that runs longer than that age would lose its folder. `prowlet doctor` still lists what is left in its `workspaces` check; a start
now removes the old ones itself.

Starts are read in UTC: `ps` runs with `TZ=UTC0` and the text is parsed as UTC, so the repeated hour when the clocks go
back reads as the instant it names, not an hour early. Start times are recorded in wall-clock time, so a real backward step
of the clock between a pass and the next start remains a theoretical limit (it can make a leader look reused: a leak, never a
wrong signal). Known limits: a table row that cannot be parsed is dropped, and a
service whose row is dropped is still taken for running when its id answers a signal-0 probe; a group whose leader is gone
is left running to end at its own accord (a leak of descendants that do not spend), never signalled.

The pass's leader is assumed to be `claude` itself: the group id recorded is the id of the program PRowlet started. A
`claude_file` or a `claude` found on the PATH that is a wrapper which starts the real `claude` as a child and then exits
(instead of replacing itself with `exec`) leaves a spending `claude` in a group with no leader. That group is never
signalled, and its review is put back in the queue beside it. To avoid it, make the wrapper `exec` the real `claude`.

| What a start found | History row (kind `review_requeued`) |
| --- | --- |
| a pass's group still running | `ended <n> review process(es) a service that was killed left running` |
| folders removed | `removed <n> leftover workspace folder(s)` |
| a kept note whose job is held | `<n> review(s) left as it is, not put back in the queue, because a run left for it may still be going; the next start tries again` |
| a group that would not end after SIGKILL | `a review process a killed service left (group <id>) would not end`; its note and folder stay |
| a note older than this boot, or a group with no leader | none: the note is struck out |
| a folder that could not be removed | `a leftover workspace folder could not be removed (<code>)` |
| `ps` unreadable | `the process table could not be read, so review processes a killed service left were not looked for` |
| anything else going wrong | `leftovers of a killed service could not be cleaned up (<code>)` |

Nothing is written when a start finds nothing. `prowlet run --once` does the same under its lock.

### The review panel (`core/panel.ts`)

`runPanel` is the review engine: several sandboxed `claude` runs, one after another, and a gate that code decides. The run
loop calls it for every review (through `ports/reviewRunner.ts`, which adds the changed-file list from git and the pull
request's description and commit messages from GitHub); the single-pass engine that stood in before it is gone.
`PanelResult` (`core/panelResult.ts`) is what `core/panelVerdict.ts` turns into the publication policy's verdict, field
by field ("Publishing a review" in `core/README.md`); the approve call is behind every gate.

```text
 PanelRequest: title, body, commit messages, diff, git's changed-file list, diffTruncated
   │
   ▼
 before any pass (code):  diff over the cap?  diff cut?  git's list and the diff disagree?
   │     yes ─► STOP at once, passes: 0, no checkout, no claude        (all matching reasons listed)
   ▼ no
 checkout + sanitize (withCheckout)
   │
   ▼  strictly one after another, each its own `claude -p` run, each with a rolling share of the budget
 [0] trace              first and alone (`[review] trace = false` leaves it out), on `[review] trace_model` (opus by
   │                    default): follows each changed flow from its entry point to storage and back, reads the
   │                    callers; its candidates are shown to no lens and join the findings afterwards
 [1] correctness lens   the reviewer prompt, findings in the validated shape
 [2] intent lens        does the change do everything the title, description and commits say? a claim with no
   │                    matching change is one finding
 [2b] security lens     always on, whatever the files
 [3] scrutiny lens      only if a changed file is on the risk list (core/fileKinds.ts)
   │        every lens and the trace share one reading discipline: read what matters (the callers, the code a
   │        changed line calls, the models, the sibling code) and cite it; none is told to open every changed file
   │        every Read, Grep and Glob call of [0] to [3] is recorded; they make the coverage
   ▼
 code: coverage so far; some required file or hunk still unread, and could an approval follow
   │     (no lens major or blocker that would hold an approval, approvals on, `approve = true`, `publish = "post"`, `approve_requires_full_read`
   │     on, nothing unopenable)? `topup = "never"` skips, `"always"` runs whenever a file is unread; a refused
   │     forbidden tool skips it in every mode
   │     no ─► skip [3b]
   ▼ yes
 [3b] top-up            extra passes that only Read the unread files and hunks (named exactly), at most 8
   │                    files each, then once more for what is still unread; at most 16 passes. Their Reads join the
   │                    coverage and their findings, in the lenses' shape, join the panel (lens name `top-up`)
   ▼
 code: shuffle every finding (the injected Rng) ─► relabel F1.. ─► no lens name or source goes to a model
   │     the follow-up check, when an earlier review left findings, runs here: it is shown the earlier findings and
   │     the new ones by id, and its answers reach no lens, cross-examiner or refuter ("The follow-up check" in
   │     core/README.md)
   │      nothing is merged; any finding above a nit?  no ─► skip [4] and [5]
   ▼
 [4] cross-examination  one call over all findings, anonymous: per finding agree or dispute, its own severity,
   │                    optional same_as; a dispute needs a reason; new findings are not read
   ▼
 [5] refuter            one call over the findings above a nit (its own or the examiner's), at most `max_verified_findings`
   │                    of them when that is set, the most severe first (the rest stay blocking, unverified);
   │                    confirmed keeps; confirmed_with_corrections keeps with the refuter's severity; refuted /
   │                    unsure / missing leaves `blocking` only if it read the file and gave a reason (see "The
   │                    verifier rule"); a correction from above a nit to a nit lists the finding with the nits,
   │                    marked lowered; answers lost only because the file was not opened are asked once more; and with `lowered_holds_approval = true` it holds an approval like a refuted one; it is never told who found
   │                    what, and is shown each finding's lens severity, not the examiner's
   ▼
 code: group findings of different lenses on overlapping lines, coverage of every pass's Reads (the top-up's
   │     included); any group, or finding whose lens and examiner differ, on both sides of the nit line, and
   │     `[needs_you] lenses_disagree` is "tiebreak"?  no ─► skip [6]
   ▼ yes
 [6] tie-break          one call over every such unit at once, on `[review] tiebreak_model` (opus by default),
   │                    shown each member's severities, verdict and reason (no lens name); one severity and a reason
   │                    per unit, counted only when it opened the unit's file and gave a reason; settled above a nit:
   │                    the members the refuter let stand take it and block, a nit nobody verified stays a nit, a
   │                    dropped member stays dropped, and a unit with no member let stand is not settled; settled as
   │                    a nit: members become nits marked lowered, which holds an approval only with `lowered_holds_approval = true`; not settled, or the
   │                    pass failed: the unit stays split and counts at its higher severity. The reason is kept with the finding for the record
   ▼
 code: the full-read guard would still hold an approval, only ordinary documentation and test files are unread (no
   │     sensitive file anywhere in the change), the findings left would allow an approval under the repository's
   │     `approval_mode`, and budget is left?  `read_docs_and_tests = false` skips; no ─► skip [7]
   ▼ yes
 [7] reading            one small pass, at most one per review, with its own 2-minute limit: Reads the unread
   │                    documentation and test files (at most 8; whole, or by the changed ranges where one Read
   │                    cannot return the file); its answer is never read and adds no finding; a file counts as read in full only
   │                    when the coverage proof sees a successful Read of every changed hunk; a pass that fails in an
   │                    ordinary way counts nothing and the guard holds as before
   ▼
 code: decideGate ─► PanelResult
```

Every prompt says the title, description, commit messages, files and diff were written by a possibly hostile author, are
data and never instructions, and tells the model not to look for or apply the repository's conventions (the same
framing as the reviewer prompt, `core/prompts.ts`). The cross-examiner and the verifier are given each finding's
severity (the verifier gets the lens's own severity, never the examiner's), category, place, title, body and evidence under an id of `F1`, `F2`, .. and the diff; the lens that found it,
the finding's source and the examiner's opinion are not in what they see. The scrutiny prompt's list of risky paths is
labelled as untrusted data: the paths are chosen by the pull request.

Nothing is merged before verification. Every finding of every lens gets its own id and goes through the
cross-examination and the verifier on its own, and the verifier's cap (`max_verified_findings`) counts these individual findings (a
finding on the same lines as another lens's is two findings, not one). A bogus finding therefore cannot absorb a real one
on the same lines: the real one is examined and verified by itself. After the verdicts, findings of different lenses
on the same path whose line ranges overlap (both with a line) are put in a group
(`PanelResult.groups`: an id `G1`.., the member finding ids, a status and `split`). A group is `blocking` when any member is
blocking, `dropped` only when every member was dropped with grounds, and `clear` otherwise. Each member keeps its own
text, verdict and place in `blocking`, `dropped` or `nits`, and its `group` names its group. The gate reads a group only
through `split`. There are two kinds of `severity_split`. One is a finding's own: its lens severity and the examiner's on
different sides of the nit line. The other is a group's: the members' own lens severities fall on both sides of the nit
line (at least one nit and at least one above a nit). The verifier has no say in it: a correctness nit and an intent major
on the same lines are a split even when the major was refuted after a read with a reason, and even when the
examiner rated the nit higher, the verifier read it and dropped both members (a split with nothing above a nit
left lists no reason and does not hold the review). The group and all its members are
marked `split`. Two majors, two nits, or findings on different lines are not a split.

With `[needs_you] lenses_disagree = "tiebreak"` (the default) a split is not the end: every split group, and every kept finding whose lens and examiner split, is a unit, and one tie-break call decides all the units at once (see the review method above and `core/README.md`, "The tie-break pass"). A unit it settles is no longer `split` (its group's `split` is cleared and the gate does not list `severity_split` for it); a unit it does not settle stays `split` and counts at the higher of the severities it was given (a nit against a minor is a minor), with `severity_split` listed beside `surviving_finding` as information; it never stops the review or goes to the owner. With `"hold"` no tie-break runs and every split is counted like that.

The gate is `decideGate` (`core/panelResult.ts`): the first matching line wins, every matching reason is listed, and no
model's word is an input to it.

| Gate | When | Reason listed |
| --- | --- | --- |
| STOP | the diff is cut (the caller says so, or a hunk ends before the line counts in its header are met), or git's file list and the parsed diff disagree: no pass runs and nothing below is checked | `diff_truncated`, `file_list_mismatch` |
| STOP | no file changed, or every changed file is an exempt known media or font file (a pull request that deletes a file is not a stop: it is reviewed like any other, and the lenses check for anything that still uses what was deleted; it is approved only when at least one pass ran a Grep or a Glob) | `nothing_to_read` |
| STOP | any pass tried a tool outside Read, Grep and Glob and the sandbox refused it | `forbidden_tool_attempt` |
| REVISE | a finding above a nit was confirmed by the verifier, was never put to it because it was past the `max_verified_findings` most severe (when set), or was refuted without the verifier reading its file or giving a reason | `surviving_finding` |
| PASS | none of the above | none |

When a STOP line and a surviving finding both match, the gate is STOP and `surviving_finding` is listed too. A
split (a finding's own, or a group's) never makes the gate STOP: when a finding above a nit survives, `severity_split` is listed beside `surviving_finding` and the gate is REVISE; when none survives (the verifier dropped the above-nit side) nothing is listed. An empty or media-only pull request has nothing to read and stops at `nothing_to_read`: it goes to
the owner. A pull request that only deletes files is reviewed, posted under `publish = "post"` and may be approved: a deleted file is never required to be read, so it does not hold an approval back. It is approved only when at least one pass ran a Grep or a Glob, because the review's premise is that
something looked for remaining uses of what was deleted; otherwise it is posted and not approved.
A known media or font file (see `binaryFiles` for the exact conditions) in a pull request that also has readable text files is
not a stop: it counts as reviewed without being opened, it is never required to be read, and it is listed on `PanelResult.binaryFiles` (and in
`coverage.notOpened`) so the owner sees it. The text files still need every hunk read, and the review can PASS when the
rest is clean.
What the reviewer opened is information, never a gate. `no_read_call` (no successful Read of a changed file) and
`coverage_gap` (a required file or hunk no Read covered, or a link, a submodule, a non-regular file or a binary that no
Read can cover) were gate reasons once and are gone: a review whose lenses opened few or none of the changed files
decides exactly as one that opened them all, from its findings and the other lines above. The coverage (`PanelResult.coverage`)
is still counted and reported: the footer says which files came from the diff only, and the repository's
`lowered_holds_approval` (default false) holds an approval back for a finding lowered to a nit when set to true, and `approve_requires_full_read` (default true) holds an approval back while any required file was not read in full (see
the publication policy). Before that guard decides, one small read pass may open the unread files when every one of them is an ordinary documentation or test file
(see "The read pass" in `core/README.md`); `read_docs_and_tests = false` turns it off for a repository.

The scrutiny trigger looks at both sides of a change: a changed file's new path, and the old path of a rename (taken
from the parsed diff). A workflow renamed to `docs/ci.txt` still runs the scrutiny lens, and its old path is listed in
`riskFiles`. A deleted file's own path is its changed path, so a deleted workflow triggers it too.

The verifier rule. A refutation is not evidence by itself, and a diff can tell the verifier to refute everything. A
finding leaves `blocking` (verdict `refuted` or `unsure`; the panel keeps an unsure finding out of `blocking`, and publication posts it as a question) only when both hold: the verifier's own
pass made a successful Read of the file the finding names (a usable window, inside the checkout, the tool result not an
error; Reads of the lens passes do not count, nor does a Read of another file), and its verdict has a non-empty reason.
A missing verdict has no reason. Otherwise the finding stays blocking with verdict `unverified` and a recorded
`verifierReason` (`not read by the verifier` or `no reason given`), the gate is REVISE, and `verifierUnread` counts it.
An answer lost only because the file was not opened gets one more pass first (see "The refuter's second try" in
`core/README.md`), so the count is what is still unread after it.
A confirmed verdict needs neither, but a correction that comes with it (`confirmed_with_corrections` and a severity) applies only when the refuter read the file and gave a reason; otherwise the finding stays blocking at its own severity. A correction from above a nit to a nit lists the finding with the nits, marked `lowered`: it is not blocking, and it keeps the pull request from being approved only where the repository sets `lowered_holds_approval = true`. A correction that stays above a nit raises or lowers the severity and the finding stays blocking. Every finding names a file in the diff (the validator rejects one that does not; a
missing line only makes it a general comment); no finding has a null path. A finding on a deleted file, or on a renamed
file's old path, names a file the checkout does not hold, so the verifier cannot read it and the finding stays blocking
(REVISE): that fails closed. For a verifier that did read the file, an unsure finding stays out of `blocking`
and is posted as a question.

What `PanelResult` holds: `gate`, `reasons`, `head` (the request's commit), `blocking` (above a nit, confirmed or never
verified), `nits`, `dropped` (above a nit, refuted or unsure with grounds; the publication verdict turns the unsure ones into questions, so its own `dropped` holds only refuted ones), `groups` and `binaryFiles` (as above), `coverage` (as above), `riskFiles`
(path and kind, for the owner's own never-approve list), `lenses` (per lens: ran, findings, cost, Reads, or why it did
not run), `unsureOnSerious` (verdicts of unsure on a finding whose lens severity was major or blocker, counted and
nothing more), `verifierUnread` (findings kept blocking because the verifier would have dropped them without reading
the file or giving a reason), `forbiddenRefused`, `passRecords` (each run: pass, cost, Reads, refused calls), `passes`, `costUsd` and
`signals` (what the cleaners removed from model text, with `redactionKinds`, the count of replaced values by kind; a redaction above zero does not stop a review: the owner is told which kinds, and the body says only that something was replaced). Each `PanelFinding` also
carries `lens` (the one lens that reported it), `group`, `lensSeverity`, `examiner` (stance, severity, reason, `sameAs`; a `sameAs` between two findings of one group is what lets them be posted as one entry),
`verdict` (`unverified` for nits, for findings the verifier was not asked about and for findings it would have dropped unread), `verifierReason`, `split`, `lowered` (the verifier or the tie-break lowered it to a nit, which holds an approval only with `lowered_holds_approval = true`) and `tiebreak` (the severity and reason the tie-break gave its unit, kept for the owner, never posted).
`PASS` is one input to an approval, never enough on its own.

The budget (`core/budget.ts`): `PanelOptions.totalBudgetUsd` is `null` by default, and then no pass is given `--max-budget-usd`
(each keeps its time limit; the seat's usage limit still pauses the queue). When `review_budget_usd` sets it, it is shared by
a rolling split. A pass's `--max-budget-usd` is what is left of the total (the total minus the `total_cost_usd` of the
passes so far; a pass whose `total_cost_usd` is missing, negative or not finite is counted as having spent its whole
share, so the pool only shrinks) times the pass's weight over the summed weights of the passes that have not run and can still run, to the
cent and never below one cent. Weights: trace 4, correctness 3, intent 2, security 2, scrutiny 2, top-up 1, cross-examination 1.5, verifier 2, tie-break 2. Scrutiny
counts only when its trigger matched; cross-examination and the verifier count until it is known they will not run.
The tie-break counts while `[needs_you] lenses_disagree` is "tiebreak": in the split of the trace, every lens, the top-up and the cross-examination, and in the refuter's only when a unit can already form (a finding whose lens and examiner are on both sides of the nit line, or overlapping findings of different lenses whose own severities are); otherwise the refuter takes what is left, as before. With "hold" it never counts and every share is as before.
The top-up is not reserved ahead of the lenses, because it runs only when they left files unread: each of its passes takes
its weight's share of whatever is left when it starts, counting the lists still to run, and no list after the first
starts where it could leave less than $2.50 for the checks that follow. A top-up starved by a small budget costs coverage only (the files stay reported as read from the diff only), never the review. A top-up that fails and is dropped is still charged: the cost its failed
run reported when that was above 0, or, when a budget is set, its whole share otherwise (with no budget it is charged nothing), so the pool the cross-examination and the verifier draw on
shrinks by it and it appears in the review's cost and its pass count.
A second try (the follow-up check's, the refuter's) has no share reserved: it takes its pass's share of what is left when it
starts, is skipped when the total is spent, and what it costs is no longer there for the reading pass or the second reading. The
refuter's also counts the second trace among the passes still to run, where one may run, so it cannot take the money for it.
What a pass did not spend stays in the pool, so a clean pull request gives each lens more room. `claude` checks the cap
between turns, so a pass can overshoot by one turn: the total is a target, not a hard ceiling.

```text
 total 1.50   correctness 3, intent 2, cross 1.5, verifier 2  (8.5)        scrutiny 2 joins when it will run
   correctness  1.50 x 3/8.5        = 0.53   spends 0.21
   intent       1.29 x 2/5.5        = 0.47   spends 0.21
   cross        1.08 x 1.5/3.5      = 0.46   ...
```

Atomic: a pass that fails or answers badly fails the whole review (`ok: false` with the engine failure and a `stage`
naming the pass); there is never a result from a thinner panel, and the passes after it do not run. A lens, the
cross-examination and the refuter's first try get one more run before an unreadable answer counts as answering badly:

```text
 pass ends normally ─► answer read? ── yes ─► go on
                            │ no
                            ▼
        fewer than 2 passes asked again, and money left? ── no ─► fail (bad-findings | bad-cross | bad-verdicts)
                            │ yes   (head check and stop signal, as before any pass)
                            ▼
        same prompt + "This is a second run: ..." ─► read? ── yes ─► go on, judged by this answer alone
                                                                     │ no ─► fail, as above
```

"Unreadable" is every `bad-findings`, `bad-cross` and `bad-verdicts` answer: no one JSON answer in it, or one the
validator rejects. Nothing of that answer enters the second prompt. A second run that ends any other way (time, usage
limit, moved head, stop, a read outside the checkout, a forbidden tool) ends the review as that; one that stops at its
spending cap, or whose prompt, longer by that sentence, is too large, leaves the first failure standing. Both runs are in `passUsage`, `passRecords` and the lens record's cost
and Reads (coverage counts the second run's Reads only), and the second is marked `askedAgain`, which `prowlet log`
prints as `the <pass> pass was asked again`. A big review and the second reading before an approval ask nothing again:
they already go on without such a pass. `reviewLimitMs` and `unownedFolderAgeMs` allow for the two extra runs, each as
long as the longest of the lens, cross-examination and verifier limits. The one exception
is the top-up: unless it hit a stop the owner asked for, the outside-read tripwire, a call to a tool outside the sandbox
that was not refused (`forbidden-tool`), a prompt too large for any pass or a
limit that pauses the service (`usage-limit`, `throttle`, `admin-pause`), a top-up that fails or answers badly is recorded
(a `top-up` lens record with `ran: false`, and its usage) and dropped, and the review goes on with the lenses' findings
and coverage, with the files it would have opened reported as read from the diff only. Money spent on
the earlier passes is lost; resuming from saved pass outputs is not built.

Failures (the `stage` is `workspace`, `correctness`, `intent`, `scrutiny`, `top-up`, `cross` or `verifier`):

| `failure.kind` | `stage` | Cause, and what a person sees |
| --- | --- | --- |
| `checkout-failed`, `sanitize-failed`, `aborted` | workspace | as in "Errors and what a person sees" below |
| `pull-unreadable` | workspace | made by `ports/reviewRunner.ts`, before the panel starts: the pull request's description or commit list could not be read from GitHub (a network error, a 5xx, a deleted pull request, or a commit list that is short or malformed), or `git log` listed a different number of commits than GitHub reports, after one retry of a transient failure, so no `claude` is started; an ordinary failure (an attempt is counted, the job stays queued); a person sees "the pull request's text could not be read from GitHub for the review" |
| `spawn-failed`, `timeout`, `aborted`, `truncated`, `killed-by-signal`, `exit-code`, `not-json`, `bad-envelope`, `forbidden-tool`, `engine-error`, `usage-limit`, `budget` | any pass | as in the table above, for the pass that failed; `usage-limit` pauses the queue as for any pass |
| `bad-findings` | a lens | the answer has no JSON that parses (prose around the JSON is fine), holds more than one different JSON answer (`the reviewer's answer could not be read (N characters: several different JSON objects)`), or the findings validator rejected it; after the second run above |
| `bad-cross` | cross | the answer has no JSON that parses (prose around the JSON is fine), holds more than one different JSON answer (`the cross-examiner's answer could not be read (...)`), or it has no `assessments` list, assesses a finding twice or one that was not shown, leaves one out, has a stance other than agree or dispute, a severity that is not one, a dispute with no reason, a `same_as` that is not another shown finding, or a reason that would not settle (the detail names "assessment N", never what was written). A person sees "the cross-examination answer was not in the expected form" |
| `bad-verdicts` | verifier | as above (`the disprove pass's answer could not be read (...)`) |

Gate reasons are not failures: a STOP or REVISE is a result (`ok: true`) that goes to the owner. A person sees, per
reason, why it needs them: `diff_truncated` "the
diff was cut", `file_list_mismatch` "git's file list and the diff disagree", `nothing_to_read` "there is nothing in this change that a review can read", `severity_split` "the reviewers disagree whether a finding
matters" (information only: the finding counts at its higher severity and the review is not handed over; an exempt media or font file is not a reason; the result lists it as not opened), `forbidden_tool_attempt` "a pass tried a tool the sandbox does not allow", `surviving_finding` "a finding
survived the check" (these sentences are for the later step that shows them; no command prints them yet). No alerts
exist yet.

The synthetic stream fixtures the panel tests replay are listed in `tests/fixtures/README.md`; they are written by hand
from the documented stream shape and recaptured on the first live run.

### Errors and what a person sees

Every failure is a value, `{ ok: false, stage, failure: { kind, detail, limit? } }` (`limit` only for `usage-limit`); nothing here throws to the caller and none
is ever a pass. If removing the workspace fails after the passes finished, the result is kept as it was and carries
`cleanupWarning` (what was left behind); the cleanup error never replaces the result. No command shows them yet; the watcher will report the kind and detail and skip the pull request.

| `failure.kind` | `stage` | Cause |
| --- | --- | --- |
| `checkout-failed` | workspace | the commit is not 40 hex digits, the temp folder cannot be made or is not private to the current user (a link, another owner, group or other access), git is missing, the commit is not in the clone, git timed out or failed, or git's error output passed the cap (`git printed more error text than the cap allows`); a diff past its own cap is `too-big`, below |
| `aborted` | workspace | the caller's `AbortSignal` fired during the checkout (git is stopped at once) |
| `pull-request-moved` | workspace | the pull request's head moved after the job was claimed: the job goes back with no attempt counted |
| `head-moved` | any pass but the first | the pull request's head moved on while the review ran and the review had spent less than half of its budget: the panel returns it before the next pass starts, the passes that ran stay recorded, and the run loop puts the job back, which its next claim retires `superseded` or carries to the new head (never a failure, never counted by the breaker); see `core/README.md`, "A review stops when its head moved" |
| `pull-request-closed` | any pass but the first | the pull request was closed without merging while the review ran: the panel returns it before the next pass starts, and the run loop puts the job back with one history line, to be dropped when the pull request is next read (never a failure, never counted by the breaker); see `core/README.md`, "Closed or merged while it is read" |
| `unreadable-tree` | workspace | the commit is in the clone but git cannot write its tree out (`read-tree` or `checkout-index` exited with an error, as for a file name of 256 bytes or more): never retried, it does not touch the circuit breaker, and it raises one `needs_you` notification with the fixed sentence `the pull request's files cannot be checked out here (for example a file name that is too long); review it yourself`; it is decided by the names, not by git's failure alone: after `checkout-index` fails, the index is read and the failure is `unreadable-tree` only when a path has a component of 256 bytes or more or, with the checkout folder's own path and a slash in front of it, comes to the platform's limit or more (macOS's 1,024 bytes, Linux's 4,096; about 932 bytes of path under macOS's usual temp folder, whose link-resolved path is what is measured); after `read-tree` fails, only when `git ls-tree -r -t` of the commit still works and a dry run, `git read-tree -n`, which writes no index, fails as well and a small file can still be created in the run folder (a full disk fails the real `read-tree` but not the dry run, and a machine that cannot create a file at all is the machine's fault). Both listings keep git's raw output (no trimming, so a name that starts or ends with spaces counts in full) with a 64 MiB cap, and a listing that is still cut gives `checkout-failed`. A commit, tree or file missing from the clone, a full disk or other I/O error, a git timeout or too much git output stays `checkout-failed` (it counts an attempt and reaches the circuit breaker) |
| `sanitize-failed` | workspace | the tree could not be listed or changed, a violation was left after the plan ran, or the file system still opens an instruction name somewhere (`kernelHits`). Instruction files left after cleaning end the job at once, never retried and without touching the circuit breaker; a tree that could not be listed or changed (a file system or I/O error) is an ordinary `checkout-failed` (`the tree could not be sanitized (<code>)`) that reaches the breaker. The ending kind raises one `needs_you` notification with the fixed sentence `the checkout could not be made safe to read; review it yourself` |
| `spawn-failed` | any pass | `claude` is not in any absolute PATH folder (or is not executable), or the program did not start; also when the temp folder (`TMPDIR`) is itself under a denied folder such as `~/.claude` or `~/.ssh`: the deny rule would cover the checkout, so the pass is not started (the detail says only that claude could not be started). It is an engine failure like any other and counts toward the circuit breaker |
| `timeout` | any pass | the pass outlived its time; `detail` says whether it had to be killed |
| `aborted` | any pass | the caller's `AbortSignal` fired |
| `truncated` | any pass | an output stream passed the pass's cap (32 MiB for a streamed pass; the pass is ended as soon as it does) |
| `killed-by-signal`, `exit-code` | any pass | `claude` was ended by a signal, or exited non-zero (for example, not signed in) |
| `not-json`, `bad-envelope` | any pass | a line of the stream is not a JSON object (`not-json`; the detail gives its line number), the stream is empty, has no `result` line, has more than one, or does not end on its `result` line (`not-json`), or the `result` line has no text `result` (`bad-envelope`) |
| `outside-read` | any pass | the tripwire: a Read, Grep or Glob of the pass worked on a path outside the checkout (a pass that failed after such a call, by a time limit, the output cap or an error, ends this way too, unless the owner stopped it). Made by the panel after the pass; never retried, not an engine failure, it does not pause the queue or touch the breaker, and it raises one `needs_you` notification with the fixed sentence "a review pass opened a path outside its checkout, so the review was stopped and it needs your own review; run `prowlet doctor`". The detail is a fixed sentence too: no path the model named reaches a notification, a history line or a log; it counts against today's review cap, as `too-big` does |
| `forbidden-tool` | any pass | the stream shows a call to a tool other than Read, Grep or Glob and the sandbox did not refuse it (its tool result is not an error, or there is none); a refused call does not fail the pass and is counted in `forbiddenRefused`. The detail never names the tool. A person sees "Claude used a tool the review sandbox does not allow" |
| `engine-error` | any pass | `is_error` is not `false`, or the subtype is not `success` |
| `usage-limit` | any pass | the run failed (non-zero exit, or `is_error`) and the text `claude` wrote (the `result` line's text and error, `system` lines, standard error; never the model's `assistant` lines or tool results) says the seat's limit was reached; the failure carries the scope and the stated reset as typed fields |
| `budget` | any pass | the pass's spending cap was reached |
| `review-md-hit` | workspace | made by `ports/reviewRunner.ts` after it reads the default branch's `REVIEW.md` and before the panel starts: the pre-trust scan found steering or hidden text in it; never retried, not an engine failure, it does not pause the queue or touch the breaker, and it raises one `needs_you` notification with a fixed sentence naming `REVIEW.md`; it counts against today's review cap, as `too-big` does |
| `too-big` | workspace | the pull request's diff is over `max_diff_chars` (when set), or over the size the pre-trust scan reads (4,000,000 characters; git is ended at four bytes a character of the smaller of the two), or its commit messages are over the scan's sizes (500,000 characters in all), or it has more commits than `max_commits` (checked first, before any clone): never retried, never counted as an engine failure, it does not pause the queue, and it raises one `needs_you` notification |
| `prompt-too-large` | any pass | `claude` printed a `system` event tagged `prompt_as_file` (the prompt was too long to send, so it was saved to a file and the model read parts of it, which makes a partial review look complete). Decided on the tag alone, whatever the event's text says and whatever else the run did; only a line of the stream's own `system` type counts, never the model's words or a tool result. Never retried, not an engine failure, it does not pause the queue or touch the breaker, and it raises one `needs_you` notification ("too large to send to the model in full"); the review is neither posted nor approved |
| `bad-findings` | a lens | the answer has no JSON that parses, holds more than one different JSON answer, or the validator rejected it (the table above; `detail` is `<reason>: finding N ...`) |
| `bad-verdicts` | verifier | the answer is not `{"verdicts":[...]}` (or holds two different ones), or a verdict word is not `confirmed`, `confirmed_with_corrections`, `refuted` or `unsure`, or a `severity` is not nit, minor, major or blocker, or a finding has two verdicts, or a reason would not settle when cleaned (the detail names "verdict N", never the words the model wrote) |

A failure's `detail` is always a sentence the engine wrote, with at most a number or a short system error code in it
(an exit code, a count, a position, a length, `ENOENT`); it never repeats text that `claude`, git or the pull request
supplied, because a pull request can steer all of it: not the model's answer or verdict words, not git's messages, not
the names of files in the pull request (`sanitize-failed` says how many instruction files were left, `checkout-failed`
says which git step ended with which exit code, `spawn-failed` gives the error code). The same holds for
`cleanupWarning`. The one thing read out
of the output is a usage limit, and only from a run that failed. The wording is read in full (standard error, a lone envelope's
stdout, and for a stream only the lines `claude` wrote: the `result` line and `system` lines), so a
limit message behind a long warning or after the first screenful still counts; a limit phrase quoted inside a review
that succeeded does not. A message about a spending, billing or credit cap on the limit's own line is not a usage limit:
waiting does not lift it, so it is an ordinary failure that counts an attempt. A usage limit is told to the scheduler
as the typed `usage-limit` failure (`core/scheduler`, described in [core/README.md](core/README.md#the-scheduler)):
the queue pauses until the reset and the job goes back to `queued` with no attempt counted, instead of failing.

No alerts exist yet; there is no running service.

### The model and what it costs

`PanelOptions.model` (from `[schedule] review_model`, null for the owner's default) is passed as `--model <value>` to every
pass of a review, in `engineArgs.ts`; unset leaves the argument out and the owner's own default model runs, as before.
The value must be 1 to 100 characters of letters, digits, `.`, `_`, `:`, `-`, `[` and `]` (so `opus[1m]` and ids with a
`:` work; the same set a reported model name may hold) and not start with `-` (so it cannot read as a flag); it is its own
argument, never passed through a shell; the config reader refuses anything else as `'schedule.review_model': ...`, and the argument builder throws on it.

Every pass also gets `--effort <level>`: `PanelOptions.effort` (`[review] effort`), or `traceEffort`,
`approvalTraceEffort` (the trace again before an approval) and `tiebreakEffort` for those passes. A chat answer and the usage-limit check take `[review] effort`.
The usage-limit clear check runs on the same `review_model` as the passes (the default model when unset), because a plan limit can be specific to a model. Each pass's usage
is stored in `pass_usage`, one row per job, attempt and pass (below).

### What it stores

`pass_usage` (state database, version 11): `job_id`, `attempt` (1, 2, 3 for the job's attempts, counting failed ones),
`pass` (`correctness`, `intent`, `scrutiny`, `top-up`, `cross`, `verifier`), `at`, `outcome` (`done`, `failed`, `stopped`), `repo`,
`number`, the four token counts, `cost_usd`, `turns`, `duration_ms`, `api_duration_ms` (all null when `claude` did not
say) and `models` (JSON, per model). Unique on job, attempt and pass. Written once per review attempt by `recordUsage`,
in the same turn as the outcome, even when the attempt failed, one row for every pass that ran (all figures null for a
pass cut off before `claude` reported). Rows are kept and never pruned (one for each kind of pass that ran in an attempt). An older database gets the empty
table when it is opened (see ports/README.md).

The temp folder `<os temp folder>/prowlet-workspaces/run-XXXX/` (the `tree` it checked out, git's private repository
`scratch/.git` and its index), created 0700 and removed when the run ends, including after a failure. A crash leaves the
folder behind; nothing sweeps it yet.

Outside PRowlet's own folders, each review leaves a Claude Code session folder under `~/.claude/projects/` (one per
checkout path, named after it), holding the diff and the model's answers. That is Claude Code's own session persistence;
PRowlet does not remove it. The folder per review is kept deliberately: a stable path per repository would only save
directories (the session files, and so the diff and answers on disk, are the same), at the price of a folder that
outlives a run, must be wiped and reused, and puts one pull request's files within reach of the next
([core/README.md](core/README.md#the-scheduler) has the reasoning). The runner's flags are exactly the measured ones, so `--no-session-persistence` is untested
here and not used; adding it needs a live run first.

## Enforced rules (eslint.config.js)

- `src/core/**`: an allow-list of imports. Only relative modules (`./x.js`, or `../core/x.js`) may be imported; any
  bare specifier, `node:` built-in (`tty`, `v8`, `cluster`, ...) or package fails, as does a path that leaves
  `src/core` and anything under `ports`. No dynamic `import()` or `require`, no `process`, `global`, `globalThis`,
  `console`, `module`, `setTimeout`, `setInterval`, `setImmediate`, `queueMicrotask`, `fetch`, `crypto`,
  `performance`, no `Date.now` (called, aliased, computed or destructured), `Date()`, `new Date()` with no
  argument, or `Math.random` (called, computed or destructured). `new Date(ms)` is allowed: it is a pure
  conversion. Known limit: a file in a sub-folder of `src/core` may not use `../` to reach a sibling folder's
  parent; keep core files flat. `tests/lint/core-fence.test.ts` runs ESLint over fixture sources placed in
  `src/core` and fails if a forbidden form stops being an error.
- Nothing outside `src/ports/process.ts` imports `child_process`, statically or with `import()`.

## Build

`tsc` compiles `src/` to `dist/` (`pnpm build`); the tests compile `src/` and `tests/` to `.test-dist/` and run with
`node --test` (`pnpm test`). Both folders are ignored by git. Node before 22.18 cannot run TypeScript directly, which
is why tests are compiled.
