# PRowlet

PRowlet is a background service and command line that watches GitHub for pull requests that ask for your review,
reviews each one with your own `claude`, and leaves the review on GitHub as a private pending draft for you to edit
and send, or posts it as a Comment on the repositories you name.

**This is a beta. It works on macOS only, and there is no support during the beta.** Linux has not been tested.

## Table of contents

- [What you need](#what-you-need)
- [Install](#install)
- [Set it up](#set-it-up)
- [What it posts](#what-it-posts)
- [What it costs](#what-it-costs)
- [Limits, timeouts and tries](#limits-timeouts-and-tries)
- [Day to day](#day-to-day)
- [Stop and remove](#stop-and-remove)
- [License](#license)

## What you need

- macOS
- Node 22.15 or newer
- `git`
- `gh`, signed in with the `repo` scope
- `claude` (Claude Code), signed in

## Install

```bash
npm i -g prowlet@beta
prowlet --version
```

Always name the `beta` tag when you install or update. To update, run the same install
again, then `prowlet service install` once so the background service restarts on the new code.

## Set it up

```bash
prowlet init
```

`init` checks that `git`, `gh` and `claude` are ready (it writes nothing if one check fails), lists the repositories
behind your recent review requests and asks which to review, then installs the background service, which starts at
login. To configure without installing the service, run `prowlet init --no-service`.

```bash
prowlet doctor
```

`doctor` checks the logins, the token scopes, the Node version, the service, your configuration and the Claude Code
version, and says what to do about anything that is not right. A warning is advice; a failure makes `doctor` exit with 1.

The first time PRowlet runs it records the review requests that are already waiting as a backlog and reviews none of
them; only requests that arrive afterwards are reviewed automatically. `prowlet queue` lists the backlog, and
`prowlet review owner/repo#123` queues one of them.

## What it posts

- One private pending draft review per pull request. Only you can see it until you edit it and send it.
- On a repository where you set `publish = "post"` in `config.toml`, a Comment review submitted in your name instead: findings above a nit (inline where they anchor), questions for findings it could not settle, or a short "No blocking findings" Comment. Nothing is posted anywhere you have not named, and a needs-you pull request (a fork, a workflow change, hidden text, and the rest) still gets only a private draft and a notice.
- A short footer on the review: whether PRowlet posted it for you or drafted it for you to send, which review passes ran, and which files were reviewed from the diff only. The body also says what the pull request's state is (conflicts, checks, whether it is behind).
- It approves only on repositories you opt in with `approve = true` and `publish = "post"`, behind every gate, and it never requests changes. Approving is switched on in the program, and `prowlet approvals off` stops it at once. It approves only on a repository whose exact entry in `config.toml` (a wildcard entry is refused) says `approve = true` and `publish = "post"`, with the repository's id pinned, only a review with nothing above a nit, only a pull request with no conflict, passing checks (or none required) and a base branch that does not need it brought up to date, only where the base branch dismisses an approval when new commits are pushed (or you accept that with `accept_stale_approval = true` in the entry; the key is per repository and defaults to false), never with a `no-ai-approve` label, and only while `prowlet approvals` is on. A request that came only through one of your teams can be approved like a direct one. A short "No blocking findings" Comment says what stood in the way: a reason about the pull request is stated exactly, while one on your side (your settings, or PRowlet's own workings) is worded neutrally there, and the exact reason goes to your notification. It takes its own approval back when the pull request gets new commits, when you tell it to stop (the label, a skip, or `approve` removed), and when the pull request is closed without merging.
- Your own pull requests are skipped.

What leaves your machine: each review sends the pull request's code to Anthropic through your own `claude`.
Titles and summaries go to a webhook only if you set one.
`claude` keeps each review's transcript under `~/.claude/projects/` for its `cleanupPeriodDays` setting (30 days by
default).

## What it costs

Each review runs up to 5 `claude -p` passes on your own Claude seat. A pull request that gets new commits can be
reviewed again, so a busy repository costs more. There is no spending cap by default. In `config.toml`, under
`[schedule]`, `review_budget_usd` (any number of dollars above 0) caps one review and `max_reviews_per_day` caps the
reviews in a day. `prowlet pause` stops starting reviews at any time.

## Limits, timeouts and tries

PRowlet adds no limit of its own: every one below is off until you set it in `config.toml`, a whole number, `0` or
leaving it out meaning no limit. `prowlet status` and `prowlet doctor` list the ones you have set. Limits GitHub forces
stay (a review body of at most 65,536 characters, 100 items to a page, and the 250 commits GitHub lists for a pull
request, whose messages PRowlet reads with `git log` when there are more).

| Table | Key | What it does |
| --- | --- | --- |
| `[limits]` | `max_diff_chars` | a longer diff is not reviewed; it ends as too big and asks you |
| | `max_verified_findings` | more findings above a nit than this skip the verifier |
| | `max_commits` | a pull request with more commits is not reviewed |
| | `prompt_body_chars`, `prompt_commit_chars`, `prompt_commits_total_chars`, `prompt_review_md_chars` | cut the description, each commit message, all of them, and the repository's `REVIEW.md` in the prompt (the pre-trust scan still reads them whole) |
| | `footer_files` | files named in a review's footer before "and N more" |
| | `pulls_per_pass`, `reserved_non_approval_pulls`, `holds_per_pass` | how many pull requests and held approvals the head-move pass looks at each time; the reserve is places kept for pull requests with no unsettled approval and needs `pulls_per_pass` |
| | `confirmations_per_pass`, `claim_sweep_jobs` | pending pull requests confirmed per watch pass; stale jobs retired per claim |
| | `history_rows_kept`, `notifications_kept` | rows of `prowlet log` and handled notifications kept |
| `[clones]` | `max_gib` | a new clone is refused once the clone store is this big |
| `[timeouts]` | `lens_minutes` (10), `cross_minutes` (5), `verify_minutes` (5), `git_network_minutes` (10), `clone_minutes` (30) | how long a step may take before it is ended; the built-in value is in brackets |
| `[retries]` | `claim_attempts` (3), `read_attempts` (3), `usage_limit_repeats` (5) | tries before a job is failed, a pull request is settled as unreadable, or PRowlet pauses itself after the usage limit keeps coming back |

With no `max_diff_chars` the whole diff is read into memory and handed to Claude; a diff too large for the model's
context ends as a failed review, which is retried up to `claim_attempts` times.

Reviews run on your default Claude model, which can be an expensive one. To choose another, set `review_model` under
`[schedule]` in `config.toml`, to an alias such as `sonnet` or `opus[1m]`, or a full model name (up to 100 letters,
digits and `. _ : - [ ]`, not starting with `-`); PRowlet runs every pass on it, and `prowlet doctor` shows the model
in use. It sits beside `review_budget_usd` because both are limits on what one review may spend.

PRowlet records what every review used, including attempts that failed (they still spend your Claude) and every pass
that ran: a pass cut off before `claude` reported has no figures, shown as `-`. `prowlet usage` lists each attempt with
its tokens and its API-equivalent dollars, which is what `claude` reports for the same usage at API prices: on a
subscription it is a measure of usage, not a bill. How much of your plan is left is not available to PRowlet. Today is
the calendar day in your time zone; the last 7 days and `--days N` are rolling windows counted back from now.
`prowlet status` shows today's total, and `prowlet log` has one line per attempt. The records are kept and never pruned
(about five small rows per attempt).

## Day to day

| Command | What it does |
| --- | --- |
| `prowlet status` | running? last check, queue, reviews today, what is next |
| `prowlet queue` | the pull requests by state: reviewing, queued, backlog, failed |
| `prowlet usage` | what each review used of your Claude: tokens and API-equivalent dollars (`--today`, `--days N`, `--all`, `--json`) |
| `prowlet log` | what it did, in order |
| `prowlet pause` | stop starting reviews (requests are still found and queued) |
| `prowlet resume` | start reviewing again |
| `prowlet approvals off\|on\|status` | turn approving off or on at any time (it is off in the program for now), or show where it stands |
| `prowlet start --dry` | in a terminal: review and record, post nothing |

`prowlet --help` lists every command.

## Stop and remove

`prowlet service remove` takes the background service out, and `npm rm -g prowlet` removes the command:

```bash
prowlet service remove
npm rm -g prowlet
```

PRowlet keeps its files in `~/.prowlet` (or in the folder named by `PROWLET_HOME`): `config.toml`, the state
database `state.db`, `prowlet.log` and `clones/`. Neither command above deletes that folder; delete it by hand to
remove everything. The service file is `~/Library/LaunchAgents/dev.prowlet.service.plist`, and `prowlet service
remove` deletes it.

## License

Apache-2.0, as in the LICENSE file in this package.
