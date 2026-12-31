# PRowlet

PRowlet is a background service and command line that watches GitHub for pull requests that ask for your review and
reviews each one with your own `claude`, on your own machine. It drafts, comments or approves, as you decide for each
repository: a private pending draft on GitHub for you to edit and send, a posted Comment review, or an approval where you
have turned approval on.

Why it behaves the way it does, with the numbers behind each choice: `HOW-IT-DECIDES.md` in the repository.

**This is a beta. The full feature set is macOS only, and there is no support during the beta.** Linux gets a smaller, untested feature set and Windows is not supported (see [Supported systems](#supported-systems)).

![The PRowlet window's Home: figures across the top, a table of pull requests that need you, are being reviewed, wait in line or finished today, and beside it the owl, the requests and reviews of each hour and how today's reviews ended](https://raw.githubusercontent.com/sharvilk/prowlet/main/docs/images/home.jpg)

The window on an ordinary day, with invented repositories: what waits for you, what is being reviewed and what ended.

## Table of contents

- [What you need](#what-you-need)
- [Supported systems](#supported-systems)
- [Install](#install)
- [Set it up](#set-it-up)
- [Which GitHub account](#which-github-account)
- [How a review works](#how-a-review-works)
- [What a notification says](#what-a-notification-says)
- [What it posts](#what-it-posts)
- [What it costs](#what-it-costs)
- [Limits, timeouts and tries](#limits-timeouts-and-tries)
- [Day to day](#day-to-day)
- [The inbox and its JSON](#the-inbox-and-its-json)
- [Dismissing an item](#dismissing-an-item)
- [Dismissing a finding](#dismissing-a-finding)
- [Notes about a repository](#notes-about-a-repository)
- [Ask about a pull request](#ask-about-a-pull-request)
- [The terminal UI](#the-terminal-ui)
- [The window](#the-window)
- [How links open](#how-links-open)
- [The local API (for the window and the menu bar)](#the-local-api-for-the-window-and-the-menu-bar)
- [The menu bar](#the-menu-bar)
- [Coming next: a published comparison](#coming-next-a-published-comparison)
- [Stop and remove](#stop-and-remove)
- [Start fresh](#start-fresh)
- [License](#license)

## What you need

- macOS (see [Supported systems](#supported-systems) for Linux)
- Node 22.15 or newer
- `git`
- `gh`, signed in with the `repo` scope
- `claude` (Claude Code), signed in with a Claude subscription (a seat) only. Anthropic API keys, Amazon Bedrock and
  Google Vertex are not supported: PRowlet removes those credentials (and every other variable name not on a short
  allow-list) from every review's environment, so a review can never read them.
- Pull requests on github.com. GitHub Enterprise Server is not supported yet.

## Supported systems

The package declares `darwin` and `linux` in its `os` field. npm's `os` field makes `npm install` refuse a package on
any other platform (the install fails with an `EBADPLATFORM` error, unless the install is forced), so on Windows
`npm i -g prowlet@beta` stops at the install instead of failing later.

| Feature | macOS | Linux | Windows |
| --- | --- | --- | --- |
| Reviews, the terminal UI, the inbox and its JSON | yes | yes, untested | not supported |
| Background service | launchd user agent | systemd user service, untested | not supported |
| Desktop notifications | `osascript` | none: use the webhook | not supported |
| Webhook for titles and summaries | yes | yes | not supported |
| The window (in your browser) | yes | yes, untested | not supported |
| Copying a link in the terminal UI | yes (`pbcopy`) | no: it shows the link to copy | not supported |
| The menu bar owl | yes | no | not supported |

On Linux the background service is a systemd user service, so it needs a running systemd user session. Windows is not supported at all;
WSL with systemd may work, but that is untested.

## Install

```bash
npm i -g prowlet@beta
prowlet --version
```

Always name the `beta` tag when you install or update. To update, run the same install
again, then `prowlet restart` once so the background service restarts on the new code (it also rewrites the startup file when the new
release writes a different one, so it is the only command to run; `prowlet service install` does the same and also sets up a
service that is not there yet). If you have the menu bar owl, run `prowlet menubar install` after an update too: the
owl shows the new menu text by itself, but the app that draws it, with its pictures and how often it asks, is rebuilt only by that command (or `prowlet init`);
`prowlet menubar status` and `prowlet doctor` say when it is out of date. Like `service install`, `restart` takes the folders of `claude`, `gh` and `git` and the config
locations from the shell you run it in; if one is not found there it restarts the service as it is and says so. On a Mac, a changed startup file is loaded only from a screen session (Terminal on the Mac itself): over SSH, from cron or under `sudo -u` the service is restarted as it is, the file is left alone, and one line says to run `prowlet restart` at the screen.

When macOS stops the service (logout, a restart, `prowlet restart` or a reload by `prowlet service install`), launchd waits up to 180 seconds
before it ends the process (a service that is not writing exits at once), so a publish attempt that has begun (its GitHub write, and the retry or draft that follows a
failed one) can finish; on Linux, systemd's own 90-second stop wait applies. PRowlet starts no new attempt after the
stop is asked for: the review it was about to post is reviewed again at the next start and posted once. An agent file
installed before this wait existed gets it from `prowlet service install` or `prowlet init`, and `prowlet doctor` warns
while it does not.

## Set it up

```bash
prowlet init
```

`init` checks that `git`, `gh` and `claude` are ready (it writes nothing if one check fails), lists the repositories
behind your recent review requests and asks which to review, asks whether to review your own pull requests too (no
unless you type `y`; with `--yes` or in a script it does not ask), then installs the background service, which starts at
login. To configure without installing the service, run `prowlet init --no-service`. On a Mac it can also add the owl to
your menu bar once the service runs (see [The menu bar](#the-menu-bar); `prowlet init --no-menubar` skips the question). It also sets the GitHub
account PRowlet acts as to the one `gh` has active (see "Which GitHub account" below) and tells you which one. If `gh` names no account it can use
(it is signed in only through `GH_TOKEN` or `GITHUB_TOKEN`, or it is too old to list its accounts), `init` stops, writes
nothing and tells you to run `gh auth login` and try again.

At a terminal, `init` asks its questions first and then runs by itself, showing every step from the start. Ctrl-C or
Ctrl-D at a question stops it there (exit code 130 or 1), and it says what, if anything, was written:

```text
  Setting up PRowlet · 8 steps

    ✔   git on this Mac        found
    ✔   GitHub sign-in         signed in as @sam
    ✔   Claude sign-in         signed in as sam@example.com
    ✔   Your repositories      acme/api
    ✔   Settings               saved in config.toml
    ✔   Background service     installed, starts when you log in
  (● ●) First look at GitHub   12 s, can take up to 90 s
        Reading which pull requests ask for you.
    ○   Owl in the menu bar
```

`restart`, `doctor`, `menubar install` and `reset` show their steps the same way, and `ask` waits with the same owl eyes.
A step that fails is marked `✖`, followed by why, the commands to type and what was left behind. In a pipe or a script,
with `--plain`, `NO_COLOR`, `TERM=dumb` or `CI` set, and with `--json`, each prints plain lines and draws nothing. With
standard error redirected, the errors go there as plain lines and nothing coloured does. A terminal narrower than 60
columns, or too short for the list, gets one line for each finished step. Ctrl-C leaves the terminal as it was, and so
does Ctrl-Z: the list is drawn again when the command comes back.

```bash
prowlet doctor
```

`doctor` checks the logins, the token scopes, the Node version, the service, your configuration and the Claude Code
version, and says what to do about anything that is not right. A warning is advice; a failure makes `doctor` exit with 1.
To paste the report into an issue, run `prowlet doctor --share`: it replaces your account, repository names, paths, process ids and computer name (by the rules in `SECURITY.md`) with fixed words.
At a terminal it shows one line for each group of checks, then only the warnings and failures; `prowlet doctor --plain`
lists every check and the choices that are yours.

The first time PRowlet runs it records the review requests that are already waiting as a backlog and reviews none of
them; only requests that arrive afterwards are reviewed automatically. `prowlet queue` lists the backlog, and
`prowlet review owner/repo#123` queues one of them. A backlog pull request that listed you as a reviewer
and that later closes, or stops asking for your review, is dropped, and the window's Activity says so with one
"Dropped" row. `prowlet review` also reviews a pull request again at the head PRowlet already
reviewed (after an upgrade, or for an item that needs you), unless PRowlet approved that head.

## Which GitHub account

PRowlet always acts as one GitHub account: the one `gh` had active when you ran `prowlet init`. `init` writes that login to
`config.toml` and PRowlet then asks `gh` for that account's token by login every time, so a later
`gh auth switch` to another account changes nothing: reviews, approvals and dismissals still go out as the first
account, and its drafts are still found. Clones and fetches work the same way: git's credential helper asks `gh`
for that login's token, not for the active account's.

```toml
[github]
account = "octo-owner"
```

- An account is always required: a `config.toml` without `[github] account` is refused by every command that reads it,
  with `` config.toml does not say which GitHub account PRowlet acts as: run `prowlet init` ``. An older
  config needs `prowlet init` once to set it; PRowlet never edits your config by itself.
- Run `prowlet init` again after a `gh auth switch` to switch PRowlet to the account `gh` has active now. It lists the change
  (`GitHub account: @old -> @new`) and applies it only when you answer yes at the terminal or pass `--yes`;
  without either, the account stays as it was.
- If `gh` is not signed in as that account, or is too old to pick an account, PRowlet stops all GitHub work (no pass, no
  claim of a queued review, no look at whether a waiting pull request was touched; notifications already recorded still go
  out) and says in one
  sentence what to do (`gh auth login` as that account, or upgrade `gh`). It sends one "needs you" notice per episode,
  listed in `prowlet inbox` for as long as it lasts. `prowlet status` shows the sentence on its `account` row, and
  `prowlet doctor` shows it too.
- If GitHub ever answers as another account than the one PRowlet acts as, PRowlet stops all GitHub work in the same way, drops
  its cached token at once so the next pass asks `gh` again, and sends one "needs you" notice per episode. Check that
  `gh auth status` shows that account signed in; a renamed account needs `prowlet init` again. `prowlet status`
  shows the sentence on its `account` row.
- If you change `account` in `config.toml` while the service runs, it forgets the login it had stored, claims nothing
  and writes nothing until a pass has asked GitHub who the new account is, and keeps the queued jobs. A service started
  after the account changed (for example by `prowlet init`) does the same at boot.
- After PRowlet switches to another account, the old account's pending drafts stay on GitHub under that account. Each
  leaves the inbox at its next check when the new account can read the pull request (GitHub shows a pending review only
  to its author); one on a pull request the new account cannot read stays in the inbox, where `prowlet dismiss` can
  take it off.
- The login is 1 to 39 letters, digits, hyphens or underscores (enterprise-managed logins hold `_`), and never starts with a hyphen or underscore.

## How a review works

PRowlet runs on your Mac. It finds the pull requests waiting for your review, reviews each one with several read-only
`claude` passes, and code (never a model) decides what to post. Every GitHub write is PRowlet's own, with your `gh` login.

```text
 GitHub ── a review request for you, on a repository you allow
   │
   ▼
 watch pass (about every minute) ──► queue (state.db on this Mac)
   │
   ▼
 scheduler: the next job, when your hours, the usage limit and open sessions allow
   │
   ▼
 checkout of the head commit in a fresh, sanitized folder (never your own clone)
   │
   ▼
 the review panel: at most 13 `claude -p` passes (more when an approval is read twice or a request for changes is checked twice), one after another, each read-only (Read, Grep, Glob)
   │
   ▼
 the gate (code): PASS · REVISE · STOP
   │
   ▼
 the decision (code): a Comment · a private draft · an approval · "needs you"
   │
   ▼
 GitHub writes with your login, then a notification
```

### The passes

```text
 0 trace           follows each changed flow from where it starts to where it stores or sends data, reads the
   │               callers, and lists every possible problem; nothing is filtered yet
 1 correctness ─► 2 intent ─► 3 security ─► (scrutiny, only for risky files)
   │               each reads what its question needs, outside the diff too: callers, models, configuration
   ▼
 top-up            only when an approval could follow and a changed file is still unread: a few files a pass
   ▼
 follow-up         only when an earlier review of this pull request left findings: each problem is checked at
   │               this commit and is fixed (with the code that fixes it quoted) or still there
   ▼
 cross-examination every finding, shuffled and anonymous: agree or dispute, its own severity, and which findings
   │               share one root cause, in any file
   ▼
 refuter           tries to disprove each finding above a nit with code; a refuted finding is dropped. It must
   │               open the finding's file; where it did not, it is asked once more
   ▼
 tie-break         only when the passes rated one problem on both sides of the nit line: reads the code and
   │               decides one severity; a disagreement it cannot settle comes to you
   ▼
 reading           only when the last thing between the review and an approval is documentation or test files
   │               nobody opened: one small pass opens just those; it finds nothing and judges nothing
   ▼
 the gate ── would not be approved ─────────────────────────► comment, draft or request for changes
   │
   │ would be approved, and the trace read below `approval_trace_effort`
   ▼
 second trace      the whole trace again at `xhigh`, not told what the first found; what it adds goes through the
   │               cross-examination, the refuter and the tie-break like any other finding
   ▼
 the gate, again ── still approvable ─► approval          otherwise ─► comment or draft

 second check      only when the review would request changes, or when other problems alone keep a request that
                   stands: the refuter's question again, in a fresh run, over those findings
```

| Pass | Runs | Model | Settings |
| --- | --- | --- | --- |
| trace | every review | `opus` | `[review] trace`, `trace_model`, `trace_effort`; `[timeouts] trace_minutes` |
| second trace | only a review that would be approved | `opus` | `[review] approval_trace_effort`, `trace_model`; `[timeouts] trace_minutes` |
| correctness, intent, security | every review | your default, or `review_model` | `[schedule] review_model`; `[timeouts] lens_minutes` |
| scrutiny | a changed file on the risk list | as the lenses | `[timeouts] lens_minutes` |
| top-up | an approval could follow and files are unread | as the lenses | `topup` per repository; `[timeouts] topup_minutes` |
| follow-up | an earlier review of the pull request left a finding above a nit, or a question | as the lenses | `[timeouts] verify_minutes` |
| cross-examination | some finding above a nit | as the lenses | `[timeouts] cross_minutes` |
| refuter | some finding above a nit; once more for answers it gave without opening the file | as the lenses | `[limits] max_verified_findings`; `[timeouts] verify_minutes` |
| tie-break | the passes disagree across the nit line | `opus` | `[needs_you] lenses_disagree`; `[review] tiebreak_model`; `[timeouts] tiebreak_minutes` |
| second check | a review that would request changes, or one where other problems alone keep a request that stands | as the refuter | `[schedule] review_model`, `[review] effort`; `[timeouts] verify_minutes` |
| reading | the full-read guard would hold an approval and every file left unread is an ordinary documentation or test file | as the lenses | `read_docs_and_tests` per repository; a fixed 2-minute limit |

A lens, the cross-examination or the refuter that ends normally but answers with something PRowlet cannot read is asked
once more, with the same prompt and one sentence saying so, and only that second answer counts. At most two passes of one
review are asked again, each once, and `prowlet log` says which (`the correctness reading was asked again`). Both runs are
counted in what the review used. The review fails, and is tried again from the start up to the limit of
[claim attempts](#limits-timeouts-and-tries), when the second answer cannot be read either, when a third pass answers
that way, or when its money has nothing left for another run. A pass that ran out of time or money, met a usage limit or
broke a safety rule is never asked again. The failure says `the reviewer's answer could not be read`, with the answer's
length and what it held (no JSON object, one that does not parse, several different ones), never its text. A [big pull
request](#big-pull-requests), and the second reading before an approval, go on without such a pass, as they always have.

Every pass gets the pull request's text as untrusted data, and a read outside its checkout fails the review. The pull
request's code goes to Anthropic through your own `claude`; nothing else leaves your machine unless you set a webhook,
or you turn lookups on.

**Lookups** (`[review] lookups = true`, off unless set). The passes that look for problems can ask four read-only tools
of PRowlet's own: the commits that changed a file, who last changed each line, the checks on the commit (with the end of
a failed GitHub Actions job's log), and the comments and reviews already on the pull request. The refuter (and the second check) gets the two about history
only, with the pull request's own commits shown as no more than "a commit of this pull request"; the other passes see
those commits in full, each marked as the author's claim; every other pass gets none. With them on, the history, the comments, the check results and the end of failed logs
that a pass asks for go to Claude too. PRowlet reads GitHub itself before the first pass, so the tools hold no token and
open no connection. Text that reads like an order to an AI reviewer is left out, and secrets are replaced, before a pass
sees it. A problem a teammate already raised is still reported.

### Big pull requests

A pull request of 3,000 changed lines or more, or 100 changed files or more (`[review] big_min_lines` and
`big_min_files`), is read in parts instead of all at once. Under both sizes nothing changes. Either set to 0 turns that
size off, and both at 0 turn this off.

```text
 1  by code: each file is read in full, lightly (tests, documents) or only skimmed
 2  one short pass with no tools reads the list of files, the title and the description, and groups them
 3  each group: the trace and the lenses on its own part of the diff, with a list of the other parts
 4  tests and documents: a pass of their own.  Skimmed files: one look at names, sizes and a few samples
 5  one pass across the groups, then the usual cross-examination, verifier and tie-break, and one review
```

**What is only skimmed**, and nothing else:

| Skimmed | |
| --- | --- |
| Recorded data | `.json`, `.jsonl`, `.ndjson`, `.csv`, `.txt`, `.snap`, `.har` files, and `.har`, `.snap`, `.pcap`, `.pcapng` files git calls binary, inside a folder named `test`, `tests`, `__tests__`, `__fixtures__`, `testdata`, `test-data`, `__snapshots__` or `cassettes`, or a `fixture`, `fixtures` or `recordings` folder below one of those, `spec` or `e2e` |
| Recorded markup | `.html` and `.xml` only under `__snapshots__` or `cassettes` |
| Lockfiles and installed packages | a lockfile; anything under `node_modules` that is not below `src/` |

A data file is read in full after all when another changed file that is not data names it or its folder (its file name,
or the last two parts of its folder's path, as plain text): data the program or a test uses is not skipped over. Such
data is read after the code and the tests. A bare `fixtures` or `recordings` folder is read, since a framework can load
it in production (`users/fixtures/groups.json`); so is an API contract directly under `spec/` or `e2e/`.

Limit: the name search is plain text. A loader that names only a data file's last folder (`//go:embed recordings`), or
builds the name at run time, is not seen, and that data stays skimmed.

Never skimmed, whatever folder it is in: anything under `db/`, `config/`, `deploy/`, `public/`, `static/`, `infra*/`,
`k8s/` or `helm/` at any depth; YAML, TOML, INI and `.env*` files, `CMakeLists.txt`, `package.json`, `tsconfig*.json`
and other tool configuration; anything on the risk list but a lockfile; an executable or a link. `vendor/` and
`third_party/` are ordinary code, and so is source inside `__snapshots__`. A file that says a tool generated it
(`@generated`, `Code generated ... DO NOT EDIT`) is read like any other; a large one is only read last. Skimmed files
are still read whole by the pre-trust scan.

The grouping pass can ask for a file to be read more closely, never less. Skimmed files it asks for go last, in one
group at most; what does not fit stays skimmed. A file it forgets, or an answer that makes no
sense, is grouped by folder. A group takes at most 200,000 characters of diff and 60 files; a file longer than that is
cut into pieces over several groups, so its removed lines are read too. Small groups are joined. With no code at all
(tests or documents only), those are traced and checked for intent beside their own pass.

**Money, not size.** `[review] big_review_budget_usd` (30; 0 for none) bounds the whole review, and a quarter of it is
kept for the pass across and the checks. A part gets what is left shared over the parts still to run, but at least $6,
about what one ordinary review costs (`[schedule] review_budget_usd` when that is lower, and never more than it). So a
few parts are read properly rather than many badly: **$30 buys about three parts of code, up to 60 files each**, the
riskiest first. What a part does not spend rolls on, so cheap parts leave room for more. A pass that spends its share
ends only itself; a part ends when its money is gone; no part after the first starts with less than its least share
left. A part is traced at `trace_effort`, the pass across runs at the deeper of that and `approval_trace_effort`. When
everything was read and the review would be approved, each part, the tests and documents included, is first
[read once more](#what-it-costs) at `approval_trace_effort`. That uses what is left of the whole review's money
(`review_budget_usd` does not bound it, and with `big_review_budget_usd = 0` nothing does); without enough of it there is
a Comment. The limit can be passed by a few dollars: a pass is stopped only after the turn that spent its share. The one glance at the skimmed
files needs only $0.30, taken from what is kept aside when the parts used up theirs.

```text
 $30 ─┬─ $7.50 kept: the pass across, cross-examination, verifier, tie-break
      └─ $22.50 for the parts ─► part 1: max($6, 22.50 / parts left), at most review_budget_usd
                               ─► part 2: the same rule on what is left ─► ... until less than $6 is left
```

When every pass of every part that started ran out of money, nothing is posted and nothing is tried again by itself:
PRowlet tells you once, naming the setting that held the parts and about what to set it to. The same holds when
nothing finished and only some of the passes ran out of money: it is never tried again by itself.

**When passes fail.** A part that fails leaves the others standing, and so does a top-up list that fails, which is not
counted below. Three failed passes in a row that are not about
money (a sign-out, no network, the Mac asleep) mean Claude stopped answering. If nothing was read by then, or if no part
finishes at all and money ran out in none of its passes, the review fails and is tried again, with nothing posted. If something was read, no more parts are
started: the pass across and the checks still run, and what was read is posted, saying that Claude stopped answering
part way and which folders were not read. It is never approved. A usage limit or a new commit in the middle is handled
as in any other review.

**Approval.** Only when every file that is not skimmed was opened, every changed line was in some prompt, every pass of
every part, the trace, the pass across, the cross-examination and the verifier finished, no file under `node_modules` changed, and every
ordinary approval rule holds. Otherwise it is a Comment. You are told the first of these that applies: it is only
recorded data, lock files or installed packages; Claude stopped answering part way; something was not reached or shown;
some files were not opened (or only in part); installed packages changed; a check did not finish; the trace is off
(`trace = false`). A pull request of recorded data alone is always a Comment, also when the glance at it failed, and
then it says that nothing was looked at. A review that did not read everything never says it found nothing blocking in
the pull request, only in what it read.

**The safety scan first.** The whole text of a big pull request is scanned before anything is paid for. A match of the
scan's phrases or hidden characters is dealt with when the review is posted, as in any review; text that cannot be read
whole ends the review as too big, and more matches than the scan keeps (100) ends it with that said to you (not that
it is too big), with nothing spent either way.

**The posted review** says how it was read in one line, counted from what was opened, and names no setting:

```text
A large pull request, reviewed in parts: 112 files read in full in 2 groups, 4 files read in part, 180 not reached,
past the reviewer's limit for one review: `src/jobs/` 140 of 140, `src/cli/` 40 of 40.
```

(one line in the review; wrapped here). A file is "read in full" only when it was opened whole and its part's
correctness pass finished (the lighter pass, for a test or document). At most 12 folders are named, then "and N more
folders". The reason it was not approved says no more than was missed: "too large to read whole" only when money or size
kept files from being read, "a part could not be read" when a part failed or Claude stopped; files that were shown and
not opened are "reviewed from the diff only", as in any review; a pass that failed while everything was read is "one of
the checks did not finish". The footer's line of lenses names one only when a pass of it finished; the other passes are "tests
and documents, lighter", "recorded data, samples" and "across the parts". `prowlet findings` and the window list the
files not reached, read in part and only skimmed; the window and the activity line also say what the grouping pass made
of the pull request, or that it was grouped by folder instead.

**The queue.** A big pull request waits while an ordinary one is waiting, for at most 6 hours. One you asked for
yourself (`prowlet review`) does not wait.

**Ordinary ones pass it.** With one review at a time (with [`reviews_at_once`](#several-reviews-at-once) higher they
use the other places instead): while `prowlet start` reviews a big pull request, an ordinary one that arrives waits for the
part that is being reviewed, not for the rest. Between parts, before the pass across and between the readings before an
approval, the big review stands aside for up to 3 ordinary reviews, asked-for ones first, which run to their end and
are posted. Claude still runs one pass at a time then. Your pause, quiet hours, daily cap and the usage limit hold them as
they would hold any review, and a second big one never starts beside the first. A new pull request still waits
`first_review_wait_minutes` first. If you change `config.toml` while the big one is reviewed, nothing more starts
beside it: the change applies once it is over. Meanwhile `prowlet status` shows 2 reviewing, and `prowlet log` says when the big
one stood aside. `run --once` and dry runs do not stand aside.

**What is not paid twice.** When a usage limit, a restart or a new commit stops a big review, the next one takes the
passes that had finished, for up to two days: after a new commit, those of the parts it left alone, except the one that
compares the commit messages with the code. The checks and the pass across always run again, and before an approval so
does the trace of any part whose trace came from an earlier commit. Where the repository approves, any other pass that
searched the whole checkout, except the correctness pass, runs again too once any file changed. A review that keeps its passes stops at a new commit
however much it has spent, unless you asked for it or it is a dry run; so while commits keep coming to a big pull
request, its review waits for a pause and nothing is posted about an old commit.

**Limits.** `max_diff_chars` and `max_commits`, when you set them, still stop it, and so do the commit-message sizes under
[What stays fixed](#what-stays-fixed).

### Several reviews at once

PRowlet reviews one pull request at a time unless you say otherwise. To have up to four read side by side, set the
number in `config.toml`:

```toml
[schedule]
# reviews_at_once = 1          # 1 to 4
```

```text
  watch GitHub ─► claim one ─► decide ─► post      one at a time, always
                      │           ▲
                      └─► Claude reads it ─┘        up to `reviews_at_once` of these side by side
```

- Only Claude's reading runs side by side. Watching GitHub, claiming, deciding and posting stay one at a time, so two
  reviews never write over each other. One pull request is never read twice at once.
- One [big pull request](#big-pull-requests) at a time. With 2 or more a big one does not stand aside: it keeps its
  place, and ordinary ones use the others.
- Your own pull requests leave one place free for a colleague's: with 3, at most 2 of yours are read at once. One you
  asked for by hand does not wait for that.
- A change to `config.toml` waits for the reviews under way: nothing new starts until they have ended, then it applies.
- Your Claude seat reaches its limit sooner. The day's cap, quiet hours, your pause and the usage limit hold as before.
- When failures in a row have paused reviews, they start again one at a time until one works, so an outage of hours does
  not use up the tries of every pull request. Until then a queued one shows no reason for its wait.
- Each review beyond the first is estimated to take about 0.3 to 0.5 GB more memory. The estimate comes from single
  reviews; several at once were not measured.

With 2 or more, `prowlet status` says `next  2 of 3 reviews are running`, and the window and `prowlet queue` say why a
queued one waits: `waits for a free place`, `waits for its review now running`, `waits for the big review now running`,
`your own, leaving one place free`, `tries again when the reviews beside it end` (it failed while they ran), or `waits for
a review a restart left behind`. The last one is a review whose `claude` would not end when PRowlet was stopped: it keeps
its place until the next start that can clear it, and if it was of a pull request of your own, with 2 places your others
wait for that start too. The menu's top line says `Reviewing 2 pull requests`. `prowlet run --once`
reviews one.

### What gets posted

```text
 STOP, or a pull request only you should judge (a fork, a person who is not a member, text the safety scan
 could not read whole)  ──► "needs you": a notification, with a private draft where that is safe
 the safety scan matched ──► never an approval or a request for changes: a Comment that says so (a private
                             draft where `publish` is not "post")
 REVISE    a finding above a nit stands
             ──► a Comment with the findings (inline where they anchor); a private draft where `publish` is not "post"
 PASS      nothing above a nit
             ├─ every approval gate open (below) ──► an approval
             └─ otherwise ──► a Comment, "✅ Nothing to fix" with "Not approved: …" (a private draft where `publish` is not "post")
```

Before it is posted, findings the cross-examination called the same problem become one entry, under the highest
severity, with one sentence naming the other places it shows (`[publishing] fold_duplicates`). A different problem on
nearby lines keeps its own entry. Folding changes the entries a review lists; an entry must be fixed before merging when any finding it stands for must, and every other part of the decision is worked out from every finding. Whether a review requests changes is decided from the findings the verifier confirmed (see [Requesting changes](#requesting-changes)).

## What a notification says

A pull request left for you to review is told reason first, in the desktop notification:

```
PRowlet: Draft ready, your own review needed
acme/api#412
The pull request comes from a fork, so it needs your own review. · “Add retry” · 1 major
```

"Draft ready" is said only when a private draft is waiting; without one the headline stays "Needs you", because what is
needed differs. The reason has all the room of the text, 200 characters: the title is shortened, or left out, before it. `[notify] headline` chooses:

| `headline` | What it says first |
| --- | --- |
| `"reason_first"` (default) | "Draft ready, your own review needed", or "Needs you" without a draft, then the reason |
| `"needs_you"` | "Needs you", then the title, the counts and the reason, as before this setting |
| `"reason_only"` | the reason itself; when it is too long for a headline it is also told whole in the text below |

The webhook's message, the reminder after 4 hours, `prowlet inbox`, `prowlet tui` and the window use the same words.
The webhook's `event` fields do not change with it, so a script should match `event.kind`, not the words. The menu
bar's rows already lead with the reason, and a notice about PRowlet itself (a usage limit, the GitHub account) still
says "Needs you".

## What it posts

- One private pending draft review per pull request. Only you can see it until you edit it and send it.
- On a repository where you set `publish = "post"` in `config.toml`, a Comment review submitted in your name instead (or, where the repository's own entry also says `request_changes = true`, a request for changes when a confirmed finding reaches the level that sets, described below; or, where it says `approve = true`, an approval, described below): findings above a nit (inline where they anchor), questions for findings it could not settle, or a short Comment with nothing to fix ([what a review looks like](#what-a-review-looks-like)). Nothing is posted anywhere you have not named, except by your own click on **Post as a Comment review** in the window (below), and a needs-you pull request (a fork, an author who is not a member, and the rest) still gets only a private draft, where that is safe, and a notice. A pull request that changes sensitive files (CI workflows, dependency manifests and lockfiles, CODEOWNERS and repository settings, AI review instructions, migrations, secrets, infrastructure, access policies (IAM, RBAC, OPA, Cedar and Sentinel files that say who may do what, found by path or by an IAM, Kubernetes RBAC, GCP binding or Azure role shape in the changed lines; Markdown, TSV and test files beside them are ordinary; a change that only edits a `Resource`, `Principal` or `Condition` line inside a policy at a path no rule matches, a policy written in program code and one kept as an escaped JSON string are not caught), and files that run code by themselves: editor tasks, dev containers, direnv and build scripts) is reviewed and posted like any other, but PRowlet never approves it: where it would have approved, the short Comment says approving is left to the reviewer, and you are told which kind of file it touched. A pull request that adds an invisible character to a line of code (a byte order mark typed into a test's string, say) is reviewed and posted too: PRowlet shows its model the character in the diff as a visible mark such as `<U+FEFF>` (tag characters, apart from the England, Scotland and Wales flag emoji, and the variation selectors 17 to 256, which can spell a hidden text, still send the pull request to you with nothing posted), the review says in which file and line each one is (the first five, then how many more), and PRowlet never approves it, in any approval mode, and never requests changes on it (the review is a Comment). A pull request that changes a file that is neither source nor docs is posted too, and may be approved when nothing else holds. `sensitive_files = "hold"` and `unusual_files = "hold"` in a repository's entry hand such pull requests to you instead, always, with a draft when the review has findings.
- Redacted text with markers, not a hand-over. Before anything is posted, text that looks like a secret or names your Mac (your home, temporary or PRowlet folders, your volume, your computer's name when it is somebody's or plainly a host, your account name where a shell or an address names it) is replaced by a `REDACTED-...` marker, so the value never leaves your Mac; a file of the review's checkout is named by its place in the repository, and everything about to be written to GitHub is looked at once more. A name alone in a sentence is not searched for unless the computer's name is somebody's, and a fact in no shape PRowlet knows passes; `SECURITY.md` in the repository lists what is taken out. A review where that happened still posts (or drafts) and may be approved when every other gate passes; the Comment ends with one neutral line saying some text was replaced, only when a marker shows in the text it posts (the line names no kind and no count; each marker in the text shows its own kind, such as `REDACTED-github-token`), and your notice says how many values and which kinds. Quoted values that are plainly placeholders (a lone word such as `fake-token-for-tests`, a `${PLACEHOLDER}`, a date) are not treated as secrets; a value that mixes such a word with a digit or punctuation is.
- Short findings. A title is one line and a body is at most three short sentences; every nit of a posted review is one line (its place and title, and the places a folded nit also shows at) in a single closed `<details>` section at the end of the body, never an inline comment, so the author opens it only if they want (`[publishing] fold_nits = false` posts the nits on changed lines as inline comments and lists only the others in that section; `[publishing] nit_detail = "short"` adds the first sentence of each nit's body and `"full"` the whole body; the default is `"title"`, a change from the first sentence it used to show), and a finding where a flow, an ordering or a race is clearer as a picture carries a small plain-text diagram in a fenced block (`[publishing] diagrams = false` leaves it out). Your private draft always has the whole text.
- A finding outside the change. A finding normally names a file the pull request changes. Now and then the title,
  the description or a commit message says something was done in a file the change does not touch, and it was not.
  Such a finding is kept, has no line number, is never an inline comment, and counts against an approval by its
  severity like any other. It reads `Not in the changed files: docs/guide.md` (a link to the file at the reviewed
  commit), or `No such file at this commit: <path>`, or `A folder, not a file: <path>`. No review clears it on its
  own: it clears when the file is changed and a review sees it fixed, or when you dismiss it. Deleting the file does
  not clear it, so if the claim was that the file is removed, dismiss it once it is. When there is no such file the
  checker cannot open it, so it cannot be ruled out.
- Each issue once. When the cross-examiner says findings share one root cause (the same mechanism and the same fix), in one file or in several, the review lists them as one entry (the highest-ranked of them, with its own wording, and the highest severity of the set in a blocking or question entry), and if the others point at other places its text ends with one sentence such as "The same goes for `a.ts:40`, `b.ts:77` and 2 more places." (two places are named by their short name and the rest counted). Findings are folded only when the cross-examiner linked them; distinct issues on overlapping lines or in one file are posted separately, and with no cross-examination (a review of nits only) nothing folds. A refuted finding folded into an entry is not named. Folding changes the entries posted; the gate, every hold and every other approval check are worked out from every finding, folded or not, and PRowlet's own record of the review keeps each finding. `[publishing] fold_duplicates = false` posts every finding separately.
- A short footer on the review: who it is for, the commit that was read, and what was checked in plain words (bugs,
  broken flows, what the description promises, security and, when that pass ran, risky files), each with what it found.
  The folded part above it, "About this review", says why the review was asked for, how many passes ran in how long,
  which other passes ran and why, what was fixed since last time, and which files were read only in the diff, by folder.
  `[publishing] footer_style = "names"` leaves the folded part out and `"one_line"` keeps the footer's first line alone;
  what was not read in full is then said in one line of the review ("11 of 12 files read in full, not `big.ts`."). The
  reasons are PRowlet's own words about kinds of files and passes; they never quote the pull request. A posted Comment
  also leaves out what PRowlet itself could not read about the pull request's state.
- A pull request merged while PRowlet was reading it still gets its review, where you post: an ordinary Comment on the commit that was read, whatever was decided, titled "👀 Merged while it was being read" (and, when it was merged with a later commit, saying which commit was read and that later commits were not). It is never an approval or a request for changes. Where the review would have been a private draft, none is made: you are told it was merged meanwhile and how many findings there are, and `prowlet findings` shows those above a nit. With nothing above a nit and no warning, you are told once and nothing waits for you. One closed without merging gets nothing: the review stops before its next pass. A merged one whose review does not finish is dropped with no notice; `prowlet log` says so.
- It approves only on repositories you opt in with `approve = true` and `publish = "post"`, behind every gate. It requests changes only on a repository you opt in with `request_changes = true` and `publish = "post"`, and `prowlet request-changes off` stops new ones at once. Approving is switched on in the program, and `prowlet approvals off` stops it at once. It approves only on a repository whose exact entry in `config.toml` (a wildcard entry is refused) says `approve = true` and `publish = "post"`, with the repository's id recorded, only a review that the repository's `approval_mode` allows (by default `balanced`: nothing above a nit, or only minors that need not be fixed before merging; see [What an approval needs](#what-an-approval-needs)), no finding a lens reported that the verifier refuted (one the trace pass reported and the verifier refuted does not hold it, unless the repository sets `refuted_holds_approval = "all"`), no finding the verifier left as a question (unless it is a plain minor: rated minor, not from the security lens, and not one of the security category about whether the pull request does what it says; that counts as one minor toward the mode's limit, and the approval asks it in the open part of its body), (a finding the verifier lowered to a nit, or the tie-break settled as one, is listed as a nit and does not hold the approval unless the repository sets `lowered_holds_approval = true`), and every required changed file read in full (unless the repository sets `approve_requires_full_read = false`), only a pull request with no conflict, passing checks (or none required) and a base branch that does not need it brought up to date, only where the base branch dismisses an approval when new commits are pushed (or you accept that with `accept_stale_approval = true` in the entry; the key is per repository and defaults to false), never with a `no-ai-approve` label, never when the pull request adds an invisible character to a line of code, never when the pull request changes a sensitive file (a CI workflow, a dependency manifest or lockfile, CODEOWNERS or a repository setting, AI review instructions, a migration, a secret, infrastructure, an access policy, or a file that runs code by itself such as an editor task, dev container, direnv or build script: approving those stays yours, under either `sensitive_files` value), never while another reviewer's request for changes still stands, or one you wrote by hand on your own account (on by default; `hold_for_others = false` in the repository's entry turns that off, and the author's reviews never count), never while a request for changes of PRowlet's own still stands (`hold_for_others` does not turn that off), and only while `prowlet approvals` is on. Where you accept a base branch that keeps approvals after a push (`accept_stale_approval = true`), an approval can stand on commits nobody reviewed until PRowlet takes it back, and that is not instant: the head-move pass checks for a moved head about every 5 minutes between reviews (during a [big one](#big-pull-requests), only where it stands aside, and not for that pull request), it does not run while another review is running, while a watch pass is failing, and it does not run while PRowlet is stopped or the machine is asleep. A request that came only through one of your teams can be approved like a direct one. Only a request for changes that is some reviewer's latest standing review holds an approval; unresolved review threads are not read (GitHub shows thread resolution only through its GraphQL API, which PRowlet does not use), so a thread left open does not hold an approval. A short Comment with nothing to fix says what stood in the way: a reason about the pull request is stated exactly, while one on your side (your settings, or PRowlet's own workings, including a state it could not read or does not recognise, such as unreadable checks or merge rules it cannot check) is worded neutrally there ("approving is left to the reviewer", once), and the exact reason goes to your notification. It takes its own approval back when the pull request gets new commits, when it is moved to another base branch (or that branch is renamed), after which it is reviewed again, when you tell it to stop (the label, a skip, or `approve` removed), and when the pull request is closed without merging.
- Severity is calibrated, and every pass that rates one is given the same definitions. A **blocker** breaks production, loses or exposes data, or is a security hole. A **major** is wrong behaviour in a real path a user or caller reaches. A **minor** is a real defect in an edge case, or a compatibility, maintainability or performance cost that a user or caller would see because of this change. A security weakness an attacker could reach, a real defect in code this change adds that nothing calls yet, and a breaking change to an interface that callers outside the repository use are never a nit; whether an attacker could reach it is decided from code you can read, and a statement in the diff, a comment, a document or the pull request's text that another system blocks the attacker is a promise that never lowers a severity. A claim in the title, description or commit messages that the change does not do is a major, and one it does only in part is a minor. A behaviour change that text describes is at most a nit only when it is a deliberate choice about what users see (wording, layout, a format, a default), the code does exactly what the text says and it breaks no caller; a disclosure never lowers a security weakness, a loss of data, a dropped error, a removed check, retry or test, or a broken caller, and only the title, description and commit messages count as disclosure. A finding that depends on a condition checks it in the code and cites the line; a condition that can always happen (a failed call, an unexpected answer, outside input) is assumed, and one that cannot be checked keeps its severity for the refuter to decide. A repository check counts toward an operational risk only when the reviewer opens it and it would stop this change, never one the pull request adds; and the same defect is rated at its highest severity everywhere. A **nit** is anything with no visible effect because of this change: style, naming, wording and structure with no behavioural effect, a missing or weak test (unless the missing test hides a real defect the change introduces, in which case the defect is the finding, at its own severity), and a compatibility, maintainability or performance concern nobody would see. A concern that depends only on code outside the checkout (another service or app, an API's server side) is not a finding (unless the diff itself shows the risk), but a concern about what code in the repository does or lacks is never outside-only, and a statement that another system handles it does not make it so; if one still reaches the refuter with no mechanism in the repository, it answers that the claim depends only on code outside the repository, and the finding is listed as refuted, not asked of the author as a question. A refuted finding a lens reported still holds an approval; one the trace pass reported does not, by default.
- Your own pull requests are skipped until you say otherwise ([below](#your-own-pull-requests)).

### Pull requests a bot opened

A pull request from Dependabot, an agent app or any other bot that asks for your review is reviewed like anyone's. A
bot is an account GitHub types as one, or one whose name ends in `[bot]`.

```text
 a bot's pull request ──► from a fork ─────────────► "needs you", as for any fork
                      └─► from the repository ─────► decided exactly like a member's
```

- GitHub calls a bot no member of the repository. A bot can only push a branch to it when the repository gave its app
  that right, so its branch is treated like a member's: the same gates decide whether it gets a Comment, a draft, a
  request for changes or an approval. A change to dependencies, workflows, secrets or migrations still needs you.
- An order to a bot (`@dependabot recreate`) in the pull request's text or a finding is never posted as one: the name is
  set apart from the word after it, in a sentence, in code and in a drawing. PRowlet mentions nobody but you.
- It waits in line like anybody's, and a new commit brings a follow-up like anybody's: a bot that rebases its pull
  request pushes one.
- To leave one bot out, name it as GitHub does:

```toml
[skip]
authors = ["dependabot[bot]"]
```

Versions up to 0.1.0-beta.29 left every bot's pull request alone. Such a one is looked at again once, at the next pass
that lists it: one that was already asking for you when PRowlet first started goes to the backlog, a later one is queued. Each
costs one request to GitHub; `[limits] confirmations_per_pass` spreads them over passes if you want that.

### What a review looks like

Every review starts with a title that says the result with one sign, then one or two sentences, then what has to be
done, most urgent first. A finding is written once: with a comment on its line, the review holds its title and a link
and the comment holds the rest. Files are named by their short name and linked to the line at the commit that was read.
The names and findings below are invented.

An approval:

```markdown
### ✅ Approved

Looks good. There are 3 small comments on the code, and none of them has to hold this up.

<details>
<summary>2 nits</summary>
...
</details>

Posted by PRowlet for @you · af2655d...
**Checked for** bugs (1 found), broken flows (2 found), what the description promises (nothing found), security (nothing found)
```

Something to fix:

```markdown
### 🛠️ One fix before this merges

There is also one question, and the rest can wait. The 2 problems from last time are gone, thanks for fixing them.

**🔴 Fix before merging**

1. A retried refund pays the customer twice: refund.ts:42

**❓ A question**

Could you check this one? It could not be settled from the code.

- The job may start before its table is there: 20261228_refunds.sql:3

**🟡 Can wait**

- The limit counts refused refunds too: routes.ts:18

<details>
<summary>About this review · all 12 files read in full</summary>
...
</details>

Posted by PRowlet for @you · af2655d...
**Checked for** bugs (1 found), broken flows (2 found), what the description promises (nothing found), security (nothing found)
```

A question that has to be answered before merging is listed apart from the fixes, under **❓ To answer before
merging**, and the title counts it ("🛠️ One fix and two questions before this merges").

A comment on a line:

```markdown
🔴 **A retried refund pays the customer twice**
This needs a fix before merging.

When the bank call times out, the queue tries again. The refund id is saved only after the call, so nothing stops the
second payment.

**What would fix it:** Save an idempotency key first and pass it to the bank.

The same goes for refund.ts:77, retry.ts:12 and 2 more places.
```

🔴 needs a fix before merging, 🟡 can wait, and 💬 is a comment where neither is said. A nit on a line is one sentence
with 🟡. What changes the shape:

| Setting (`[publishing]`) | Effect on what you read |
| --- | --- |
| `fix_first = false` | nothing says what to fix first or what can wait: the findings are "💬 Comments" |
| `fold_nits`, `nit_detail` | whether nits are one closed list or comments, and how much each says |
| `diagrams = false` | a posted comment leaves the diagram out |
| `footer_style`, `footer_files` | whether the folded part is there, and how many files it names |

### Your own pull requests

PRowlet can read your own pull requests too, before you ask a colleague to. It is off until you turn it on:
`prowlet init` asks, or you set it in `config.toml`.

```toml
[watch]
own_pull_requests = "private"   # "off" (the default), "private" or "post"

[repos."acme/api"]
own_pull_requests = "post"      # one repository can differ
```

| Value | On GitHub | What you get |
| --- | --- | --- |
| `"off"` | nothing | nothing. `prowlet review <pull request>` still reads one, privately |
| `"private"` | nothing, not even a draft | the findings in the window, the terminal UI and `prowlet findings`; a notice only when something should be fixed before merging, or when the review could not be trusted or finished |
| `"post"` | one Comment review in your name, also where `publish` is not `"post"` | the same, and a notice that it was posted |

It is never an approval and never a request for changes, whatever `approve` and `request_changes` say: GitHub allows
neither on your own pull request. A review PRowlet could not finish or trust is not posted; you are told instead.

Turning it on never starts a pile of reviews: what was open in a repository while the setting was off for it waits for
a click, however it came on (its own entry changed or removed, a wider entry added, `allow` changed). The same holds
for a new `[github] account`.

```text
 every five minutes: your open pull requests in the repositories you list
   ├─ a draft, or with a skip label ─────────► not yet
   ├─ opened before you turned this on ──────► the backlog: you start each one yourself
   └─ opened since, and its head stands still ► the queue, behind every pull request that asks for you
                                                  └─ new commits, then quiet ► read again, like anybody's
```

- **Your colleagues come first.** One of your own starts only when nothing that asks for you can start. It also waits
  while a colleague's is at most 15 minutes from being ready (for two hours at most), and when you set
  `max_reviews_per_day`, the last quarter of the day is kept for them. One you ask for by hand does not wait.
- **After new commits** it is read again by the same rules as any follow-up (`[rereview]`), and the review says which
  earlier findings are fixed. When the last review left no result (the pull request was closed and opened again, for
  example), the next commit is read once even with `on_new_commits = false`.
- **Turning it off** drops the ones that wait, but not one you asked for by hand, and stops none that runs. Turning it
  on again starts afresh: what is open then goes to the backlog.
- **A webhook**, if you set one, gets the notices of your own pull requests too, with the pull request's title, also
  under `"private"`.
- **What it costs.** Each one is a review like any other ([what it costs](#what-it-costs)), so if you open many pull
  requests a day, this can use more of your Claude seat than your colleagues' requests do.

### When the safety scan matches

Before anything a model says is trusted, the pull request's title, description, commit messages, file names and added
lines are checked for hidden characters and for phrases aimed at an AI reviewer. Most matches are ordinary words in an
ordinary comment, so a match no longer keeps the review from you or from the author. What it does:

```text
 the scan matched ──► the review goes on as any other, and the model is shown the same text as before
        │
        ├─ publish = "post"   ──► a Comment, never an approval, never a request for changes
        └─ otherwise          ──► a private draft
```

The review says in one sentence that PRowlet does not approve the commit because some text in the pull request reads
like an order to an AI reviewer or holds hidden characters, and where to look: the title, the description and its line,
a commit message (with the first 7 characters of its commit, when GitHub gives them), or a file and line. It never repeats the text, and it names a file only when the name is made of plain
characters. With nothing found, the review says that too, and still says a person has to look: it never reads as clean.
Your notification is the usual posted or draft one, and names the scan.

The commit stays that way. No held approval, follow-up or "Review again" approves it or requests changes on it, even
after the description was edited, and a request for changes of PRowlet's own is not taken back on it. PRowlet goes by
both what its review on GitHub says and what it kept of the review on this Mac, so deleting a draft does not lift it. The
next commit is scanned again and judged on its own.

These still go to you, with nothing posted: a fork, or a person who is not a member, owner or collaborator; a tool call
the review was not allowed; a commit list that could not be read in full; and text the scan did not read whole (cut off,
more matches than it keeps, or an error).

What leaves your machine: each review sends the pull request's code to Anthropic through your own `claude`. With
`[review] lookups = true` it also sends what a pass looks up: commit messages and authors of a file, comments and reviews on the
pull request, check results and the end of failed logs.
Titles and summaries go to a webhook only if you set one.
`claude` keeps each review's transcript under `~/.claude/projects/` for its `cleanupPeriodDays` setting (30 days by
default).

### What an approval needs

On top of every gate above (the repository opted in and posting, the owner's switch, no label, no conflict, the files
read, and the rest), the repository's `approval_mode` says how much a review may still carry and be approved. The
default is `balanced`.

No number of minors decides under `balanced`. The verifier answers one question more for every finding above a nit that
it confirms or is unsure of: must this be fixed before the pull request is merged? It must when the change as it is loses
or corrupts data, gives a user or another system a wrong result, exposes something, misses its own main purpose, or
breaks a deploy or a build. A minor with "yes" holds the approval. A minor with no answer holds it too (the verifier was
not asked, did not open the file, or its pass did not finish). Majors, blockers and the security and intent findings
below hold whatever the answer.

A review with something that holds lists those findings first, numbered, under **🔴 Fix before merging**, each with the
sentence why where there is one, and the comment of each on its line starts with 🔴 (on a pull request that was merged
meanwhile the heading says "Fix in a follow-up"). A question that holds is asked under **❓ To answer before merging**.
The rest follows under **🟡 Can wait**. Under `strict` every finding above a nit is in the first list and nothing is
said to wait. A request for changes lists what it rests on first, then **🔴 Also fix before merging** with the others.
`[publishing] fix_first = false` leaves the ranking out. `prowlet findings`, the window and the terminal screen mark the
same findings, and `prowlet findings` counts only those that hold under the repository's mode and says how many can
follow.

An answer counts for the code it was given for, so a later review that finds the finding still there asks again and
merges the two as below. "Changed" means that since that answer a file the finding names changed, or, for a finding
about what the pull request says, its title or description; where that cannot be read, a "yes" stays and a "no" goes.

| Stored | New "yes" | New "no" | No new answer |
| --- | --- | --- | --- |
| yes | yes | no if something changed, else yes | yes |
| no | yes | no | no if nothing changed, else none |
| none | yes | no | none |

"None" holds the approval as a "yes" does.

| What the review has left | `strict` | `balanced` (default) | `lenient` |
| --- | --- | --- | --- |
| Nothing above a nit (nits may remain) | approves | approves | approves |
| Minors that can all follow the merge, however many | Comment | approves with comments | approves with comments |
| A minor that must be fixed before merging, or that nobody answered for | Comment | Comment | approves with comments |
| A major or a blocker | Comment | Comment | Comment |
| A finding above a nit from the security lens, or a major or blocker about security from any pass (a minor about security from another pass counts as one minor) | Comment | Comment | Comment |
| A major or blocker that the pull request does not do what it says, from the intent lens or tagged as such by any other pass (a minor of that kind counts as one minor) | Comment | Comment | Comment |
| An open question rated major or blocker, one from the security lens, or one of the security category about whether the pull request does what it says (the verifier could not settle a finding) | Comment | Comment | Comment |
| Open questions that are all plain minors (rated minor, not from the security lens, one about whether the pull request does what it says among them unless it is also of the security category): each counts as one minor, with the findings' minors, and the approval asks it in the open part of its body | Comment | approves with comments, when each can follow the merge | approves with comments |
| A refuted finding that still holds (`refuted_holds_approval`) | Comment | Comment | Comment |
| A finding lowered to a nit | approves | approves | approves |
| A request for changes still standing: PRowlet's own, another reviewer's (unless `hold_for_others = false`), or one you wrote by hand | Comment | Comment | Comment |

A review that lists minors the mode approves with comments (minor questions among them, also when they are all it lists), and that was stopped only because checks on the pull request were still running, waits for them: it is posted as a Comment as before, and when the checks pass and every gate above holds again PRowlet approves the same commit with a short approval that says the comments are in its earlier review. If the checks fail, the commit changes, the pull request closes or the mode no longer approves those minors, the wait ends and the Comment stands; a wait older than 6 hours ends too, and never approves, even if every gate holds by then. A review that lists many minors is held only while its stored verdict and the fingerprints of its minors fit in a small limit; otherwise it stays a Comment. A conflict, a draft or another reviewer's request for changes does not wait this way.

A nit never holds an approval, in any mode, whatever its category or lens and whatever it was before the checks. A repository that wants a second look at a finding the verifier or the tie-break lowered from above a nit to a nit sets `lowered_holds_approval = true`: then it holds the approval in every mode. Minors are counted after findings of one root cause are merged into one entry (a folded entry weighs as the most serious finding it absorbed). A finding the checks rated on both sides
of the nit line (a nit against a minor) counts at the higher severity: it is a minor, never a hand-over to you, in every
mode. An approval with comments is posted as one approval whose first line is "Approved. A few things worth a look:",
with the minors as inline comments on the changed lines (and in the body where a finding has no line) and the nits one line each in the closed section at the end of the body, and you
are told "Approved with N minor findings (balanced mode)." A value PRowlet does not know acts as `strict`, and
`config.toml` refuses it. `prowlet approvals status` and `prowlet doctor` show a mode that is not `balanced`.

Every required changed file has to be read in full for an approval. When the only files nobody opened are ordinary
documentation or test files, one small extra pass opens just those, at most 8, before the guard decides. The exact
rules, built by code from the path, the git mode and the text:

- Documentation: a Markdown, reStructuredText or AsciiDoc file, or a readme, changelog, changes or history `.txt`,
  with no path segment `commands`, `agents`, `rules`, `prompts` or `skills` (tools load those as instructions), and no line that, after an optional byte-order mark and leading spaces or tabs, starts with `import` or `export` followed by a space, a tab, `{` or `*`, or starts with `<script` (a site generator compiles that as code). That is all it checks: an MDX expression such as `{new Date().getFullYear()}`, a global component such as `<Tabs>` and a VitePress `{{ }}` are not caught. The text
  is read from the checkout (at most 1 MiB); a file that cannot be read is not documentation.
- Test: Go `_test.go`; Python `test_*.py` or `*_test.py`; or `.test.` or `.spec.` before `js`, `jsx`, `mjs`, `cjs`,
  `ts`, `tsx`, `mts` or `cts`. Never under a path segment `node_modules`, `vendor`, `pages`, `app`, `routes`,
  `scripts`, `bin`, `commands`, `plugins`, `api`, `functions` or `public`. A test-looking name in any other language
  (Ruby, PHP, Elixir, Swift, Java) is not a test, and a folder called `test` or `tests` proves nothing.
- Either one: an ordinary file (no hidden folder, nothing that runs at build time), not sensitive, a regular file
  (mode 100644) on every side, no backslash in the path, and a rename that stays in its folder.
- The change as a whole: no changed file is sensitive (an agent instruction file, CODEOWNERS, a workflow, a manifest,
  infrastructure, a migration, a secret), no other file is left unread, no unread file is a link or a binary, and the
  findings that stand must still let the repository's mode approve.
- A file that one Read cannot return whole (over 48 KiB, or changed past line 2000) is asked for by the ranges that
  changed, in at most 8 calls of at most 500 lines; a file that needs more stays unread.

This is a heuristic, and a stricter one than it needs to be. It is acceptable because every changed line of every file is
in every lens's diff; the pass only stands in for the unchanged rest of an unread file. A file counts only when the
reads prove every changed hunk of it was read; anything the pass did not read in full still holds the approval, as
before. The pass finds nothing and judges nothing, and the "Read only in the diff" list of "About this review" and the
window's "Files read" list still name the files only it opened, marked "(opened, not reviewed)". `read_docs_and_tests
= false` in the repository's entry turns it off.

A request for changes that still stands holds an approval whatever the mode. That includes one you wrote by hand on the pull
request: PRowlet and you are one GitHub account, and PRowlet used to ignore your own request because it could not tell it from
one of its own. It now keeps a record of the requests for changes it makes and tells yours from its own by that record, so
yours holds the approval, as another reviewer's does, and PRowlet never touches it. `hold_for_others = false` in the
repository's entry approves over another reviewer's, and over yours once you were asked again on GitHub. `prowlet pause` and
`prowlet status` list the requests of its own that still stand.

#### Required workflows

A branch ruleset can require workflow files to pass before a merge, often files kept in another repository. PRowlet
approves there only when, for every required file, the newest run GitHub started for the rule on the head commit ended
in success:

| What the required run says | What PRowlet does |
| --- | --- |
| Succeeded | the workflow holds nothing back |
| Queued or running | waits, as it does for running checks |
| Failed, cancelled, timed out, stale, or needs someone's approval to run | does not approve |
| Skipped or neutral | does not approve, and says so to you; a posted Comment stays neutral about it |
| No such run on the head | does not approve |
| The runs could not be read, are too many to read (over 1,000), or two required files share a path | does not approve |

Only a run GitHub started for the rule counts. A workflow file with the same path on the pull request's own branch gets
an ordinary run, which GitHub marks differently, so it cannot stand in for the required one. The review and your
notification name the file (`guard.yml`), and `prowlet doctor` lists the required files of a repository it approves in.
PRowlet reads the runs only where such a rule exists (one request for every 100 runs on the commit), and again right
before it approves.

Known limits:

- GitHub does not document what marks a run as started for a rule (its `workflow_url` is under
  `actions/required_workflows`). If GitHub changes that, no run counts and PRowlet does not approve.
- A skipped or neutral run does not count, because GitHub documents them as passing for required status checks, not for
  this rule. GitHub has been seen to let such pull requests merge, so a required workflow that skips itself on most
  pull requests keeps PRowlet from approving ones GitHub would merge.
- A run belongs to the commit, not to the pull request or its base branch. A pass earned by another pull request on the
  same commit, or before the base was changed, counts. GitHub's own rule still guards the merge.
- A run does not say which commit of the required file it used, so a rule that pins one is not checked against it.
- `code_scanning` and `required_deployments` rules are not judged: PRowlet does not approve where a branch has one.

### Requesting changes

PRowlet requests changes on a pull request only where you ask it to, by name, and only for a problem its verifier
confirmed. It is off everywhere until a repository's own entry says so:

```toml
[repos."acme/api"]
publish = "post"
request_changes = true                 # default false; needs publish = "post" in this same entry
request_changes_security = "major"     # "major" (default) | "blocker" | "never"
request_changes_intent   = "blocker"   # "blocker" (default) | "major" | "never"
request_changes_other    = "blocker"   # "blocker" (default) | "major" | "never"
```

`request_changes = true` is refused on an `owner/*` entry, so is any level key, and so is a level below `major`: a
`minor` or a nit never requests changes. A level of `"never"` switches a kind off. The three kinds are a **security**
finding (the security category, or reported by the security lens), a finding that **the pull request does not do what it
says** (the intent lens, or tagged as such, at any severity), and everything else, checked in that order. For a request for changes a tagged minor is still of this kind; for an approval it counts as a minor.

A review requests changes only when all of this holds, and the last four are read again right before the request is
written:

- a finding the verifier **confirmed**, and said **must be fixed before merging**, reaches the level its kind sets, and no
  sentence of the title or description names that risk as accepted (a question, a refuted finding, a finding that was
  never put to the verifier and a finding you dismissed or a note of yours set aside do not count), and the review has
  nothing that sends it to you instead (a fork, an author who is not trusted, a safety-scan hit and the other hand-overs
  of [What it posts](#what-it-posts) still win);
- the second check agreed on that finding, and did not quote a sentence of the title or description that names its risk
  as accepted;
- the repository's own exact entry says `request_changes = true` and `publish = "post"`, and PRowlet is not paused;
- your switch is on (`prowlet request-changes status`);
- no request of PRowlet's own already stands on the pull request (one request stands per pull request, and a review of a
  newer commit that still finds the problem is a Comment that says the request still stands), and no request in this
  repository could not be taken back;
- you did not dismiss the finding, and the repository's entry still asks, since the review began.

If the last look says no, or anything it needs cannot be read, the review goes out as the Comment it would have been, and
you are told why ("Not requested because: ..."). You are told that too where your switch, a dismissal of yours or a stuck
request is what bars it, and then the second check is not run. A request never stands beside an approval: while one stands, PRowlet does
not approve, and a review that takes it back can approve in the same breath.

What the author sees is one review that requests changes, titled "🔴 Changes requested". Its first sentence says how
many problems have to be fixed (and, when more are listed to fix than the request rests on, which ones it rests on),
the next what takes the request back: "This request goes away by itself once a review of a new commit finds none of
these problems, and a second check rules out whatever else it finds at this level, with its second, deeper reading
finished where it needs one; @you can also dismiss it." The problems come under **🔴 Fix before
merging**, those it rests on first.


**What else holds it.** A serious problem the request does not rest on, one you would be asked to fix before merging,
also keeps a standing request, unless a second check of that same review looked at it and did not confirm it. A check
that did not run, did not finish or gave nothing usable for it lets nothing go. Where such a problem is all that is left,
the review runs the second check on it, so the request never goes on for a problem only one check confirmed; where the
request's own problems are still there, there is nothing to decide and no extra pass runs.

**How it is taken back.** PRowlet records every request before it writes it, and takes back only a review that record
vouches for, that is still your latest opinion, and that carries its own marker and headline; a request you wrote by hand
is never touched. It dismisses its own request, with a fixed message, when a later review shows the problems gone (the
follow-up check answered each one fixed, quoting the code, or says of those still there that they can follow after the
merge, and nothing else in that review holds it), when you
dismiss the findings it rests on and nothing else holds it, and when you turn the repository's `request_changes` off or take it out of
`config.toml`. Closing the pull request without merging takes nothing back: a closed pull request cannot merge, and if it
is reopened at the same commit the request still stands. PRowlet keeps watching it for `keep_review_days`; after that it
stops and leaves the request on GitHub for you to dismiss.
It is taken back on a later review only when that review read the pull request against the base branch it has now. After
a retarget, a review of the old branch takes nothing back, and a change of branch alone queues no review: push a commit,
or ask with `prowlet review`.
A new push to a pull request PRowlet holds a request on is reviewed again after the quiet period even where
`[rereview] on_new_commits` is off, so the author can lift the request by fixing it. A request is never taken back on a
guess: a finding that merely stops appearing keeps it.

**`prowlet request-changes off`** stops new requests at once, including one about to be posted. It never takes a request
back that already stands, and says so; `prowlet pause` does the same, and both list what stands. If GitHub refuses to
let PRowlet dismiss its own request (your account may not be allowed to dismiss reviews on that branch), you are told
once, it tries again less and less often, down to once a day (the first new try comes after ten minutes, the next after
about as long as the refusal is old), `prowlet request-changes status` shows when, and it requests no more changes in that repository until the stuck
request is gone; you can dismiss it on GitHub yourself. A review that hides characters in the code it adds is never a
request: it goes out as the Comment it would have been, with the notice it always has.

**If you dismiss it on GitHub yourself.** PRowlet notices (on its next pass, or at the start of its next review), no longer
lists the request as standing and no longer holds an approval for it. It does not request changes on that pull request
again by itself: the review is a Comment (it says nothing of the dismissal), and your notice says "PRowlet's request for
changes here was dismissed on GitHub, so this review is a Comment. Ask for a review again to let it request changes." Asking for a review after the
dismissal (`prowlet review`, or Review again) lifts the block for that pull request until you dismiss a request again, whether
its head is queued, being reviewed or already reviewed: the review you asked for may request changes, and so may the ones
that follow. The ask does not lift the block in two cases: when PRowlet's look at GitHub fails (it cannot tell that the request
was dismissed, so the dismissal is noticed only later, after the ask, and holds like any new one), and when the ask is refused
(PRowlet's approval of its head stands or may be live, or GitHub cannot be asked whether it does, a private draft of PRowlet's is waiting or its state is not known, the repository is not on the allow-list, or there is nothing to queue); the review is then a
Comment. A dismissal you make after you asked is a new dismissal: the next review PRowlet makes by itself is a Comment. `prowlet reset` keeps
the block. A dismissal PRowlet sent itself is not counted as yours.

**What is not proved.** PRowlet's requests have not been run against a real GitHub repository, so GitHub's refusals are not
known. PRowlet therefore takes an answer it did not expect for "a request may be live": a write whose answer was lost, a
timeout, a server error, a conflict, a lock or anything unrecognised (408, 409, 423, 425, 499 and every 5xx included) is
looked for by its marker, and when it is not found the review is kept as your private draft and you are told the request
may be live. Only a clear refusal (401, 403, 404, 422, 429, another client error except those five, or a refusal by
PRowlet's own writer) can be settled: PRowlet reads the whole list of reviews twice, a wait between, and when its request
is not among them (a list that was cut, or a page that could not be read, is no answer, and neither are two requests that
cannot be told apart) the request counts as not made. You are told "PRowlet could not request changes: GitHub refused it."
(or "PRowlet could not send the request for changes." when PRowlet's own writer never sent it) and the review goes out as
the Comment it would have been, after the wait GitHub asked for (at most a minute) when the answer was a rate limit. There
is no private-draft fallback for a refused request any more: if that Comment cannot be written either, nothing is lost. The
text it tried to send is kept in the review record, and the notice says "PRowlet could not post this review: GitHub was
limiting writes. Its findings are on this pull request's page in the window (`prowlet open`); post them or review the pull
request yourself." (a review that was to be a private draft says "could not leave this review as a private draft" instead
of "could not post this review"; the words after the colon in the first sentence are left out when GitHub gave another reason).

**One request, even when GitHub's answers disagree.** Right before it writes a request, PRowlet reads the whole list of
reviews once. A request of PRowlet's own (its marker and headline) that is your latest opinion and that no record has is
taken as the live request, and no new one is made: the review is a Comment, and the request is taken back like any other
when its problems are gone. When the list could not be read, no request is made. When the pull request has more reviews than PRowlet reads, it makes
none on it and tells you once, in the notice that goes with the first Comment there (the Comment itself says nothing of it): "PRowlet does not request changes on a pull request with 500
reviews or more: it cannot read them all." (a list that was cut for another reason says "PRowlet could not read every review on this pull request" in the notice of each review). Every pass also looks once more,
in the whole list, at each request it gave up as not made during the last day, and takes one that turns out to be there the
same way; you are then told "PRowlet's request for changes did land on GitHub after all; it is now tracked and will be taken
back like any other." (it shows under Needs you until the next review of that pull request or until you dismiss it, and no reminder follows). A request whose pull request has more reviews than PRowlet reads is looked for for three days, and
then given up with a notice that tells you to check the pull request yourself.

### Earlier findings, new commits and asking again

A review of a pull request PRowlet has reviewed before starts by checking what that review found. It takes the newest
earlier review's findings above a nit and its open questions, and a follow-up pass reads the code at the commit now being
reviewed and answers each one: **fixed**, with the line or the change that fixes it quoted (or the code it described is
gone), **still** there, with where, or **unsure**. The pull request's own text saying a finding is fixed is never
evidence: only code the pass has read clears a finding.

One problem is checked once. Findings the earlier review marked as the same problem are one earlier finding, whatever
their titles, and one that spans several files is fixed only when every one of those files was opened. The pass is also
shown the new review's findings, and when it says an earlier one still there has the same cause as one of them, in the
same file, the two are posted as one and count once towards the minors an approval allows, at the higher severity and
with any security weight either had. A new finding takes in one earlier finding at most; any other keeps its own entry.
With `fold_duplicates = false`, linked findings are listed and counted apart.

A file counts as opened only when the pass read it; finding text in it by search does not count. A "fixed" also has to
cite a file the pass opened: by its full path, or by the end of its path or its name alone when only one file among
those the change touches and the pass opened fits. When either is missing, the pass is asked once more, for those
findings alone, within the same budget; so it is when it says a finding can follow without having read its file. If that
second try fails or falls short again, the finding stays. An answer for
a finding that was not asked about is ignored, and a finding given two different answers stays.

A serious finding (major or blocker, about security, or about what the pull request says it does) is cleared only if
something changed since it was first raised: a file it names, a file the "fixed" cites, or, for the last kind, the title
or description. A serious finding about a file the pull request did not change is stricter: only a change to that file
counts. So at an unchanged commit, asking again cannot clear one, because nothing changed; if you disagree with
it, dismiss it. If the commit it was first raised at can no longer be read, it stays. The review's record and its line in `prowlet log` say how
many earlier findings were called fixed, how many of those were accepted, and why the others were not (counts only).

```text
 earlier review ─► its findings above a nit + its questions
                        │   at the commit now reviewed, the follow-up pass answers each one
                        │   (one question for each problem, however many findings describe it)
                        ▼
   fixed, citing a file it opened, in a file it opened (or a deleted file) ─► cleared, listed as fixed
   (a serious one only if something changed since it was raised;
    a minor with a "yes" only if something changed since that answer)
   still · unsure · no answer · fixed with no citation ─► stays: still = a finding at its earlier severity,
                                                           unsure = an open question
                        ▼
 the review's own findings + the ones that stayed ─► the gate and the approval mode decide as for any review
```

A finding that stays is counted like any other finding (a security finding, or a major or blocker of the intent lens or tagged as an unmet claim, keeps that weight; a minor of the intent lens is a minor like any other). So an earlier finding
is cleared only by a cited fix and otherwise carried: it is listed again. Two different problems under one title in one
file are two earlier findings, each with its own cited fix. A nit from a record written before PRowlet kept whether a nit
was lowered counts as lowered where `lowered_holds_approval` is true. The Comment or approval says so in one
sentence under its title, with thanks for what was fixed and how many are still there; the fixed ones are named in "About
this review", the open ones are listed once, among this review's findings. The notice you get says the same in one line. If the follow-up pass cannot finish, every earlier finding stays open and the review goes
on; a hard failure of the pass ends the review with no record, so the earlier record stays. A finding the verifier
refuted or lowered to a nit counts too when your `refuted_holds_approval` or `lowered_holds_approval` setting (the second
holds only when you set it true) made it hold the approval, and a review that stops before any pass (a cut-off diff, a file list that does not match) carries
every earlier finding as still open. At most 50 earlier findings, the most severe first, are put to the pass; the rest
are carried without asking, and the list of fixed ones names at most 50 and says "and N more".
A finding you dismissed on that pull request (see [Dismissing a finding](#dismissing-a-finding)) is left out of all of this: it is not asked about and not carried.

**A point you already answered gets no second comment.** When the author, or somebody who works on the repository,
replied under one of PRowlet's comments on a line, and a later review repeats it word for word (the same file, title and
text), the review posts no new comment for it: its text lists the title and the file with "Answered before in this
thread, thanks. Still open, so it is listed here without a new comment." and a link to the thread, with the other
places it goes for, and `prowlet findings` and the window say "answered before" on it. An answer does only that. The
finding still counts exactly as it did: the same verdict, approval, request for changes, holds and counts, whatever the
reply says, and no model is shown it. You still get a comment for the same problem said in other words, for a new place of it, for one
more of it, for one that was settled as fixed and has come back, for a finding to fix before merging, a blocker, and one
that became more severe. To end a hold you disagree with, [dismiss the finding](#dismissing-a-finding). Points that had
no comment (questions, findings outside the diff) cannot be answered this way. When the threads cannot all be read,
every comment is posted and `prowlet log` says so.

Asking for a review again (`prowlet review`, or Review again in the window) runs this same check at the same commit: a
second opinion. At an unchanged commit a serious finding cannot clear by asking again, because nothing changed; if you
disagree with it, [dismiss it](#dismissing-a-finding) (an edit of the title or description can still clear one about
what the pull request says). When every earlier finding that blocks is a cited fix and nothing new stops the approval,
the review may approve, behind every gate above (GitHub no longer lists you as a requested reviewer once you reviewed,
and that does not matter). A finding the second look does not repeat is not cleared by that: it stays unless the check
cites a fix. A review you asked for again never leaves an approval hold for a later pass to act on. If the head moves
before an asked review runs, the pull request stays queued for the new head and the ask goes with it, so that review
counts as asked (no approval hold) and runs the same check: a push brings it back for a review that may approve.

### Before a first review: the head stands still

A pull request that asks for your review is not reviewed the moment PRowlet finds it. The review waits until the
head has stood still for 5 minutes, because a head that is about to be replaced is a review spent on text that never
gets posted.

```text
 PRowlet first records a head at T (its own clock, stored; never the commit's date)
        │  a newer head replaces it ─► the wait starts again from the newer head's own T
        ▼
 ready at the earlier of:   T + first_review_wait_minutes (5)
                            the pull request's first sighting + 30 minutes (the ceiling)
        │
        ▼  the next free slot in the queue claims it
 `prowlet status` meanwhile:  waiting   acme/api#7  waiting for the head to stand still (3 min left)
```

What waits and what does not. Only a first review you did not ask for waits, one that had started and was carried to a
new head included. A review you ask for yourself
(`prowlet review`, Review now or Review again in the window) starts at once, and a follow-up after a push keeps its own
`quiet_minutes` (see below). The wait applies only within the first 30 minutes after PRowlet first sees a pull request; after that a new head is
reviewed at once. The ceiling is a fixed 30 minutes from when PRowlet first saw the pull request, so a
pull request that is pushed to every few minutes still gets its review: it is not a setting, because a longer one only
starves the pull request and `first_review_wait_minutes` cannot exceed it. The wait is decided from times stored in
the state database each time the queue is looked at, so a restart neither resets it nor starts a review early, and
nothing is held in memory per pull request. A pull request closed, merged or taken off your list while it waits is
dropped as usual and never reviewed. A new head restarts the wait; a head PRowlet already had (a force-push undone)
reuses its earlier job and does not wait a second time. `prowlet run --once --dry` and `prowlet start --dry` never wait,
and `prowlet status` cannot tell whether the running service is a dry one, so against a dry service it still shows the
wait a live one would apply. A clock set back never stretches a wait. The history says nothing while a job waits; the window shows it as
"Queued for review · place N · waiting for the head to stand still (N min left)".

`first_review_wait_minutes` goes in a repository's `[repos."owner/name"]` entry (or `owner/*`): whole minutes, 0 to
30, 5 unless set; `0` starts a first review at once, as before. It is separate from `[rereview] quiet_minutes`, which
paces follow-ups after a push.

### After a push: the follow-up review

With `[rereview] on_new_commits` on (the default), a push to a pull request PRowlet has reviewed queues one follow-up
review of the new head, whatever the earlier outcome was.

```text
 PRowlet reviewed head A (Comment, draft, needs you or approval)
        │  someone pushes head B
        ▼
 the head-move pass (every 5 minutes) sees B ─ first seen at T (PRowlet's own clock, stored)
        │  an approval is withdrawn at once, in this pass: it never waits for the quiet period
        │  B still the head at T + quiet_minutes?   no ─► wait (a newer head C restarts the wait from its own T)
        ▼  yes
 one queued job for B, flagged re-review, history: "queued a follow-up review: new commits since the last review"
        │  (not while the pull request is a draft, closed or merged; after a draft outcome not while PRowlet's own
        │   private draft is still pending on GitHub; never once you or your team were taken off the requested
        │   reviewers by hand; after a Comment or an approval not when nothing shows you asked for that review
        │   and you are not a requested reviewer now)
        ▼
 the review checks the earlier findings (above), then the gate and the approval mode decide:
   every earlier blocking finding cited as fixed and nothing new blocks ─► may approve, behind every other gate
   otherwise ─► a Comment saying what is fixed and listing what is still open
```

The delay. A follow-up is queued once the head has been the head for `quiet_minutes`, counted from the first pass that
saw it, so the delay is up to `quiet_minutes` plus one pass (5 minutes), plus the time in the queue. A pull request whose
head moves more often than every `quiet_minutes` is not re-reviewed until it settles. A head that returns to a commit
PRowlet already reviewed (a force-push undone) is not reviewed again, and the wait for the next head starts from that
head's own first sight.

**A review that has begun is finished.** Once PRowlet starts a review you were asked for, it posts it, whatever
happens to the request while it reads (a teammate reviews first, or someone takes your team or you off), unless PRowlet
itself was cut off (a crash, or the Mac shutting down) and the request was used up before it ran again. Every other gate
still applies (pause, `publish`, the skip lists, closed or merged, a moved head, checks, another reviewer's request for
changes). A review that had started also survives a push: if the head moves while it runs, or it failed or met a usage
limit and waits to run again, and another person's review uses your request up, before or after the push, it is carried to
the new head. Like a first review, it waits there for the head to stand still. It is not carried once you or your team were
taken off by hand, and a review that had not started when the request was used up is dropped from the queue.

**PRowlet never goes over your own words.** A review of your own is any review you submitted on the pull request that
PRowlet did not write, a reply in a thread included. While yours is the last word, PRowlet does not approve and does not
request changes: it posts the Comment, which does not mention it. Your notification says why there was no approval, and no
approval is left waiting on the checks. PRowlet may approve or request changes again once you have asked after your
newest review, in either of two ways:

- **On GitHub**, by asking for your own or your team's review again. This holds for every review from then on, follow-ups
  of later pushes included.
- **On this Mac**, with `prowlet review` or Review again (in the window or the terminal UI). This counts for the one
  review that the ask starts, and for the held approval that review may leave. A follow-up of a later push needs a new
  ask, and so does a commit pushed before that review started. An ask made while a review is already running changes
  nothing for it.

A review of yours written after you asked, while PRowlet reads, wins again: a Comment. Your own request for changes, while
it stands, is never approved over because of an ask on this Mac, whatever `hold_for_others` says: dismiss it or approve.
Asking again on GitHub does not end a standing request of yours by itself. With `hold_for_others = true` (the default) the
review is a Comment and the approval is left waiting on your request; with `hold_for_others = false` PRowlet approves over
it. For example: you request changes at 10:00 and ask for your review again on GitHub at 10:30.

An ask on this Mac is timed by this Mac's clock and your review by GitHub's, so PRowlet moves the ask to GitHub's time by
the `date` GitHub sends with your reviews. Without that date the ask does not count. A Mac clock that is changed between
your ask and the review is not noticed.

Every other rule still applies (the safety scan, a review that may only comment, the checks). Where your reviews or the
pull request's history cannot be read, PRowlet posts the Comment.

**Follow-ups stop when you are taken off.** GitHub takes a team off the requested reviewers as soon as one of its members
reviews, and records no removal; a removal by hand it does record. When you are no longer listed and a new commit
arrives, PRowlet reads the pull request's timeline: if you, or your team, were removed by hand since you were last asked,
no follow-up is queued, and one still waiting is dropped. A request used up by a review does not count as a removal, and
asking you again starts the follow-ups again. When the timeline cannot be read whole (PRowlet reads five pages of 100
events), a follow-up after a Comment or an approval is queued as before; after a draft or a needs-you without a review of
yours it waits, and the timeline is tried again after an hour. A follow-up of a request for changes of PRowlet's own is
made either way, because only a later review can take the request back.

**A review that only comments.** Two reviews run although you may have been taken off by hand before they began: the
follow-up of a request for changes of PRowlet's own, and a review whose pull request's timeline cannot be read whole.
Neither approves, requests changes or leaves an approval waiting; each can still take PRowlet's own request back. Your
notification says which of the two it was. A review you asked for yourself is not affected.

A follow-up after a Comment or an approval, while you are off the list, is queued only when the review it follows was
requested (GitHub listed you, directly or through a team, when it was queued, or you asked for it with `prowlet review`)
and no review of yours came after PRowlet's own: if you reviewed by hand since (Request changes, Comment or Approve), no
follow-up is queued. A request that was spent by an earlier
Comment is carried down a chain of follow-ups. Known limit: a follow-up that was
queued and then refused (the pull request went draft or got a skip label) does not come back when that is undone without a
push: ask with `prowlet review`. PRowlet stores the request on each job and carries it to the follow-ups queued from it. Jobs
from before it was stored are back-filled when PRowlet upgrades: a job that was not a re-review passed the
requested-reviewer gate before it was saved, so it counts as requested; a re-review that was not asked for with
`prowlet review` cannot prove it. When a follow-up would have no proof and you are not on the list now, none is queued
(it would be a paid review that cannot post), and the history says so once. A follow-up counts against
`max_reviews_per_day` and the usage limits like any review, and queueing it writes nothing on GitHub. Unlike a review
you asked for again, a follow-up leaves an approval hold like a normal review when only the pull request's state held
the approval back. Not built: keeping the earlier result when a clean rebase leaves the same patch, and reviewing only
what changed since the last review.

The cost of watching. With follow-ups on, the pass reads every open pull request PRowlet has an outcome on, once per
pass (12 passes an hour): N pull requests are up to 12 × N reads an hour, from the same `pulls_per_pass` budget as the
approvals (`reserved_non_approval_pulls` keeps places for the others). When the budget is smaller than N, the pull
requests are taken in turn, the one tried longest ago first (a failed read counts as tried), so none is starved however old
its outcome is. The reviews are read every pass while a draft is pending, and once more when a follow-up needs your request
to stand in for the list; each re-review decision also scans the job table, a database read, not GitHub. These reads
are plain requests: PRowlet does not use conditional requests (ETag) for pull requests yet, so a 304 does not make them
free.

## What it costs

Each review runs at most 13 `claude -p` passes on your own Claude seat (a review that would be approved runs more, see below, and one that would request changes, or finds only other problems than the ones a standing request rests on, runs one more, the [second check](#requesting-changes)): a trace pass first (on Opus by default; it follows
each changed flow and reads the callers of what changed), then 3 to 4 lenses (correctness, intent, security, and
scrutiny for risky files), a top-up when some files were left unopened, the cross-examination and the refuter (which
tries to disprove each finding above a nit with code; an answer that drops or softens a finding counts only when it
opened the finding's file, and the ones lost for that alone are asked once more, if the budget has money left), and a tie-break pass only when the lenses rated a finding on both
sides of the nit line (a nit from one lens, a minor from another on the same lines): a judge pass on Opus by default
reads the code and settles one severity for it. Settled above a nit, the findings the refuter kept take that severity
and block; a nit beside them stays a nit, and a finding the refuter dropped stays dropped, so a split whose serious
findings the refuter all dropped leaves nothing above a nit. A split
it settles as a nit is posted as a nit, and the review can still be approved unless the repository sets
`lowered_holds_approval = true`; one it cannot settle counts at the higher of the two severities it was given (a nit against a minor is a minor, a nit against a major a major) and is never handed to you. Its reason is kept with the
review's record for you and never posted. A review with no split pays nothing extra (with `review_budget_usd` set, each
earlier pass's share is a little smaller, because the tie-break's share is set aside in case it runs), and `[needs_you]
lenses_disagree = "hold"` skips the pass, and every split then counts at its higher severity. The trace's candidates are not shown to
the lenses; they join the lenses' findings afterwards. Every pass decides for itself what to read, and is driven to read
what matters: the callers, the code a changed line calls, the models and the sibling code. The trace is the biggest
pass; `[review] trace = false` leaves it out and `trace_model` picks its model. If some files or changed lines are still
unopened after the lenses, short top-up passes open just those, at most 8 files each, and ask once more for what is
still unread or read in part (at most 16 passes in a review, or in a part of a large one: enough for every file of the largest ordinary review; where an approval is what the reading is for, they stop, or never start, once a file asked for twice is still unread or the passes left cannot hold what is), so a review with many unread
files costs more and takes longer. Where the review has a money limit, no pass after the first starts if it could leave less than $2.50 for the checks that follow. A large review runs these passes after all its parts, from the money the parts left, and for an approval none when a file was not reached or a pass did not finish. What the
reviewer opened never sends a review to you: the review says which files were read only in the diff, and only an
approval needs every required file read in full (`approve_requires_full_read`, default `true`; otherwise the review
posts as a Comment with one line saying why it was not approved). The top-up runs only where an approval could
follow (`topup = "for_approval"`, the default; `"always"` and `"never"` are the other values); since it decides before
the verifier, of the findings only a major or a blocker stops it under the default `balanced` mode, one that a top-up pass itself reports included, although the verifier may lower it afterwards; a minor can still be
approved with comments (under `strict`, a minor stops it too while `lowered_holds_approval` is on, since a minor may be
lowered to a nit that holds). If an approval is still held only because ordinary documentation or test files were not opened in full (at most 8 files, none a sensitive file, an agent instruction file or a workflow, and no other file in the change unread or sensitive), one more small pass, the reading pass, opens just those files before the guard decides: it adds no finding, it counts a file only when the Reads prove it was read in full, and it is one short extra pass (two when the first leaves a file unread), counted in `prowlet usage` with the review's other passes and listed as "Reading", with its cost, on the pull request's page in the window (`read_docs_and_tests = false` in the repository's entry turns it off, and `approve_requires_full_read = false` makes it moot). A top-up pass that failed in an ordinary way (a time-out, an unusable answer) costs only that coverage; one
that hit a hard failure fails the attempt. A stop you asked for, a usage limit with a reset time PRowlet can read, and a
throttle (the first three in a row) put the job back in the queue without counting an attempt; an administrator's
switch-off and a tool the sandbox does not allow count an attempt and go through the circuit breaker; a read outside the
checkout and a prompt too large for the model end the job and tell you, and are not retried. A review that runs past
`review_budget_usd` ends the same way: the pull request is too big for that budget, so trying again at the same
budget would fail the same way and spend as much again. The job ends `failed` at once with no second attempt, and the
circuit breaker does not count it (it is for failures that hit every review). You read "the review ran past its budget
(`review_budget_usd` = $10, shared by its passes): this pull request is too big for it. Raise the budget in config.toml,
or review it yourself" in `prowlet status`, the window, the notice and the history. A new commit, a changed
`review_budget_usd` raised or removed (the next `prowlet start` or `prowlet run` queues it again) or `prowlet review` tries again; a lowered budget does not. A pull request that gets
new commits can be reviewed again, so a busy repository costs more. There is no spending cap by default. In
`config.toml`, under `[schedule]`, `review_budget_usd` (any number of dollars above 0) caps one review and
`max_reviews_per_day` caps the reviews in a day. `prowlet pause` stops starting reviews at any time.

**An approval is read twice.** The trace is the costliest pass, so every review reads it at `trace_effort`. A review
that would then be approved (now, or later once running checks pass) is not approved on that reading: the whole trace
runs again at `approval_trace_effort` first, on the same commit, and what it finds is checked and counted like any
other finding. So an approval takes longer and costs more than a Comment, by about one more trace and the checks of
what it finds. Both readings share the review's budget (`review_budget_usd`), and the second is given the whole of what
the first passes left; the checks of anything it finds run on what is left after it. So with a tight budget a pull
request can be reviewed and never approved. When that happens your notice and `prowlet log` name `review_budget_usd` and
what the review had left (the posted review names no setting), and `prowlet status` and `prowlet doctor` say, where a
budget is set, that an approval needs room for a second trace, with the dearest one on record when there is one. Both
readings count in the review's longest run.

When the second reading fails, runs out of time or budget, or one of the checks of what it found does not finish, there
is no approval: the review is posted as a Comment that says "Not approved: the second, deeper reading did not finish. Ask
for the review again to run it." under its title, with everything already found (where something has to be fixed first,
that is said instead; where the reading's answer could not be used, the sentence says so), and the next review does the same check. When the pull request gets a new commit first,
nothing is posted, as for any review whose commit is no longer the newest, and the new commit gets the review.
What the review answered fixed for a standing request for changes of PRowlet's own is kept, but the request is not
taken back by that review. A usage limit, a throttle or an administrator's pause met by the second reading puts the
whole review back in the queue, as when an earlier pass meets one, and nothing of it is posted; stopping PRowlet does
the same. If approval becomes possible only while a review is running (you switch approvals on, say), that review did
not run the second reading: it says so, and asking again runs it. No second trace runs where nothing could be approved
(no `approve = true`, `publish` not `"post"`, `prowlet approvals off`), or where `trace_effort` is already at or above
`approval_trace_effort`, so `trace_effort = "xhigh"` reads once, at `xhigh`, unless a finding was lost or an answer could not be used. Nor does it run where the commit can
only get a Comment whatever it finds: the safety scan matched (in this review or an earlier one of the commit), a
review of your own stands on the pull request, or the review may only comment because you were taken off. An approval always rests on a trace that
finished, and never on an answer that lost a finding. Where the trace, or a top-up pass, gave a finding that could not be
read, the others are kept, the review says how many were lost, and the whole change is traced again before any approval,
also when `trace_effort` is already at or above `approval_trace_effort`. A second reading that loses one approves nothing,
and the review says so. In a [big pull request](#big-pull-requests) the second reading goes part by part, on what is left of
`big_review_budget_usd`, a part whose trace was taken from a review of an earlier commit included, and a part whose
first trace did not finish, or that lost a finding of a trace or a top-up pass, keeps it from being approved. With no first one (`trace = false`), or one that did not finish, a trace at `approval_trace_effort` runs before
it, and `trace_effort` does not matter then.

Before the second reading PRowlet looks whether an approval is possible at all. That costs a repository that approves and
posts a few more GitHub reads for each review: the pull request, its commit messages and its state, once more (twice
while PRowlet's own request stands), on top of the reads that publishing makes. When one of them fails, the second
reading runs rather than being skipped.
`prowlet usage` and the pull request's page list it as "deep-trace" and "Deep trace", with its cost.

Most of a review's cost is putting its prompts in Claude's cache. PRowlet asks for the 5-minute cache, the cheaper of the
two, because a pass reads its prompt again within seconds; on a subscription Claude Code would otherwise use the 1-hour
one. The dollars `prowlet usage` shows are API prices, so they fall with this; your plan may count cached tokens against
its limits in its own way.

How hard Claude works on a pass (its effort) is also part of the cost, and it is PRowlet's setting, not the one you use
in your own sessions: PRowlet tells Claude Code the level as it starts each pass. Under `[review]`, `effort` (`"medium"`) covers the lenses,
the other short passes, chat answers and the usage-limit check, `trace_effort` (`"medium"`) the trace,
`approval_trace_effort` (`"xhigh"`) the second trace before an approval and `tiebreak_effort` (`"xhigh"`) the
tie-break; each takes `"low"`, `"medium"`, `"high"`, `"xhigh"` or `"max"`. A higher
level thinks longer and costs more. Claude Code ignores a level the model does not support. Two things in
your Claude settings still win: `CLAUDE_CODE_EFFORT_LEVEL` in the `env` block replaces these levels, and `maxEffortLevel`
(yours or your organisation's) caps them.

A pass also does not read your `CLAUDE.md` files, one your organisation manages, or Claude Code's auto memory, so you do
not pay for them in every prompt and they do not steer a review. The rest of your Claude settings file still applies. To tell reviews something about a repository, put it
in the repository's instruction files or `REVIEW.md`, or keep a [note](#notes-about-a-repository).

## Limits, timeouts and tries

PRowlet adds no limit of its own to what a review does or how it paces its background work: every one below is off
until you set it in `config.toml`, except the size of the repository's instruction files in a prompt
(`prompt_repo_memory_chars`, 24,000 until set), chat questions a day (`asks_per_day`, 50) and the rows PRowlet keeps in its
own database (`history_rows_kept`, 20,000, and `notifications_kept`, 5,000). A limit is a whole number, and `0` is no limit;
`ask_scope` takes a word and means `"changed_files"` until set. `prowlet status` and
`prowlet doctor` list the ones that differ from these defaults. Limits GitHub forces stay (a review body of at most 65,536 characters, 100
items to a page, and the 250 commits GitHub lists for a pull request, whose messages PRowlet reads with `git log` when
there are more), and so does the injection scan's protection, described under "What stays fixed" below. The give-up
timeouts have an upper end too: a timer cannot wait longer than 35,791 minutes (Node's limit), so a larger value is
refused.

| Table | Key | What it does |
| --- | --- | --- |
| `[limits]` | `max_diff_chars` | a longer diff is not reviewed; it ends as too big and asks you, a big pull request included |
| | `max_verified_findings` | the verifier checks at most this many findings above a nit, the most severe first; the rest stay blocking, unverified |
| | `max_commits` | a pull request with more commits is not reviewed |
| | `prompt_repo_memory_chars` | the repository's own instruction files (`AGENTS.md`, `CLAUDE.md`, `CONTRIBUTING`, `.github/CONTRIBUTING.md`, `README`) are cut to this many characters in all in the finders' prompts; 24,000 until you set it, 0 for no limit |
| | `prompt_body_chars`, `prompt_commit_chars`, `prompt_commits_total_chars`, `prompt_review_md_chars` | cut the description, each commit message, all of them, and the repository's `REVIEW.md` in the prompt (the pre-trust scan still reads them whole) |
| | `footer_files` | files named in a review's folded part, among those read only in the diff or with nothing to open (at most ten of these), before "and N more files". A folder of more than three is counted there, not named, and at most twelve folders are listed |
| | `pulls_per_pass`, `reserved_non_approval_pulls`, `holds_per_pass` | how many pull requests and held approvals the head-move pass looks at each time; the reserve is places kept for pull requests with no unsettled approval and needs `pulls_per_pass` |
| | `confirmations_per_pass`, `claim_sweep_jobs` | pending pull requests confirmed per watch pass; stale jobs retired per claim |
| | `history_rows_kept` (20,000), `notifications_kept` (5,000) | rows of `prowlet log` and handled notifications kept; `0` keeps them all. A closed pull request's history rows also go 30 days after it closes |
| | `reserve_requests` | GitHub requests to leave for your other tools: when a response shows fewer left in the hour, the background checks stop and wait for the reset |
| | `asks_per_day`, `ask_diff_chars`, `ask_conversation_entries`, `ask_comment_chars` | bounds for chat questions about a pull request: questions a day, diff characters in the prompt, conversation entries read, characters of one comment. `asks_per_day` counts every question asked in a local day, from `prowlet ask` and the window alike, cancelled and failed ones too; past it a question is refused until the next day starts. It is 50 until you set it; `asks_per_day = 0` is no limit |
| | `ask_scope` (`"changed_files"`) | the files a chat answer may read: `"changed_files"` or `"whole_tree"`. Nothing reads `"whole_tree"` yet |
| `[schedule]` | `reviews_at_once` (1) | how many pull requests may be read side by side, 1 to 4; see [Several reviews at once](#several-reviews-at-once) |
| `[schedule]` | `ask_stream` (true), `ask_model`, `ask_budget_usd` | for chat questions: whether an answer is written as it arrives, the model it runs on (the review model when unset), and what one answer may spend. `prowlet ask` uses `ask_model` and `ask_budget_usd` (no budget unless set); `ask_stream` changes nothing yet |
| `[repos."owner/name"]` | `approve_requires_full_read` (`true`), `lowered_holds_approval` (`false`), `note_aside_holds_approval` (`true`), `refuted_holds_approval` (`"lens"`), `approval_mode` (`"balanced"`), `sensitive_files` (`"post"`), `unusual_files` (`"post"`), `topup` (`"for_approval"`), `read_docs_and_tests` (`true`) | the guard that an approval needs every required changed file read in full (`false` approves whatever was opened, including a changed link, submodule or binary no Read could open: those are posted now (the old hand-over backstop is gone under the default `unusual_files = "post"`; `unusual_files = "hold"` restores it); refused on `owner/*`), whether a finding that the verifier or the tie-break lowered to a nit holds an approval back (`false`, the default: it is listed as a nit and the review can approve; `true`: it keeps the approval from being given and the review posts a Comment; set it in the entry that says `approve = true`, since an exact entry does not take it from `owner/*`), whether a review in which one of your notes set a finding aside may approve (`true`: it never approves, and says so in a Comment or a notice; `false`: it may approve when every other gate passes, and the approval says a finding was set aside by your note; refused on `owner/*`, since `true` is the stricter value), which refuted findings hold an approval back (`"lens"`: only those a lens reported, so a trace candidate the verifier refuted is still listed as refuted in a draft but does not stop an approval; `"all"`: every refuted finding holds, the old rule; a finding the verifier was unsure of always holds; allowed on `owner/*`, since `"all"` is the stricter value), how much an approval may carry (`"strict"`: nothing above a nit; `"balanced"`: it also approves with comments when the only findings above a nit are minors that each were answered "this can follow the merge", with no major, no blocker, no finding from the security lens (a minor about security from another pass counts as one minor), no major or blocker that the pull request does not do what it says (a minor of that kind counts as one minor), no open question and no dropped finding that holds; `"lenient"`: the same with any number of minors; every mode still needs every other gate; a value PRowlet does not know acts as `"strict"`; on an `owner/*` entry only `"strict"` is allowed, since a looser mode is a choice for one named repository, and an exact repository entry decides the mode for that repository: it does not inherit one from an `owner/*` entry; the approval lists the minors, see [What an approval needs](#what-an-approval-needs)), whether a pull request that changes sensitive files, or a file that is neither source nor docs, is posted (`"post"`; a sensitive one is never approved) or handed to you (`"hold"`; allowed on `owner/*`, since it is the stricter value), when the top-up pass runs (`"for_approval"`, `"always"`, `"never"`), and whether one small pass may open the documentation and test files that are the only thing keeping the full-read guard from letting an approval through (`true`; `false` turns it off; allowed on `owner/*` in both values) |
| `[clones]` | `max_gib` | a new clone is refused once the clone store is this big |
| (top level) | `open_links_with` (`"default"`) | where PRowlet opens a pull request's link: `"default"` (your default browser), `"chrome-incognito"`, `"chrome-profile:<profile folder name>"` (for example `"chrome-profile:Profile 2"`) or `"command:<program> <arguments, one with {url}>"` (for example `"command:open -a Firefox {url}"`; started directly, never through a shell). A top-level key: write it above the first `[table]`. A setting only: `prowlet init` does not ask. See [How links open](#how-links-open) |
| `[window]` | `enabled` (true), `port` (47615) | `enabled = false` switches the window off: `prowlet start` starts no local API and opens no port. `port` is the port of the local API on 127.0.0.1, from 1024 to 65535. Both are settings, not limits, and take effect at the next start (`prowlet service install` restarts the service) |
| `[review]` | `big_min_lines` (3000), `big_min_files` (100) | from this many changed lines or files a pull request is reviewed in parts (see [Big pull requests](#big-pull-requests)); 0 turns that size off |
| | `big_review_budget_usd` (30) | what one big pull request may spend in all; 0 for no limit. 30 buys about three parts of code of up to 60 files each: a part gets at least $6, and at most `[schedule] review_budget_usd` |
| `[review]` | `lookups` (`false`) | the passes that look for problems may look up a file's history, the checks and the comments (see [The passes](#the-passes)) |
| `[review]` | `trace` (`true`), `trace_model` (`"opus"`), `tiebreak_model` (`"opus"`) | run the trace pass first on every review, the model it runs on, and the model the tie-break pass runs on (`"review_model"` runs either on the same model as the lenses: `[schedule] review_model`, or your default Claude model) |
| | `effort` (`"medium"`), `trace_effort` (`"medium"`), `approval_trace_effort` (`"xhigh"`), `tiebreak_effort` (`"xhigh"`) | how hard Claude works: `"low"`, `"medium"`, `"high"`, `"xhigh"` or `"max"`. `effort` is for every pass but the traces and the tie-break, chat answers and the usage-limit check. `approval_trace_effort` is the second trace a review that would be approved gets first. In a [big pull request](#big-pull-requests) that second trace goes part by part. See [What it costs](#what-it-costs) |
| `[needs_you]` | `lenses_disagree` (`"tiebreak"`) | what happens to a finding the lenses rated on both sides of the nit line: `"tiebreak"` has a judge pass settle it, `"hold"` skips the judge pass; either way a finding still split counts at the higher severity it was given (a nit against a minor is a minor, a nit against a major a major) and never stops the review or goes to you |
| `[timeouts]` | `trace_minutes` (20), `lens_minutes` (15), `topup_minutes` (5), `cross_minutes` (10), `verify_minutes` (10), `tiebreak_minutes` (10), `ask_minutes` (10), `git_network_minutes` (10), `clone_minutes` (30) | how long a step may take before it is ended; the built-in value is in brackets |
| `[retries]` | `claim_attempts` (3), `read_attempts` (3), `usage_limit_repeats` (5) | tries before a job is failed, a pull request is settled as unreadable, or PRowlet pauses itself after the usage limit keeps coming back |
| `[publishing]` | `fold_duplicates` (`true`) | post findings the cross-examiner linked as one root cause (in one file or several) as one entry; `false` posts every finding separately. It changes what the review lists; every other part of the decision is worked out from every finding |
| `[publishing]` | `fix_first` (`true`) | a review lists what has to be fixed before merging first, and each comment on a line says whether it has to; `false` leaves the ranking out. No verdict changes either way |
| `[publishing]` | `fold_nits` (`true`) | every nit of a posted Comment or approval goes in one closed `<details>` section at the end of the body, one line each, and none is an inline comment; `false` posts them inline where they anchor, and the section lists only those without a comment. A private draft always shows its nits inline and in full, and so does a draft you post from the window (it is posted as it was written, not rebuilt) |
| `[publishing]` | `nit_detail` (`"title"`) | what a posted nit shows after its place and title: nothing (`"title"`, the default since this release; it used to be `"short"`), its first sentence (`"short"`), or its whole body (`"full"`); a folded nit also names where it shows. A private draft and the kept record always have the body |
| `[publishing]` | `diagrams` (`true`) | a posted finding carries its small plain-text diagram, when it has one (a flow, an ordering, a race); `false` leaves it out of the posted Comment. A draft and the record keep it |
| `[publishing]` | `footer_style` (`"full"`) | what a review and a private draft carry under their findings: `"full"` the "About this review" part and the footer, `"names"` the footer alone, `"one_line"` the footer's first line alone (who it was for and the commit) |
| `[notify]` | `macos` (`false` until `init` sets it), `webhook` (`""`) | desktop notifications on this Mac, and the address a webhook is posted to |
| `[notify]` | `headline` (`"reason_first"`) | what a pull request left for you to review says first; see [What a notification says](#what-a-notification-says) |
| `[rereview]` | `keep_review_days` (7) | days PRowlet is to keep the record of a finished review after its pull request closes, the base for asking about a review; a whole number of days, `0` for ever. PRowlet stores only text it has cleaned (hidden characters, secrets and home-folder paths removed). A sweep, once at start and then at most once an hour, removes the record and the questions of a pull request that closed this many days ago, and a month after the close (or this many days, when longer) every other row about it; a pull request with a job waiting or running, an approval held, a request for changes standing, a question waiting, or one the first start listed as already there, is never touched until it closes, one on which you dismissed a finding is kept until it closes too, and the dismissals you made and the requests for changes you dismissed are never removed. The windows count from the sweep that first sees a close, so a database upgraded to this version counts them from its first sweep; that sweep, at the first start, removes what is past them and says so in one line |
| `[rereview]` | `on_new_commits` (true) | whether a push to a pull request PRowlet has reviewed brings it back for a follow-up review, whatever the earlier outcome was (a Comment, a private draft, a needs-you item or an approval); `false` keeps the earlier behaviour (a Comment or a draft waits for a re-request). Global only, like `keep_review_days` |
| `[watch]`, `[repos."owner/name"]` | `own_pull_requests` (`"off"`) | whether PRowlet reads your own pull requests: `"off"`, `"private"` (only you see it) or `"post"` (one Comment review); a repository's own entry wins; see [Your own pull requests](#your-own-pull-requests) |
| `[repos."owner/name"]` | `first_review_wait_minutes` (`5`) | whole minutes, 0 to 30, a first review waits until the pull request's head has stood still this long, counted from when PRowlet first recorded that head (a newer head restarts it), and never past 30 minutes from when it first saw the pull request; `0` starts at once. A review you ask for and a follow-up never use it (follow-ups use `[rereview] quiet_minutes`). Allowed on `owner/*`, since waiting widens nothing. See [Before a first review](#before-a-first-review-the-head-stands-still) |
| `[rereview]` | `quiet_minutes` (5) | whole minutes, 0 to 1440, the new head must have been the pull request's head, measured from when PRowlet first saw it (never the commit's date), before the follow-up is queued; a newer head restarts the wait, so a burst of pushes gives one review, of the last head; 0 queues at the first pass that sees it. Only used with `on_new_commits` |

### What stays fixed

A pull request is written by someone else and can be made as large as its author likes, so the pre-trust scan (the
check for hidden text and for phrases aimed at an AI reviewer) keeps fixed sizes that no setting raises. It reads the
diff up to 4,000,000 characters, all the commit messages together up to 500,000 (one may be as long as that), the
description up to 200,000, the title up to 2,000 and the repository's `REVIEW.md` up to 1 MiB. A scan that has to cut any
text goes to you, and that review is never posted. A [big pull request](#big-pull-requests) has no diff size: the scan
reads it in slices of that size, and nothing is cut (at most 256 MiB of diff is read, a bound on memory, and 64 MiB of
file names). Otherwise a pull request past the diff or commit sizes goes to you as
needs-you ("too big for one review"; a private notice and no draft) **before any paid pass**, instead of spending your
seat on a review that could never be posted. The output of every program PRowlet starts other than git's diff is cut at
1 MiB, except the review passes' own output (32 MiB) and `git log`, which is allowed 4 bytes for each character of the scan's commit size plus 2 for each commit. The local `git diff` and `git log` keep a fixed 2-minute timeout that is not in `[timeouts]`. `config.toml` may be at most 256 KiB.

A diff that fits the scan can still be too large for the model's context. PRowlet does not know where that line is
(Claude Code 2.1.331 was measured taking a 4 MB prompt without failing). When `claude` cannot send a prompt whole it
saves it to a file and the model reads parts of it, which would give a review that looks complete and is not. `claude`
says so with an event tagged `prompt_as_file`; PRowlet fails closed on that tag alone: the review ends as needs-you
("too large to send to the model in full"), is not retried (the result would be the same, and a retry spends your seat
again) and never posts or approves. The one exception is a stream that also holds a forbidden tool call the sandbox did
not refuse: that ends as a forbidden tool and is retried through the circuit breaker. Any other failure of the engine is an ordinary failure: retried up to
`claim_attempts` times, and three in a row from at least two pull requests pause reviews for 15 minutes, then 30, then
60 (the circuit breaker). With several reviews at once, failures of reviews that ran together count once, and reviews
still pause after no more failed reviews than three plus `reviews_at_once`; after such a pause they start one at a time
until one works.

Each clone is a full bare clone of the repository, and a review adds nothing lasting to it: the copies of a pull request
a review fetched are dropped when the review ends, and git tidies the clone (never while a review is reading it).
So a clone stays about the size of its repository plus the last day's reviews, and with `[clones] max_gib` unset there
is no limit on the store, which holds one clone per repository PRowlet reviews. Set `max_gib` to have a new clone or
fetch refused once the store is that big, and remove clones you no longer need yourself.

With `pulls_per_pass` unset, the head-move pass re-reads every open pull request that has a recorded outcome: about 2
GitHub requests for each, on every pass, every 5 minutes, so roughly 24 requests an hour for each such pull request
(24N for N of them) against the 5,000 an hour GitHub gives a token. PRowlet adds no limit of its own; set
`pulls_per_pass` if N gets large. Likewise, with `confirmations_per_pass` unset, a first start with a long backlog can spend the
hourly GitHub budget in one pass.

To keep part of that hour for your other tools (`gh`, your editor), set `reserve_requests`, for example
`reserve_requests = 500`. When a response from GitHub shows fewer than that many requests left, the pass in progress
stops (what is left waits for the next pass, nothing is lost), and until GitHub's hourly reset the background checks do
not run: the watch pass (the notifications poll included), held approvals, the notification sender's reminder and
"was it handled" reads, and the start of a new review. `prowlet
status` and `prowlet log` say so. Two things never wait: a review already paid for is still posted, and an approval of
PRowlet's is still taken back when its pull request moves, because that is a safety action: during the wait the
head-move pass still runs about every 5 minutes, but only for the pull requests whose approval still stands (or may
stand, when a write was not confirmed); the others are left unread until the reset. Unset, or `0`, means no reserve.
A reserve at or above the budget GitHub gives your token (5,000 an hour for a personal token) holds the background
checks for the whole hour; PRowlet does not refuse that setting, and `prowlet status` warns when it sees it happen
(`doctor` cannot know your budget, because it reads no live GitHub headers). The reserve applies to `prowlet start` and
the service; a `prowlet run --once` you type is not held.

Reviews run on your default Claude model, which can be an expensive one. To choose another, set `review_model` under
`[schedule]` in `config.toml`, to an alias such as `sonnet` or `opus[1m]`, or a full model name (up to 100 letters,
digits and `. _ : - [ ]`, not starting with `-`); PRowlet runs every pass on it except the trace and the tie-break, which run on
`trace_model` and `tiebreak_model` under `[review]` (`opus` by default; `"review_model"` makes either follow `review_model` too), and
`prowlet doctor` shows the models in use. It sits beside `review_budget_usd` because both are limits on what one review may spend.

PRowlet records what every review used, including attempts that failed (they still spend your Claude) and every pass
that ran: a pass cut off before `claude` reported has no figures, shown as `-`. `prowlet usage` lists each attempt with
its tokens and its API-equivalent dollars, which is what `claude` reports for the same usage at API prices: on a
subscription it is a measure of usage, not a bill. How much of your plan is left is not available to PRowlet. Today is
the calendar day in your time zone; the last 7 days and `--days N` are rolling windows counted back from now.
`prowlet status` shows today's total, and `prowlet log` has one line per try (`used Claude: $2.97 at API prices; 3 readings; 34,821 output tokens`). The records are kept and never pruned
(one small row for each kind of pass in an attempt).

## Day to day

| Command | What it does |
| --- | --- |
| `prowlet status` | running? last check, queue, reviews today, questions asked today, what is next (a first review still waiting for its head to stand still has its own `waiting` row, with the minutes left) |
| `prowlet inbox` | what needs you, what finished lately, and whether PRowlet is healthy (`--json` for programs) |
| `prowlet queue` | the pull requests by state: reviewing, queued, backlog, failed |
| `prowlet tui` | the whole of PRowlet in a full-screen terminal: inbox, one pull request, activity, and the actions below (`--plain` for no colour) |
| `prowlet window sign-out` | signs every open PRowlet window out at once (see [The window](#the-window)) |
| `prowlet open` | opens the PRowlet window (see [The window](#the-window)); `--print` prints its one-use address instead. `prowlet ui` is another name for it |
| `prowlet menubar install\|remove\|status` | the owl in the macOS menu bar (see [The menu bar](#the-menu-bar)); `init` offers it |
| `prowlet restart` | restarts the background service, whatever version it is (after an update, or a change to `config.toml`); it says so when no service is installed |
| `prowlet reset` | starts fresh: moves the history (reviews, findings, dismissals, inbox, activity, usage) aside and keeps the settings, the GitHub sign-in, the clones, the pause and approvals switches and the approvals still standing; asks first at a terminal (`--yes` asks nothing). See [Start fresh](#start-fresh) |
| `prowlet dismiss <owner/repo#N \| link \| id>` | take an item off "needs you" on this Mac only; nothing changes on GitHub |
| `prowlet ask <owner/repo#N \| link> "<question>"` | asks the background service a question about a pull request PRowlet has reviewed, and waits for the answer (`--history` lists the questions asked, `--json` prints the record; see [Ask about a pull request](#ask-about-a-pull-request)) |
| `prowlet usage` | what each review used of your Claude: tokens and API-equivalent dollars (`--today`, `--days N`, `--all`, `--json`); your own pull requests are marked `(your own)` |
| `prowlet log` | what it did, in order, with your own pull requests marked the same way; each line says first what happened and what became of it |
| `prowlet pause` | stop starting reviews (requests are still found and queued) |
| `prowlet resume` | start reviewing again; while PRowlet waits for the Claude usage limit, ask Claude now (see [When the Claude usage limit is reached](#when-the-claude-usage-limit-is-reached)) |
| `prowlet approvals off\|on\|status` | turn approving off or on at any time, or show where it stands (a repository approves only with `approve = true` and `publish = "post"`) |
| `prowlet request-changes off\|on\|status` | turn new requests for changes off or on at any time, or show where it stands and which requests stand (a repository requests only with `request_changes = true` and `publish = "post"`); a request that already stands is not taken back by the switch |
| `prowlet start --dry` | in a terminal: review and record, post nothing |

`prowlet --help` lists every command.

Wherever a command takes a pull request (`review`, `dismiss`, `findings`, `dismiss-finding`, `undismiss-finding`), write
it as `owner/repo#N` or paste its link: `https://github.com/acme/api/pull/7`, with or without the scheme, with a tab
(`/files`, `/commits`) or a fragment (`#discussion_r1`), inside `<...>` or quotes. A link to an issue gets `that is a
link to an issue, not a pull request`, and an address on another host gets `PRowlet reviews pull requests on github.com
only`; a bare number never names a pull request, because PRowlet works independently of any checkout (for `dismiss`, a bare number is the item id that `prowlet inbox` prints). `prowlet init --repos` takes
repositories as `owner/repo`, `https://github.com/owner/repo`, `git@github.com:owner/repo.git` or `owner/*`.

### When the Claude usage limit is reached

A review that meets your Claude usage limit goes back in the queue, with no attempt counted, and PRowlet waits for the
reset that Claude stated, or for a growing time when it stated none. The limit can end sooner: you switch to another
Claude account, or your limit changes. So while it waits, PRowlet asks Claude for one word 15 minutes after the limit
was seen, and every 15 minutes after that, whether or not a review is queued:

- Claude answers: the wait is over, and reviews start by your usual rules. The history says so. If the next review is
  refused anyway, PRowlet goes back to waiting for the stated reset and checks less often: the gap doubles each time
  (30 minutes, 1 hour, 2, then every 4 hours) until a review works or the reset passes. That does not count towards
  PRowlet pausing itself.
- Still limited: PRowlet goes on waiting. When the message states another reset (another account has its own), the wait
  takes that one. These checks never count towards PRowlet pausing itself.
- Anything else (no network, for one): nothing changes, and it asks again 15 minutes later.

**You switch accounts.** While it waits, PRowlet also looks about once a minute at which Claude account is signed in
(`claude auth status`, which asks no model). When it is another one, PRowlet asks that account at once, a minute after
the last check at the soonest, and the 15 minutes start again from there. It never switches accounts itself. To tell
two accounts apart it keeps a one-way fingerprint of the address and organisation, only beside the wait: neither is
logged, shown or sent. It does not look while you have paused it, in quiet hours or in a dry run, and it cannot tell
with an API key or when `claude` says neither address nor organisation: the 15 minutes still apply.

**When it next asks** is shown wherever the wait is: `Waiting for Claude until 12:52 · next check 10:37` in the owl's
menu, and the same words in `prowlet status`, `prowlet inbox` and the terminal UI. The window says it with the full date
and time: `until Dec 7, 12:52 PM PST · next check 10:37 AM PST`. It is `checking now` while a check runs or is due. The times are in your zone, with the date when it is another day. No next check is shown when none
comes before the wait ends, or while you have paused PRowlet.

A limit can cover one model only, so PRowlet asks each model your reviews use (the trace's, the tie-break's and the
review model), one after another, and goes on waiting if any of them is limited. One check is at most three tiny calls,
two with the default settings.

`prowlet resume` asks at once (at most once a minute), and ends your pause too if you made one. If Claude is still
limited, `prowlet log` says so. In the menu bar it is
**Check now**. No check runs while reviews are paused, in quiet hours or while a review runs. A check does run while a Claude Code session of yours is
open, even with `wait_for_interactive` on.

## The inbox and its JSON

`prowlet inbox` is the short answer to "does anything need me?". It reads PRowlet's own records only and never asks
GitHub, so it is quick and works offline.

```text
prowlet inbox   2 need you

  needs you
    acme/api#412  needs you  2 h ago  “Add retry to the uploader”
      The pull request comes from a fork, so it needs your own review.
      https://github.com/acme/api/pull/412
    acme/web#58  draft ready  35 min ago  “Rename the settings page”
      1 major, 2 nits
      https://github.com/acme/web/pull/58

  recent (last 24 h)
    acme/auth#31  approved  12 min ago  “Bump the session library”

  running · last check 40 s ago · 1 reviewing · 2 queued · 0 backlog · 1 failed in the last 24 h
```

- **Needs you** is every notification of the kind "draft ready" or "needs you" that is untouched as far as PRowlet has
  checked. While the service runs, it looks at GitHub about every hour for a day after the notification was sent, then
  every 6 hours, for as long as the item stays untouched (an item with nobody to send to, or one whose send was given
  up, is looked at too, first an hour after it was recorded; an answer it cannot read is tried again after 30 minutes
  in the first day, then every 6 hours). The item is marked touched and leaves the list when its pull request closes or
  merges or gets a new head, or its pending review is sent or deleted. A needs-you item you answered with a review of
  your own stays listed until one of those happens, because PRowlet judges it by the pull request alone. If you switch
  `gh` to another account, GitHub hides a pending review that account did not write, so a look in that window can mark a
  draft handled while it is still pending: switch back soon, or check your drafts on GitHub. The inbox itself never asks GitHub, so an item you handled stays
  listed until the next look (an hour, or 6 hours after the first day), and while the service is not running the list
  does not change. The service reads at most 5 pull requests per pass (each read is up to 2 GitHub requests), a
  pull request at most twice an hour in its first day (once while it reads fine) and once every 6 hours after, so the
  reads per hour never exceed twice the number of untouched items under a day old plus a sixth of the older ones (and 5
  per pass); an item whose answer cannot be read, at its reminder or later, is tried again after 30 minutes in its
  first day and every 6 hours after. These reads, and the reminder's, count toward `reserve_requests`; while it holds
  they are refused and looked at again 30 minutes later (6 hours for an item over a day old), so a reminder can
  wait for the hold plus up to 30 minutes, and longer while a review is running (the sender starts between reviews). Newest first. A notice about PRowlet itself (reviews
  failing in a row, the Claude usage limit, an administrator's switch-off, GitHub answering as another account than the
  one PRowlet acts as, or no token for that account) is listed too, with no pull request and no
  link, for as long as that condition lasts. The same condition raised twice shows one notice, the newest. The inbox
  looks at the newest 1000 untouched draft-ready and needs-you rows; older ones are not shown, and `truncated` (and a
  line on the screen) says so. Rows that no longer wait on you still take a place: a superseded one, and a notice about
  a condition that no longer stands but was reminded or had nobody to send to.
- **Hidden as superseded:** an item is not listed when the store already shows its pull request moved on: a later
  notice about another head, a later item for the same pull request, or a review queued later for another head; an
  older notice for a condition that a newer notice stands for is hidden the same way. The count of hidden items is
  `counts.superseded`: items whose pull request moved on, or for which a newer notice for the same condition stands.
  `counts.replaced` is the part of it that a newer commit or a newer review replaced (a condition raised twice is not
  counted there), and Home shows one quiet line with it. Those lookups read the store by pull request, so a superseded item does not come back however many newer rows exist.
- **Recent** is the approved, "no findings", posted (a Comment review PRowlet posted) and failed outcomes of the last 24
  hours, newest first, at most 10; `recentTruncated` says more fell in that day. Dry runs are never listed.
- A pull request's title is written by someone else, so it is shown cleaned (one line, no invisible or control
  characters, secrets replaced with `REDACTED-...`, cut to 150 characters) and in quotation marks. The link is built from
  the stored repository and number only. Every other sentence is PRowlet's own fixed wording.

`prowlet inbox --json` prints one line of JSON, for scripts. Fields are camelCase like `prowlet usage --json`; times are
ISO 8601 text (`2026-11-25T21:00:00.000Z`, as in `prowlet usage --json`) for every absolute time (`generatedAt`, `at`,
`lastCheckAt`, `until`, `since`), and durations are whole milliseconds (`ageMs`).

- `"version": 2` changes only when a field is removed or its meaning changes. It was 1 while `home.kpis.wait` ran to the
  end of a review and `home.chart` had seven hours.
- Consumers must ignore fields and `kind` values they do not know.
- An item's `counts` lists only the severities found (a missing key means none) and is null when it has none; the
  top-level `counts` always has `needsYou`, `superseded` and `replaced`.

| Field | Type | Meaning |
| --- | --- | --- |
| `version` | number | `1`: the shape of this document |
| `generatedAt` | text | when it was made, ISO 8601 |
| `counts.needsYou` | number | the length of `needsYou` |
| `counts.superseded` | number | waiting items hidden because their pull request moved on or a newer notice for the same condition stands |
| `counts.replaced` | number | the part of `counts.superseded` that a newer commit or a newer review replaced; a condition raised twice is not counted |
| `truncated` | boolean | true when the list was cut at the newest 1000 untouched draft-ready and needs-you rows; older ones are not shown |
| `recentTruncated` | boolean | true when more than 10 outcomes fell in the last day, so the older ones are not in `recent` |
| `needsYou` | list | what waits on you, newest first (items below) |
| `recent` | list | the last day's outcomes, newest first, at most 10 (items below) |
| `health` | object | PRowlet's own state (below) |
| `home` | object | what the window's Home shows beyond the lists (below); added without a version change |

An item of `needsYou` or `recent`:

| Field | Type | Meaning |
| --- | --- | --- |
| `id` | number | the notification's row id |
| `kind` | text | `draft_ready` or `needs_you` under `needsYou`; `approved`, `no_findings`, `posted` or `failed` under `recent` |
| `repo` | text or null | `owner/name` as stored (cleaned when it is not a plain `owner/name`); null for a notice about PRowlet itself |
| `number` | number or null | the pull request number; null with `repo` |
| `title` | text | the pull request's title, **cleaned outside text**; for a notice about PRowlet, its fixed title |
| `why` | text or null | PRowlet's own sentence: why it needs you, or why it failed; null when it has none |
| `counts` | object or null | findings by severity (`blocker`, `major`, `minor`, `nit`, `question`; absent means none) |
| `at` | text | when it began waiting (`needsYou`) or ended (`recent`), ISO 8601 |
| `ageMs` | number | milliseconds from `at` to `generatedAt`, never negative |
| `url` | text or null | `https://github.com/<owner>/<repo>/pull/<number>`; null when there is no pull request |
| `approvedAt` | text, only on some | on an `approved` row under `recent` whose approval still stands: when it was given, which can be earlier than `at` when the notice went out late |

`health`:

| Field | Type | Meaning |
| --- | --- | --- |
| `service` | `{ running, pid }` | whether a service holds the lock; `pid` is null when none. The window is served by the process that holds the lock, which counts itself as running, so a reply from the window says `running: true` unless the lock file was removed under it |
| `lastCheckAt` | text or null | the last watch pass, ISO 8601 |
| `paused` | `{ by, since }` or null | `by` is `you`, or `prowlet` when the usage limit kept coming back; `since` is ISO 8601 text and can be null |
| `adminSwitchedOff` | boolean | an administrator switched Claude off for the account |
| `breaker` | `{ until }` or null | reviews failed in a row; `until` is ISO 8601 text, or null while the next review is the test |
| `usageLimit` | `{ until, nextCheckAt?, checking? }` or null | reviews wait for the Claude usage limit to end; `until` is ISO 8601 text. The wait ends sooner if Claude answers one of the checks PRowlet keeps making: `nextCheckAt` (ISO 8601 text) is the next, `checking` is true while one runs or is due; neither is there when no check is coming |
| `throttle` | `{ until }` or null | reviews wait out a rate limit; `until` is ISO 8601 text |
| `reserve` | object or null | background checks wait for GitHub requests (`until` as ISO 8601 text, `remaining`, `limit`, `budget`, `dry`); only while a service runs |
| `quietHours` | object or null | the quiet hours hold reviews until `until` (ISO 8601 text) |
| `dailyCap` | object or null | today's reviews reached `max_reviews_per_day` (`cap`) |
| `interrupted` | boolean | a review was cut off and no service is running |
| `lastFailure` | object or null | `sentence` and `at` of what went wrong in the last GitHub check (a rate limit, a refused sign-in, no network); null when it worked |
| `reviewingSince` | string or null | when the oldest review now running was claimed; null when none runs |
| `queue` | object | `reviewing`, `queued`, `backlog`, `failed`: how many jobs |
| `today` | object | `reviews` started today (a review counts when it is claimed, so one in progress is already in it), `attempts` (passes written when a pass ends), `outputTokens` and `costUsd` (null when nobody reported them), `partial` (a figure was not reported or is partial) |

`home` (every time is ISO 8601 text; every figure is made from PRowlet's own records, and one that cannot be made is null):

| Field | Type | Meaning |
| --- | --- | --- |
| `kpis.needsYou` | object | `total` waiting, `drafts` and `yourCall` among them, and `newLastHour` (waiting items whose notice was written in the last hour; items already resolved are not subtracted) |
| `kpis.queue` | object | `queued` jobs, `backlog` jobs (found at the first start or held back, never reviewed on their own), and `oldestQueuedAt` (null when none is queued) |
| `kpis.reviewed` | object | `lastHour`: jobs finished `done` in the last 60 minutes (dry runs left out); `arrivedLastHour`: jobs found in that time (the pull requests the first start listed as backlog are never counted) |
| `kpis.wait` | object | `medianMs` from a request being found to its review starting, over the reviews finished in the last 24 hours (null when none counts; a review you asked for again, or promoted from the backlog, has no wait), and `reviews`, how many it is over |
| `kpis.today` | object | `reviews` started today and `costUsd` as in `health.today` (null when no pass reported one), `partial`, and `dailyCap` from your settings (null for none) |
| `growing` | object or null | `arrived`, `reviewed` and `hours` when, over the last 3 hours, at least 6 requests arrived, at least twice as many as reviews finished, and something is queued; else null |
| `outcomes24h` | object | true counts of what ended in the last 24 hours: `commented` (posted), `approved`, `noFindings`, `failed` (dry runs and notices about PRowlet itself left out; what waits on you now is `kpis.needsYou.total`) |
| `doneToday` | object | the reviews that ended each way since your calendar day began: `commented`, `approved`, `draftsLeft` (ended leaving you a private draft), `noFindings`, `yourCall` (ended leaving the call to you) and `failed`; the counts are of notices raised today (the contract of version 1) |
| `endedToday` | object | additive: the same six keys, counted per review: one for each review that ended today, by what it left. A notice raised later about a review that already ended (an approval held, a push) is not counted again. The window's "Ended today" and "Left to you" read this |
| `finished` | object | the newest ten finished reviews of each kind in the last 24 hours (`commented`, `approved`, `noFindings`, `failed`), the rows behind `outcomes24h` |
| times and cost | | every row of `groups[].rows`, `finished`, `reviewing`, `next` and the top-level `own` also has `waitedMs`, `tookMs`, `costUsd` and `costPartial`. `waitedMs` runs from when the request was found (or a dry run was queued again) to when the review started, and for one in line until the reply was made; `tookMs` from that start to the review's last recorded pass, and for one being reviewed so far; `costUsd` is every pass of the job, every attempt up to the one the row is about, with `costPartial` when some of it was not reported. Each is null when PRowlet does not know it, never 0 instead: a review you asked for again or promoted from the backlog has no wait once it starts, and a review whose start has left the history, or that recorded no pass, has no length |
| `repos`, `reposMore` | array, number | per repository: `waiting` now and `finished` in the last 24 hours, for every repository named in the settings and every one with either; at most 50, the rest counted in `reposMore` |
| `groups` | list | Needs you grouped: `key` (`blockers`, `majors`, `minors`, `unrated` (a draft with no recorded severity), `sensitive`, `too_big`, `disagreed`, `forks`, `other`), `part` (`draft` or `call`), `count`, `repos` (the three with most items), `oldestAt`, `rows` (the oldest four, or all of them while at most ten items wait in all: `id`, `repo`, `number`, `title`, `author` from the pull request's newest job or null, `at`, `url`) and `more` |
| `reviewing` | list | the jobs being reviewed: `repo`, `number`, `title`, `at` (when claimed), `url` |
| `next` | list | the next queued jobs in claim order (at most 3, with `at` the time found), and `nextMore`, how many more are queued |
| `chart` | list | eleven hourly buckets on your clock, the last one the hour in progress: `start`, `label` (`HH:MM`), `arrived` and `reviewed` |

An example, with invented repositories (`home` left out for length):

```json
{"version":2,"generatedAt":"2026-11-25T21:00:00.000Z","counts":{"needsYou":1,"superseded":0,"replaced":0},"truncated":false,"recentTruncated":false,"needsYou":[{"id":42,"kind":"needs_you","repo":"acme/api","number":412,"title":"Add retry to the uploader","why":"The pull request comes from a fork, so it needs your own review.","counts":null,"at":"2026-11-25T19:00:00.000Z","ageMs":7200000,"url":"https://github.com/acme/api/pull/412"}],"recent":[{"id":40,"kind":"approved","repo":"acme/auth","number":31,"title":"Bump the session library","why":null,"counts":null,"at":"2026-11-25T20:48:00.000Z","ageMs":720000,"url":"https://github.com/acme/auth/pull/31"}],"health":{"service":{"running":true,"pid":4123},"lastCheckAt":"2026-11-25T20:59:20.000Z","paused":null,"adminSwitchedOff":false,"breaker":null,"usageLimit":null,"throttle":null,"reserve":null,"quietHours":null,"dailyCap":null,"interrupted":false,"queue":{"reviewing":1,"queued":2,"backlog":0,"failed":0},"today":{"reviews":7,"attempts":8,"outputTokens":95954,"costUsd":7.66,"partial":false}}}
```

## Dismissing an item

PRowlet cannot see every way you handled an item. A needs-you item with no draft, for example, is judged by the pull
request alone, so a review you wrote by hand leaves it listed until the pull request closes or gets a new head. And
sometimes you just decide not to review. `prowlet dismiss acme/api#412` takes that pull request's waiting items off
"needs you", older ones your inbox already hid included (the line says how many when there is more than one); `prowlet dismiss 12` takes the one item whose `id` `prowlet inbox --json` printed.

```text
$ prowlet dismiss acme/api#412
dismissed acme/api#412 from your inbox on this Mac only (2 waiting items, older ones included); nothing changed on GitHub
```

It works on this Mac only: it reads and writes PRowlet's own records and never calls GitHub, so a draft PRowlet left
there stays for you. A dismissed item leaves both inbox outputs, gets no reminder and is not looked at again. A later
notice about a new head of the same pull request is a new item. Each dismissal is a line in `prowlet log`. When nothing
is waiting it says `nothing to dismiss for acme/api#412: no item of it is waiting on you` and exits 0; a malformed
argument prints the usage line and exits 2. A notice about PRowlet itself (the breaker, the usage limit, GitHub
answering as another account) cannot be dismissed: it clears when the condition clears, and the command says so.

## Dismissing a finding

A finding that holds a pull request's approval can be wrong, or not worth fixing. `prowlet findings acme/api#412` lists
the ones that hold it in the newest review, each with a short id (`F1`, `F2`, ... in the order printed, most severe
first, the same for as long as that review is the newest). `prowlet dismiss-finding` marks one as not a problem by your
decision; `prowlet undismiss-finding` takes that back.

```text
$ prowlet findings acme/api#412
acme/api#412: 2 of 2 findings hold the approval in its newest review (head 3fa91c0)
  F1  major  src/upload.ts  The retry charges twice
  F2  minor  src/upload.ts  The loop skips the last row

$ prowlet dismiss-finding acme/api#412 F2 --reason "the last row is a footer by design"
dismissed F2 (The loop skips the last row) of acme/api#412 on this Mac only: the next review of it will not hold the approval on it; nothing changes on GitHub until the next review posts; asking for a review of it: queued acme/api#412 (head 3fa91c0) to be reviewed again: it is reviewed when the next review may start

$ prowlet findings acme/api#412
acme/api#412: 1 of 2 findings hold the approval in its newest review (head 3fa91c0)
  F1  major  src/upload.ts  The retry charges twice
  F2  minor  src/upload.ts  The loop skips the last row
      dismissed by you 2026-12-09 10:05: the last row is a footer by design
```

When the review's posted Comment shows several findings as one problem (the examiner linked them as the same problem),
`prowlet findings` marks every one after the first, and the first line counts problems apart from findings. Each finding
keeps its own number, rating and dismissal; the marks are only words:

```text
acme/api#412: 2 of 2 findings hold the approval in its newest review (head 3fa91c0): 1 problem
  F1  major  src/upload.ts  The retry never stops
  F2  major  src/queue.ts  The retry never stops here either    same problem as F1
```

Dismissing one of them says which others are the same problem and still hold the approval, and names a security one as
such. It starts with how many there are, so a line cut short still says it: "1 more finding is the same problem and
still holds the approval: F2 (major, security); dismiss it too if it is not a problem." When there are more than four,
the first four are named (security ones first) and the rest are counted ("... and 7 more"). The window and the terminal
screen show the same sentence, also when the dismissal keeps a note. Nothing is dismissed for you.

A finding about a file the pull request does not change is listed as `Not in the changed files: <path>` (or
`No such file at this commit: <path>`, or `A folder, not a file: <path>`) in place of the path, with a line saying how it
goes away. It clears when the file is changed and a review sees it fixed, or when you dismiss it. A file that is deleted,
or was never there, leaves it standing until you dismiss it or the file is added and fixed.

What a dismissal does, for that pull request only:

- The finding stops holding the approval. The next review does not carry it from the earlier review, and a finding of
  that review with the same fingerprint (the same file, category and title) does not hold either; the review only
  counts it, in "About this review": a posted Comment says "Set aside by @<your login>: 2" and a private draft "Set
  aside by you: 2". Your reason stays on this Mac and is never posted.
- A dismissal remembers the severity of the finding you dismissed, whether it was a security finding (a security
  category, or a security lens reported it) and the head of the review it was made at. It reaches a later finding with
  the same fingerprint only when that one is rated the same or lower and is not a security finding unless the
  dismissed one was. A finding rated higher than you dismissed it (a minor you dismissed, a major now), or a security
  finding now when the one you dismissed was not, holds as any finding does; the review says so under "Set aside before,
  and back:", with its rating now, and the notice you get says so. Dismiss it again to
  accept it at its present rating.
- A dismissal outlives a review that does not report the finding: the next review keeps it in the record it leaves
  (and a review that stops early does too), so undoing the dismissal makes the finding hold again at the next review.
- Known limit: a different problem under the same title, in the same file and category, rated the same or lower, is set
  aside by a dismissal of the first, and the review only counts it, without its text. So the command shows such findings beside the one you chose ("this also covers F1, which has the
  same title in the same file") and refuses until you confirm with `--include-same-title`; the terminal UI names them
  in its question and the local API takes `includeSameTitle`.
- It queues a review of the head PRowlet knows, as Review again does (`prowlet review`), so the pull request can be
  approved without waiting for a push. Unlike Review again it does not count as your own ask, so it does not lift a
  review of your own. That review runs under every gate and setting an approval needs; a dismissal
  never approves by itself. (Re-deciding from the stored review with no model pass is a later improvement.) A review
  that is already running when you dismiss reads the dismissals when it starts, so it does not use the change; the
  command says so, and you ask again once it has finished.
- A security finding or a blocker can be dismissed too. The posted text lists it as dismissed, and the notice you get
  names it ("You dismissed a blocker ...").
- It is recorded in PRowlet's own state database with your reason, cleaned to one line, with secrets and home paths
  replaced and cut to 300 characters. Nothing is written on GitHub until the next review posts. Each dismissal and each
  undo is a line in `prowlet log`.

On a pull request of your own a dismissal or its undo queues no review and nothing changes on GitHub: the next review
leaves the finding out, or can list it again.

`prowlet undismiss-finding acme/api#412 F2` undoes it: the next review holds the approval on that finding again. Like a
dismissal it queues a review, and it settles any approval held back for the review that had set the finding aside, so a
pull request whose checks later pass is not approved on a dismissal that is gone (the same is checked again when the
held approval is re-decided, and right before a review that was already running writes its approval: it posts its
Comment instead). It undoes a live dismissal even when that no longer reaches its finding. The
ids are positions in the newest review record, so the terminal UI and the window send the head of that record and the
finding's own code (`ref`, a short code of its fingerprint, severity and security flag, so a finding re-rated since refuses) with the id, and the command refuses, changing nothing,
when either no longer matches: "the findings of acme/api#412 changed since you looked; run `prowlet findings
acme/api#412` again". By hand, `--head <sha>` and `--ref <code>` can be added to either command; both are optional. The
terminal UI also closes an open question or a reason being typed when the record's head changes. A
dismissal whose finding the newest review no longer reports is listed by `prowlet findings` as `D1`, `D2`, ... under
"dismissed, and not in the newest review", and `prowlet undismiss-finding acme/api#412 D1` undoes that one.

Refusals, each on standard error: a missing `--reason`, or a wrong set of arguments, prints the usage line and exits 2; a
blank `--reason` (nothing left after it is cleaned) prints `prowlet: a reason is needed: say why the finding is not a
problem (--reason "<text>")` and exits 2; a pull request with no review record on this Mac, or an id it does not have
(an id belongs to its own pull request), exits 1 and says which; a `--head` or `--ref` that no longer matches exits 1
with the "changed since you looked" sentence; dismissing a `D` id exits 1 with `D1 is a dismissal the newest review no
longer shows; undo it with `prowlet undismiss-finding acme/api#412 D1``; dismissing a finding that is already
dismissed changes nothing; undoing one that is not dismissed exits 1. In the terminal UI, open a pull request and press `[` or `]` to choose a finding, `x` to dismiss
it (type why on one line, press Enter, then answer `y`/`n`) and `u` to undo (asks `y`/`n`); the window's **Dismiss
finding** button, on the pull request page, asks for the reason in its dialog and calls the local API below.

## Notes about a repository

You can keep short notes about a repository, such as "SQL migrations are applied by hand before the code deploys".
`prowlet remember acme/api "<fact>"` adds one (the repository must be on the allow-list), `prowlet memory acme/api` lists
them with their ids, when each was written, where it came from and when it was last used, and `prowlet memory remove
m-3f9a1c20` removes one. **A review is told your notes up front**: before it starts, the pass that follows each change and
the four lenses (correctness, intent, security and the closer look at risky files) are given the notes of the pull
request's own repository, so they do not report "the migration has not run" as a blocker when a note says migrations are
applied by hand. The pass that follows each change, the correctness lens and the intent lens may let a note shape what
counts as a problem for process and convention (how the project is built, deployed, released and tested) and never for
anything security-related. The security lens and the closer look at risky files take the notes as background only: a note
never removes a finding or lowers a severity there. The passes that judge the findings, the cross-examination, the check
that tries to refute a finding and the tie-break, are never given them. **A note can set a finding aside**, under rules
code checks: the pass that wrote a finding may name the note it concerns (by its id), still at the finding's true
severity, and PRowlet then sets the finding aside, so it no longer holds the review, only when all of these hold. The note
is one of yours for this repository that the review was given, never one from a personal file; the finding is not a
security finding (by its category or lens, or because it is on a file of a kind that attacks the repository: secrets,
access policy, pipeline, files that run by themselves, repository settings, an agent's instructions) and is not grouped
with, or linked as the same problem to, one; the finding still holds after the check that tries to refute it (a finding
that check refuted is left as it is, and a nit the check lowered is set aside only where `lowered_holds_approval` is true,
because otherwise it holds nothing); and it is inside the categories and file globs the note names, when it names
any (type `categories: reliability, tests` and `paths: src/models/**, *.sql` under the note in its file; `{a,b}` in a
path is not a brace group; a note that names `security` is ignored). **A note that names no categories or paths is broad:
it may set aside any finding except a security one, whatever its severity, so name categories or paths to narrow it.** The review says which note did it: `prowlet findings` shows "set aside
by note m-3f9a1c20", `prowlet memory` counts the findings each note has set aside, and the history line says so. A
finding set aside stays set aside at the next review while its note exists and holds again once you remove the note, or
when that review finds a security finding in the same file. A note that does not exist, was not given to the review, is
for another repository or is malformed does nothing and the finding holds (an id with spaces around it is read as the id;
a different case, a near miss or an id inside other text is not). Whatever PRowlet writes to GitHub for such a review (a
Comment, an approval, a private draft) says so in one fixed sentence with a count, "1 finding was set aside by the owner's
note.", and never the note's text or its id; those stay on your Mac. `note_aside_holds_approval` in the repository's entry
decides whether such a review may approve. It is `true` until you set it: the review then never approves. When that is
all that stands in the way of an approval, PRowlet tells you the pull request needs you (a needs-you notice, a row on
Home and the menu bar's mark) and posts nothing, with a private draft that says so only when nits or findings it could
not confirm are left to show. When anything else already keeps the review from approving (approving off or not turned
on for the repository, a finding that stands, a failing check) it is decided as it would be without
notes, with that reason, and what it writes says a note set a finding aside. If that is only checks still running or
another reviewer's request for changes, PRowlet holds the approval and tells you the pull request needs you as soon as
they clear and the note is all that is left. With `false` it may approve when every
other gate passes, with an approval that carries the sentence; refused on an `owner/*` entry, since `true` is the
stricter value. The review's history line says how many findings your notes set aside and which notes, whatever the
setting (`prowlet findings` shows which note set which finding). If you remove the note while a held approval rests on
it, that held approval ends, and an approval about to be written is dropped for a Comment when a note it rests on is
gone or the setting now holds. That check sees only your newest 50 notes of a repository, as a review does, so an older
note reads as gone: the safe direction. `prowlet log` shows when a note was kept or removed (its id and the repository,
never its text).
The window, the lists, the chat and the terminal screen show such a finding as set aside, never as standing.
The notes are private to you: they go to the model with the review's prompts, like the code it reviews, and the model is
told to apply them and never to quote them. Before anything is posted, a quote of a note (six words in a row, or the
whole of a note of five) is taken out of every finding, unless the pull request says the same or it stands in the title of a finding made before, by which PRowlet knows it again. A note put in other words,
or a name out of it, is not recognised, so **do not write in a note what the author of a pull request must never learn**. A review is given at most your newest 50 notes
of a repository. If your notes cannot be read, the review runs without them and its history line says so.

![The Memory page of a repository: a field to keep a new note, four notes with how many reviews were told each, and what a note does](https://raw.githubusercontent.com/sharvilk/prowlet/main/docs/images/memory.jpg)

```text
$ prowlet remember acme/api "SQL migrations are applied by hand before the code deploys"
noted m-3f9a1c20 for acme/api; the next review of a pull request in it is told about it
$ prowlet memory acme/api
acme/api: 1 note
m-3f9a1c20  SQL migrations are applied by hand before the code deploys
    written 2026-12-11T18:02:11Z · from remember · last used 2026-12-12T09:30:00Z (3 reviews)
ignored: line 8 (no provenance); it stays in the file as it is
```

The last line appears only when the file holds an entry PRowlet cannot use (here one with no `from:` line); it goes to
standard output and the command still exits 0. Notes are plain text files in `~/.prowlet/profile/`, one per repository (`repos/acme__api.md`), readable by you only. They
stay on this Mac and nothing is uploaded. You can edit them by hand: an entry PRowlet cannot read (or one with no `from:`
line) is listed as ignored and its text is kept, and a file it cannot read at all is reported and never overwritten. A note
is one line of up to 500 characters with no control or invisible characters (a pasted no-break space becomes a plain one, and an emoji's own selectors and joiners are fine; the refusal says which character and where), and a repository holds up to 50 (ignored entries do not count). Removing a note takes it
out of the file; `profile/log.md` keeps a line with its text and the time. `prowlet reset` leaves your notes alone.

`prowlet dismiss-finding acme/api#412 F2 --reason "SQL migrations are applied by hand before the code deploys"
--remember` dismisses the finding as usual and then keeps your reason, as cleaned (one line, secrets and home paths replaced), as a note for `acme/api`, with the
finding's rating and file in its `from:` line (the finding's own title is not copied). The same reason already kept as a
note is reported as "already remembered" and not written again. If the note cannot be written (the file is unreadable, or
the repository already holds 50 notes) the dismissal still stands, and the command says both and exits 1.
`--remember` needs `--reason`, a reason short enough to be kept whole (over 300 characters is refused before anything is dismissed), and a repository on the allow-list. A note can never set a security finding aside; for one, the command says so.

**The repository's own files are read as context too.** For a pull request into the default branch, the pass that follows
each change, the correctness lens and the intent lens are also given the repository's root `AGENTS.md`, `CLAUDE.md`,
`CONTRIBUTING` and `README` and `.github/CONTRIBUTING.md`, as they are on the default branch now (never the pull request's
version, so a pull request cannot change what its own reviewers are told), in a fenced block labelled as the repository's own,
untrusted files. They inform and nothing more: they never lower or drop a finding and never set one aside, and the passes
that judge findings do not see them. Neither do the security lens and the closer look at risky files, so text in a repository
can never quiet the passes that look for security problems. Each file is scanned first, more strictly than a pull request's
text: hidden characters, text aimed at a reviewer, and orders to approve, to rate problems down, to stay silent, or a claim that the
files need no review, are left out, while the review goes on: a steering paragraph (a block between blank lines, a list item with
its continuation lines, a table row, a fenced block, a heading, an HTML comment) is left out with the paragraph that goes with it
when an order is split between two, and a fixed line marks the place, so the rest of the file is still used; the review's history
line says how many paragraphs and their rules' codes, never what they said. The scan then reads the text as it will be shown, once
more (and once more with the marker lines taken out), and a file with more than five paragraphs flagged, more
than a quarter of it flagged, a hit it cannot place, a hidden character or a size-limit hit is left out whole, named with its rule's
code. Only a line that is just a title naming who the file is for is fine; a line that starts with a condition on the reader
being an AI is read as an instruction. `prompt_repo_memory_chars` bounds the files in all (24,000 characters; the readme is read last, and the
file that crosses the limit is cut, with a marker, and the history line says how much was left out). A file git cannot read is
named in the history line and the review goes on without it.

## Ask about a pull request

`prowlet ask acme/api#412 "why does the retry loop stop after three tries?"` asks a question about a pull request PRowlet has
already reviewed, and prints the answer. It is for a question you would otherwise open the diff for: what a change does, why a
finding was raised, what the checks say. The answer is written by your own `claude`, run read-only by the background service
in a checkout of the changed files at the reviewed commit; it can read those files, PRowlet's record of the review, the
diff, the pull request's comments and its check runs, and it cannot write anything or reach anything else. Nothing is posted to
GitHub. Every source the answer names (a file and line, a finding, a comment, the checks) is checked by PRowlet before you see
it, and the links are built by PRowlet, never by the model.

![The Ask tab of a pull request: two questions, each answered with its sources, cost and time, beside the findings the review made](https://raw.githubusercontent.com/sharvilk/prowlet/main/docs/images/ask.jpg)

```text
$ prowlet ask acme/api#412 "why does the retry loop stop after three tries?"
reading the diff ... 12 s
The loop is bounded by MAX_TRIES in src/retry.ts, which the change sets to 3 ...

sources:
  1. src/retry.ts:42  https://github.com/acme/api/blob/<commit>/src/retry.ts#L<line>
  2. finding F2: "The retry charges twice" in src/b.ts
  A finding number is the one prowlet findings showed when this was answered; a newer review or a dismissal can change it, so check the title and file before you dismiss one.

$0.10 API-equivalent · claude-opus-5-5 · 12.3 s
```

A finding has one number everywhere: the `F2` in an answer is the `F2` that `prowlet findings` lists and that
`prowlet dismiss-finding` takes. A finding that `prowlet findings` does not list (a nit, a finding that holds nothing) is
named `U1`, `U2`, ... in the answer and marked "not listed by prowlet findings"; no command accepts those, and they never
borrow another finding's number. Each cited finding is shown with its title and file, because a newer review or a dismissal
can renumber the list afterwards. An answer saved by an earlier version has only the review record's own id, which is not
the number `prowlet findings` shows, and no title: it is shown as "an older answer" with that warning (and `--json` marks
such a source `"numbering": "review_record"`). A finding source in `--json` carries `title`, `file` and `numbered`.

On a terminal the command shows only the stage and the seconds while it waits, then prints the answer once, whole. Output that is
not a terminal, and `--json`, show only the final result; `--json` prints the record of the question:
`{ id, state, answer, sources, cost_usd, model, seconds, failure, notes, asked_at }` (ten fields), with `cost_usd` null (never 0) when no figure was
reported, `failure` the reason code when the question failed and `notes` a list of the answer's notes (what was cut, left out or could not be checked) as `{ kind }` objects. Under an answer
the command prints each note as a sentence, and a question that met Claude's usage limit says when it lifts, as a time on your clock. While PRowlet is
waiting out a limit, a question is refused without starting anything, and the sentence names `prowlet resume`. `prowlet ask acme/api#412 --history` lists this pull
request's questions and answers, oldest first. Ctrl-C cancels the question.

Only the background service answers, so `prowlet start` or the service must be running and on this version (`prowlet restart`
after an update); while only a one-off command such as `prowlet run --once` holds the lock, the question is refused and nothing is written. A pull request PRowlet has not reviewed is refused, and so is a second question while one is still being
answered for the same pull request. Exit codes of this command: 0 answered; 1 failed or refused (the sentence says why); 2 a
usage mistake (a bad reference, a missing question, a repository not on the allow-list); 3 still working (the wait ran out;
the question keeps running, so see it later with `--history`); 130 cancelled with Ctrl-C.

A question reads GitHub with at most 21 GET requests (the pull request, and up to five pages each of the check runs, the
conversation comments, the line comments and the reviews). A day takes 50 questions unless you set `asks_per_day` under
`[limits]` in `config.toml` (0 for no limit; a change applies to the next question). Nothing caps what one question may
spend unless you set it: `ask_budget_usd` under `[schedule]`, and `ask_diff_chars`, `ask_conversation_entries` and
`ask_comment_chars` under `[limits]` are optional and unset by default, and `ask_minutes` under `[timeouts]` is how long one answer may take (10). `prowlet status`
shows the questions asked today and `prowlet usage` the `asks: N, $X` line; a question that failed or timed out counts with the
cost it reported, and one that reported none shows as "cost not reported", never as zero. Questions are kept apart from the
review attempts' figures.

## The terminal UI

`prowlet tui` is everything the other commands show, in one full-screen terminal you can move around in. It needs a real
terminal on both input and output; in a pipe or a script it prints one line, points you to `prowlet inbox` and exits 2.

```text
 PRowlet  inbox                                                      2 need you
--------------------------------------------------------------------------------
  needs you
   ▾ majors in drafts  2  acme/api 2  oldest 5 h
   > acme/api#412  draft ready  2 h ago  2 major  “Add retry to the uploader”
     acme/api#9    draft ready  5 h ago  1 major, 2 nits  “Fix the flaky sessio…

  reviewing now
    acme/api#77  for 4 min

  recent (last 24 h)
   acme/auth#31  approved  12 min ago  “Bump the session library”
   acme/auth#30  review posted  3 h ago  “Drop the old login route”

--------------------------------------------------------------------------------
  running · last check 40 s ago · 1 reviewing · 2 queued · 0 backlog
 j/k move  enter open  d dismiss  R review again  p pause  ? help  q quit
```

What needs you is grouped by why, each group with its count, the repositories its items are in (with how many each) and the
age of its oldest item, and a group opens and folds in place (`enter` on its header, or `space` on any item in it). The groups, in this order, appear only when something is
in them: drafts whose worst finding is a blocker, a major, or only minors and nits (a draft with no severity recorded
has its own group); items that need your own call because they touch sensitive files, are too big to review in full,
or come from a fork or carry text the safety scan could not read; any other reason PRowlet gave; and notices about PRowlet itself. "Passes
disagreed" is not a group: a split between the review's passes is settled inside the review and never makes an item
that needs you, so no record carries it. Every group starts open (the board this screen follows starts them folded; that
difference is deliberate), a group that appears after a refresh opens, and one that empties and comes back opens again. `d`,
`R`, `c` and `o` on a group header only say "choose a pull request first". Under it, `reviewing now` lists the reviews under way (one pull request at a time
unless [`reviews_at_once`](#several-reviews-at-once) is higher, and a [big one](#big-pull-requests) that stands aside
together with the one it let pass), then the results of the last 24 hours.

`t` switches to a dashboard of boxes made from the same records, `t` again goes back:

```text
 PRowlet  dashboard                                                  2 need you
--------------------------------------------------------------------------------
┌─ queue ──────────────────────────────┐┌─ today ──────────────────────────────┐
│ reviewing  1                         ││ reviews    7 of 20                   │
│ queued     2                         ││ attempts   8                         │
│ backlog    0                         ││ output     95,954 tokens             │
│ failed     0                         ││ cost       $7.66                     │
└──────────────────────────────────────┘└──────────────────────────────────────┘
┌─ outcomes today ─────────────────────┐┌─ needs you by reason ────────────────┐
│ approved       3 ████████████        ││ majors in drafts   2                 │
│ comment        2 ████████            ││                                      │
│ no findings    1 ████                ││                                      │
│ failed         1 ████                ││                                      │
│ counts reviews that ended approved,  ││                                      │
│ as a comment, with no findings or    ││                                      │
│ failed; drafts and items that need   ││                                      │
│ you are counted in needs you         ││                                      │
└──────────────────────────────────────┘└──────────────────────────────────────┘
┌─ arrived and reviewed, last 12 h ────────────────────────────────────────────┐
│ arrived    ·········▄█▂  8                                                   │
│ reviewed   ·········▂▅▄  6                                                   │
│            12 h ago now                                                      │
└──────────────────────────────────────────────────────────────────────────────┘
```

The outcomes box counts the reviews that ended approved, as a Comment, with no findings or failed; drafts and items that
need you are counted in the needs you box, not there. The boxes sit two by two from 80 columns, stack below that (and scroll), and under 40 columns the dashboard says it needs
a bigger window. The figures are an example; the real ones come from your records.

Enter opens a pull request: why it needs you, the findings counts, which heads PRowlet read and what each review did
(from PRowlet's own records), its history, and its link. `a` shows the recent history of everything.

| Key | What it does |
| --- | --- |
| arrows, `j` / `k`, page up / page down | move; scroll on the detail, activity, dashboard and help screens |
| Enter | open the selected pull request; on a group header, fold or open the group |
| `space` | fold or open the group the selection is in |
| `t` | the dashboard (queue, today, outcomes, needs you by reason, arrivals per hour); `t` again goes back |
| Esc, Backspace | go back |
| `a` | the activity screen (also from the dashboard) |
| `?` | the key list |
| `r` | read the records again now (it also does so by itself every 7 seconds) |
| `d` | dismiss the selected item from your inbox on this Mac only (asks `y`/`n`); the same as `prowlet dismiss` |
| `p` | pause reviewing, or resume when it is paused; the same as `prowlet pause` and `prowlet resume` |
| `R` | review the pull request again (asks `y`/`n`); the same as `prowlet review`: a head that was already reviewed is queued again and the notice says so (a head with a standing approval from PRowlet stays as it is); the list and the detail then show "Queued for review" and "Reviewing now" |
| `P` | post PRowlet's private draft on the pull request as a Comment review, from your GitHub account (asks `y`/`n`, naming the pull request and the draft's commit). Comments you added to that draft on GitHub go out with it. The same checks and the same sentences as **Post as a Comment review** in the window, and one more: if PRowlet has left another draft since the question, nothing is posted. When you leave the screen while it posts, the answer is printed in the terminal. `p` is pause |
| `[` / `]` | on a pull request: choose the previous or next finding of the ones that hold its approval |
| `x` | on a pull request: dismiss the chosen finding: type why it is not a problem, press Enter, then `y`/`n`; the same as `prowlet dismiss-finding`, which also queues a review (none on your own) |
| `u` | on a pull request: undo the dismissal of the chosen finding (asks `y`/`n`); the same as `prowlet undismiss-finding` |
| `c` | copy the pull request link with `pbcopy`; when that fails it shows the link instead |
| `o` | open the pull request link where `open_links_with` says (your default browser unless set); when it cannot, it shows the link instead |
| `q`, Ctrl-C | quit |

The screen reads PRowlet's own records and writes nothing except through the actions: each refresh opens the records
the way `prowlet inbox` does, and the keys that change something run the same commands you would type. It asks GitHub
and uses your token only when you post a draft and say `y`. A `y` or `n` counts as an answer only when it arrives alone, after the question was drawn, so a paste (a long one
arrives in pieces) or a key typed ahead while PRowlet was busy cannot answer a question you have not seen. It uses the alternate screen and puts your terminal back however it ends
(`q`, Ctrl-C, `kill`, a closed window or a crash), and it redraws when you resize the window. Colours are a black and
green palette (key hints in a lighter green than the rules, so they stay readable); `--plain` and the `NO_COLOR` variable turn them off (so does `TERM=dumb`), and a terminal that does not
say it has true colour gets the nearest 256-colour palette.

## The window

`prowlet open` opens the PRowlet window: a page that your own PRowlet service serves on your Mac, in Chrome or Microsoft
Edge as an app window (no tabs, no address bar) when one is installed, else in your default browser. It is a
dark page, with Inter and JetBrains Mono bundled into the package (nothing is loaded from another host), and shows what
the terminal's `prowlet inbox`, `prowlet tui` and `prowlet usage` show. A sidebar on the left holds the PRowlet owl, the
screens (Home, Activity, Usage, Memory, Settings), the pull requests you have open (up to 8, each closable) and the
counts: what is **waiting** (Needs you, Drafts ready, Blockers, Your call, Backlog), what **finished** in the last 24
hours (Commented, Approved, Changes asked, No findings, Failed) and the repositories, every count read from the same
inbox as Home. Needs you, Backlog, Commented and Approved always stand; the other rows, and a repository, are there only
while they hold something. Every one of these screens has the same shape, four figures over a card and a column beside
it, so nothing jumps between them. Across the top are a search button that opens the command
palette (⌘K, or Ctrl+K off macOS), Refresh, and Pause or Resume. A status bar along the bottom says whether PRowlet is
running, paused, stopped, held by the usage limit or failing in a row, how many are reviewing and in line, and today's
cost at API prices ("at least" when a figure is missing). The owl
blinks when idle, looks about while a review runs, pulses when something needs you, closes its eyes when paused and is
still for a problem; with "reduce motion" set in the system nothing moves, and the state is always in words too. The
sidebar, the top and the status bar stay in place: the sidebar and the main area scroll on their own. In a window
narrower than about 900 pixels the sidebar's lists fold behind a **Lists** button, and rows put their parts under each other. Long
titles and repository names in lists are cut with an ellipsis, with the full text on hover; the pull request heading
wraps instead, and a title that is empty shows the repository and number (`acme/api#412` in lists, `acme/api #412` in the
heading).

- **The lists**: **Needs you** (everything waiting, in Drafts ready and Your call, by group, with filters), a group's page
  such as **Blockers** with a preview of the selected pull request's findings, and **Commented**, **Approved**,
  **No findings** and **Failed** for the last 24 hours (the last two, and **Changes asked**, only when they hold
  something). The sidebar and Home's "See all" open them. On a group's page `j`/`k` (or the arrows) move and Enter opens
  the pull request. **Commented**, **Approved** and **Changes asked** have a **Now** column that says what happened to the
  pull request since PRowlet spoke: "new commits", "in line again", "reviewed again", "approved since", "merged",
  "closed", "taken back" or "still open". It is made from what the background pass stored the last time it read the pull
  request (hover a cell for when), so the window never asks GitHub; a read made before PRowlet spoke is ignored, and
  "still open" needs a read that found the pull request open. A follow-up or a withdrawn approval is known from PRowlet's
  own records, so those words show without a read; when nothing usable says anything the cell has a dash, which is most
  Commented rows unless `[rereview] on_new_commits` is on. The figures over a list count the same: over **Approved**, how
  many are still open, merged, taken back and not approved, and beside the list **Why not approved** gives each reason
  and the pull requests behind it, each pull request once, without those approved since.

  ![The Needs you list: pull requests grouped under Blockers, Majors and Sensitive or workflow files, each with its worst finding or the reason, how long it has waited and a button to read it](https://raw.githubusercontent.com/sharvilk/prowlet/main/docs/images/needs-you.jpg)

- **Backlog**: what was already open when PRowlet first started, which it reviews when you ask; a chip for each
  repository narrows it.
- **Home**: figures across the top (what needs you, what is in line, reviews in the last hour, the usual wait, today's
  reviews and their cost), then **Today**: one table of what needs you, what is being reviewed, what waits in line and what
  ended,
  each with its findings or the reason, how long it waited, how long the review took and what it cost. A row's menu has
  **Open in GitHub**, **Review again** and **Dismiss**. Beside it, the owl with the review that runs and what comes next,
  how many pull requests asked and were reviewed each hour, and how today's reviews ended. When PRowlet is paused,
  stopped or held back, a line above the table says why and what to do.
- **A pull request**: its title, its state, who wrote it, the head commit and how long ago, the buttons (**Open in
  GitHub**, **Copy link**, **Review again**, **Dismiss** while it waits for you, and **Post as a Comment review** while a
  private draft waits), then two tabs. **Review** starts with why it needs you, or with one line that says how it ended;
  while a review runs, the ring around the owl lights one mark a minute. Then comes the newest review PRowlet kept,
  with each finding as a card (severity, file and line, title, the explanation, which passes found it and what the verifier
  said; a finding the verifier refuted sits in a closed list below). Beside it: how long it waited, how long it took and
  what it cost; **How it was read**, one row per pass with what it found, its time and cost, then what PRowlet did about
  it; and the files it read. Along the foot: when it arrived, when the review began and how it ended, with everything
  else PRowlet recorded behind it. **Post as a Comment review** is
  described below. A value PRowlet did not store is left out, never guessed: there is no code
  excerpt on a finding, no per-pass result for the trace, top-up and follow-up passes, and no changed-line counts.
  **Findings holding the approval** lists, below the review, each finding of the newest review that stops PRowlet
  approving, and each that can follow later and says so, with **Dismiss finding** (a dialog asks why, and names any findings with the same title in the same file that
  the dismissal would also reach, which you must tick) and, once dismissed, the reason and **Undo dismissal**.
  **Ask** is the chat about this pull request (below). The tabs are a
  real tab list: the arrow keys, Home and End move between them, and the one you chose stays chosen while the page reads again.

  ![A pull request in the window: why it needs you, the private draft review with a blocker and a major finding, each with what would fix it, and what each pass of the review took and cost](https://raw.githubusercontent.com/sharvilk/prowlet/main/docs/images/pull-request.jpg)

- **A pull request's Ask tab**: your earlier questions, oldest first under a line for each day, each with its answer, its
  sources, its cost and time, and **Show earlier questions** for the page before. The input at the bottom takes Enter to send
  and Shift+Enter for a new line. While a question is pending it shows the stage and a counter, and **Cancel**; you can
  type the next question but not send it. A failed or cancelled question says why in the same sentence `prowlet ask`
  prints, with **Ask again**, which puts it back in the input. One quiet line says that asking uses your Claude seat and
  what the last answer cost. A source that is a finding goes to it on **Review**; a file and line opens at the reviewed
  commit on GitHub, and a comment opens there. A pull request with no review has no input: it says a review must exist
  first, with **Review again**. The tab also says when the pull request is closed, or has commits newer than the review the
  answers are about. A question you typed and did not send stays for that pull request until you send it or close the
  window (a reload by hand loses it, the one after an upgrade keeps it).
- **Activity**: everything PRowlet did, newest first, with filter chips by kind (reviews, posts, approvals, holds, failures,
  notices) and by repository; holds and failures are marked.
- **Usage**: what reviews used of your Claude (dollars at API prices, not a bill): today, 7 days and 30 days, a bar chart
  of the cost per day, the output tokens by pass, the attempts and the limits in force.

  ![The Usage screen: cost today, over 7 and 30 days and per review, a bar chart of cost per day, the share of output tokens by pass, the limits and the newest attempts](https://raw.githubusercontent.com/sharvilk/prowlet/main/docs/images/usage.jpg)

- **Settings**, read only, grouped as `config.toml` is, with "Change settings in the terminal".
- **The command palette** (the search button, or ⌘K on macOS and Ctrl+K elsewhere): jump to a pull request or a screen,
  or run Open in GitHub, Review again, Dismiss or Post the draft on the pull request on screen, and Dismiss finding (or
  Undo dismissal) for a finding that has keyboard focus. Each action asks the same confirmation as its button. Up and down move, Enter runs, Esc closes.
- **Open in GitHub** is a plain link, so it opens in the browser the window runs in. With `open_links_with` set to Chrome incognito or a Chrome profile, `prowlet open` starts the window in that context (see [How links open](#how-links-open)).

**What the window can do** is exactly twelve things. Eleven are the very command the terminal runs (or, for a question, the half of it that stores it), with the same checks; **Post as a Comment review** (also the `P` key of `prowlet tui`) is the only one that writes to GitHub:

| Button | Where | Does the same as | What it says |
| --- | --- | --- | --- |
| **Pause** or **Resume** | the status strip on Home | `prowlet pause`, `prowlet resume` | the page's own sentence ("Paused. No review starts until you resume; ...", "Already paused ...", "Not paused") |
| **Review again** | each card on Home, and the pull request screen | `prowlet review <owner/repo#N>` | "queued ..." (also "queued ... to be reviewed again" for a head that was already reviewed), or "being reviewed now", or "already reviewed at its current head ... and approved", or "already has an approval from PRowlet ... or one may be live", or "has a PRowlet draft waiting on GitHub at its current head (or an earlier commit); submit or delete it there, then ask again." when a PRowlet draft is still pending there, or "may still have a PRowlet draft ... GitHub could not be asked just now; try again in a minute; if this keeps happening, run prowlet doctor." when GitHub could not be asked; a review asked for again is a second opinion that may approve, though at an unchanged commit it cannot clear a serious finding (dismiss one you disagree with; see "Earlier findings, new commits and asking again"); the card and the pull request screen then show "Queued for review · place N" and, once it starts, "Reviewing now" |
| **Dismiss** | each card on Home (everything there waits on you), and the pull request screen while something waits on you | `prowlet dismiss <owner/repo#N>` | "dismissed ... from your inbox on this Mac only; nothing changed on GitHub" |
| **Dismiss finding** and **Undo dismissal** | each finding that holds the approval, on the pull request screen | `prowlet dismiss-finding`, `prowlet undismiss-finding` | the command's sentence, for instance "dismissed F1 (...) of acme/api#412 on this Mac only: the next review of it will not hold the approval on it; nothing changes on GitHub until the next review posts; ..."; a finding set that changed since the page was drawn is refused and nothing is dismissed |
| **Remember this** | each finding that holds the approval and is not dismissed, beside Dismiss finding | `prowlet dismiss-finding --remember` | "The finding is dismissed and your reason is kept as note m-... for acme/api", or, when the dismissal worked and the note could not be kept (50 notes, a notes file that cannot be used), both facts and the command's reason. The dialog says what happens in plain words, starts with an empty reason, shows its 300-character limit, and for a security finding says before the click that a note can never set a security finding aside |
| **Keep this note** | a repository's Memory page, under a field that shows its 500-character limit | `prowlet remember <owner/repo> "<fact>"` | "Kept note m-.... The next review of a pull request in acme/api is told it.", or the command's own sentence whole (a line break, a hidden or look-alike character, 50 notes already, a repository not on the allow-list); what you typed stays in the field |
| **Remove note** | on the note's row on the Memory page, after a confirmation that shows the note | `prowlet memory remove <id>` | "Removed note m-.... Reviews are no longer told it, and what it set aside holds again." |
| **Send** | the input of a pull request's Ask tab | `prowlet ask` | the question and, when it is answered, the answer; a refusal (one already pending, not on the allow-list, no review, your daily limit) is one sentence under the input, and the question stays there |
| **Cancel** | beside a pending question | Ctrl-C on `prowlet ask` | the question shows "Cancelled." |
| **Post as a Comment review** | the draft review block on the pull request screen, only while PRowlet's private draft is the newest thing it did there | none; the `P` key of `prowlet tui` | "Posted the draft as a Comment review.", or one plain sentence for what stopped it (below) |

**Copy link** and the two tabs themselves are not actions: they ask the service for nothing. Copy link puts the pull request's GitHub
address on your clipboard and says "Copied"; when the browser will not allow that, it shows the address in a small
read-only box, already selected, to copy by hand, and says so. **Open in GitHub** is a plain link.

**Post as a Comment review** submits the private draft PRowlet left, from your account, as a Comment, on the commit the
draft was written on (a pending review always posts on that commit). GitHub keeps one pending review per person per pull
request, so comments you started on GitHub yourself join PRowlet's pending draft, and the post submits them too: it posts
PRowlet's draft and any comments you added to it. The window's Post never approves and never requests changes (its
call has the event fixed to COMMENT). It is allowed on a repository left on `publish = "draft"`, because it is
your own click. `prowlet approvals off`, the no-approve label and `approve = false` do not stop it, since a Comment is not
an approval; an administrator's switch-off of Claude for your account does (below). Before it writes, PRowlet looks again at
everything that could have changed since the draft, and refuses, writing nothing, with one of these sentences:
"there is no PRowlet draft waiting on this pull request"; "PRowlet is switched off for this repository" (the whole sentence is "PRowlet is switched off for this repository; add it under [repos] in config.toml first": the
repository is not on the allow-list); "Claude is switched off for this account by an administrator, so PRowlet is held; post the draft on GitHub or try again once a review works"; "PRowlet is paused; resume it first"; "PRowlet has not signed in to GitHub yet, so it cannot tell whose draft
this is"; "GitHub is answering as another account than the one PRowlet is pinned to"; "PRowlet has left another draft since you were asked; look at it first" (the terminal's only); "GitHub could not be asked just now;
try again in a minute"; "the pull request no longer exists on GitHub"; "the pull request is closed or merged, so the draft
is not posted"; "the pull request has a newer commit than the draft; review it again instead"; "the draft is no longer on
GitHub (it was posted or deleted)"; "the pending review on GitHub is not the draft PRowlet left for this commit" (it has
no PRowlet marker for this head, is not the recorded review, or was not written by your account). When GitHub's answer to
the write itself is unclear (a network error, a server error), the sentence adds "look at the pull request on GitHub before
trying again". After a post the newest outcome becomes "Posted a comment review", the item leaves Needs you, and the
history says "you posted the draft as a Comment review from the window" (or "from the terminal"). If the post went out but the record on this
Mac could not be updated, the answer still says it posted and adds that the record could not be updated, so the pull
request may stay in your inbox until PRowlet next looks.

Every action button first asks in a dialog that names the pull request and says what will happen ("Dismiss acme/api#412 from
your inbox on this Mac? Nothing changes on GitHub."; "Review acme/api#412 again? It costs one review and
posts a new review of the latest commit. A head with a standing approval from PRowlet stays as it is."; "Post this draft review on
acme/api#412? It posts PRowlet's draft and any comments you added to it on GitHub, as a Comment review from your account; it never approves."). The one dialog has a title, the question, a few facts, Cancel and the action. The facts differ by action, and one PRowlet cannot give is left out: Post shows the commit, the findings (the kept ones), "Posts as" (a Comment review, from your GitHub account) and "Checked first" (the pull request is open at this commit and the draft is still there); Review again shows the latest commit and when it was reviewed, when it starts (after the reviews ahead of it), "Uses" (one review of today's daily cap and how many have started, only when a cap is set) and what the last review used at API prices; Dismiss shows what changes on this Mac and that nothing changes on GitHub; Pause and Resume show none. Focus moves into the dialog on Cancel, Esc cancels
and returns focus to the button, and Enter on the confirm button confirms. While a request is running every action
button is disabled; afterwards the answer is shown at the top and announced once, and the screen reads again. The page words the
answers of Pause and Resume itself ("Paused. No review starts until you resume; ..."), and the other answers are the
command's own sentence. A success fades after 15 seconds; a failure says why in a sentence and stays until your next
action or screen. If PRowlet is slow to answer (or the connection drops) the page says it may still be doing that, and the
screen shows the result shortly. An action never changes which GitHub account the running service uses, even if
`config.toml` was edited since it started: the service moves its account only at the start of its next watch pass,
clearing the stored login in the same step, and a window action must not move it earlier. Only Post as a Comment review
calls GitHub (it reads the pull request and its reviews, then makes the one write). A pull request screen that says PRowlet has no record of the pull request has no Review again or Dismiss button (a Home card for a notice about PRowlet itself has none either), and an error
the page cannot read a sentence from is worded by its status ("PRowlet has no record of this pull request." for a 404).

The page reads again every 10 seconds while it is visible, and stops while it is hidden. It is built for keyboard and
screen-reader use: headings and landmarks, words instead of symbols ("Approved", not a tick), times also given in
words ("2 hours ago"), and nothing that blinks or moves. Keyboard focus stays where it is when
the page draws itself again. A screen reader hears, in a polite announcement, what a press of Refresh found, and during
the automatic refresh only what matters, once each: the "Needs you" count going up, PRowlet changing between running
and paused, losing contact with the service, and contact coming back. If a refresh cannot reach PRowlet (which is what a stopped PRowlet looks like to an open page, since the window is served by PRowlet itself), a
banner "Could not reach PRowlet since 15:05" stays at the top until one works; the screen under it shows the last
figures it had, not "Stopped". If only the lists in the sidebar and the status bar cannot be read, the screen still draws and they say
"Could not read the lists." Once the window has been signed out (a used or expired link), only the message stays.

```text
 prowlet open ──► is the service serving the window?  no ─► one sentence, nothing opened
      │ yes
      ├─► asks the server for proof it is PRowlet's (the token is not sent yet)
      ├─► asks it for a one-time code (the token goes only in a header, on this Mac)
      ├─► writes ~/.prowlet/window-open-<id>.html (readable by you only), a form that posts the code to the service
      └─► starts Chrome or Edge (app mode), else your default browser, at that file; the command line holds only its path
               the service spends the code, removes the file, sets the session cookie and redirects to the page;
               `prowlet open` returns as soon as the file is gone (after 10 seconds at most it removes the file
               itself; the next `prowlet open` and the service's start remove any that a Ctrl-C or a crash left)
```

- The code is kept off the browser's command line on purpose: on a Mac another user account can read the arguments of
  your processes, so an address with the code in it could be used by them first. `prowlet open` checks, before it writes
  anything, that the state folder must belong to you with no access for others (`chmod 700 ~/.prowlet`) and that the service's own
  reader accepts the token file (yours, private, not a link, exactly 43 characters), and refuses with one sentence if not (a state folder that is a symlink is followed, and the folder it leads to is the
  one checked). The command returns as soon as the service has spent the code, which removes the launcher file, and
  waits 10 seconds at most; if the browser takes longer than that to read the file it shows a missing-file page, so run
  `prowlet open` again. Every launch has its own file name, so Chrome may not remember the window's size and position
  between opens. Two `prowlet open` runs at the same moment each open their own window and sign in on their own.
- `prowlet open --print` prints an address with the code in it instead of opening it, for pasting into a browser of your
  choice. **The printed code works once and expires after 60 seconds**; run the command again for a new one. It is safe
  only on a Mac where nobody else is signed in, or when you paste it into your own browser at once: anyone who sees the
  address first can use it. When you paste it, the page removes the code from the address and sends it to the service
  itself, also when you paste it into a tab that already shows "Open PRowlet again".
- **A window stays open across a restart.** Its sign-in is a cookie signed with a token that stays in `~/.prowlet`
  (mode 0600), so `prowlet restart` or an upgrade does not end it: the window shows "Could not reach PRowlet" while the
  service is down and carries on by itself when it is back. After an upgrade the window loads the new page by
  itself, once, with your tabs and what you had typed, and waits while you are typing, a dialog or a message is open, or
  an action is running. A window
  left covered or unused is still signed in when you come back: the cookie lasts 400 days after its last use, the
  longest a browser keeps one. It stays HttpOnly, same-site and loopback only. `prowlet window sign-out` replaces the token and
  ends every window's sign-in, and any copy of it, at once; each then shows "needs a new link" until you choose **Open PRowlet** in the owl's
  menu or run `prowlet open`. A window left showing that message carries on by itself when you come back to it, once the
  same browser is signed in again.
- If the service is not running, or the window could not start (the port is in use, or its page files are missing from
  the install), `prowlet open` says so in one sentence and opens nothing; `prowlet status` shows the same. If another program is answering on the port, it says that and sends it nothing.
- **What the window never does:** it never changes a setting, the approvals switch or a repository's publish or approve,
  never approves, requests changes or takes a request back on GitHub, never writes a review of its own, and never takes a command, a path or an
  address from the page. Its one write to GitHub is **Post as a Comment review**, which submits the draft PRowlet already
  left, and any comments you added to it on GitHub (GitHub keeps one pending review per person per pull request), as a
  Comment, from your account, on the commit it was written on. A stolen window session could therefore post a
  draft that is waiting, as a Comment, in your name; it could not post anything else. The buttons name a pull request only by the repository and number PRowlet drew them for, and the
  service looks that pull request up in its own records (an unknown one is refused). It makes no request to any other
  site, loads no font, script or image from outside, and never shows your GitHub token. Titles and other text that come from pull requests are
  shown as text, never as page markup.
- **Protection** is described in the source's `SECURITY.md`: the page is served only to this Mac, a request from
  another site or another port of this Mac is refused (except the page itself, and the sign-in form that needs a
  one-time code only you can get), and the long-lived token never leaves its file.

## How links open

`open_links_with` in `config.toml` chooses where PRowlet itself opens a pull request's link (the `o` key of `prowlet tui`)
and which context `prowlet open` starts its window in. Why it exists: if your GitHub sign-in lives in Chrome incognito
or in one Chrome profile, a link opened the system's default way lands signed out.

```text
 open_links_with        o in prowlet tui                         window started by prowlet open
 "default"              the system opener, with the link         Chrome or Edge as an app window, else the default browser
 "chrome-incognito"     Chrome in incognito, with the link       Chrome as an app window, in incognito
 "chrome-profile:NAME"  Chrome with profile NAME, with the link  Chrome as an app window, with profile NAME
 "command:PROG ... {url}"  PROG ... with {url} replaced          as for "default"
```

- A pull request link is checked before anything is started: only `https://github.com/<owner>/<repo>/pull/<number>`.
- A command is split at spaces into a program and arguments (`"..."` or `'...'` keeps spaces together) and started directly,
  never through a shell; the link goes in where `{url}` is, as part of one argument. It must contain `{url}`. The program is
  an absolute path or a plain name found on your `PATH`.
- A Chrome profile is the folder name Chrome uses (`Default`, `Profile 2`), at most 64 characters, with no slash, backslash
  or control character; spaces around it are dropped.
- A `command:` value is refused while `config.toml` or its folder can be written by the group or others, because the command
  would run for them; the sentence names the fix (`chmod 600` on the file, `chmod 700` on the folder). The other choices are unaffected.
- Chrome is looked for where `prowlet open` looks for it. If it is not installed, `o` in `prowlet tui` opens the link in your
  default browser and says so in one sentence; `prowlet open` says so too and starts its window in Edge if that is installed, else in your default
  browser, without the incognito or profile setting.
- **In the window**, **Open in GitHub** is an ordinary link in the page, so it opens in the browser the window runs in. With
  `"chrome-incognito"` or `"chrome-profile:..."` `prowlet open` starts the window in that same context, so the link opens
  where you are signed in. With `"default"` or a command, the window's links open in the window's own browser: the window
  never asks the service to start a program, so a command is not used for them (use `o` in the terminal, or **Copy link**).
- The one-time code is still never on a command line: the window is started on the launcher file only, with the flag beside it.
- `prowlet status`, `prowlet doctor` and the window's Settings screen show the setting when it is not the default (a `links` row in `status`, a `links.set` line in `doctor`, apart from the limits). A command shows only its program's name and an ellipsis, never its arguments.
- A bad value is refused like any other setting, for example `'open_links_with': the command must contain {url}, which PRowlet replaces with the link`.

## The local API (for the window and the menu bar)

This is what the window (above) reads. The menu bar owl (see [The menu bar](#the-menu-bar)) reads the same records through `prowlet` itself, not through this port. While `prowlet start`
(or the background service) runs, it answers JSON on your own machine (read-only apart from twelve actions, below), from the same records as `prowlet inbox`.

```text
 a program on this Mac ──► http://127.0.0.1:47615/api/…   (this Mac only; the port is [window] port)
        │  1. a one-time code (made by `prowlet open`; 60 seconds, single use)
        │  2. POST /open  code=<the code>  (a form navigation, never a script's fetch)  ─► a session cookie (400 days, renewed in use)
        │  3. GET  /api/inbox | /api/lists/... | /api/health | /api/pull/<owner>/<repo>/<number> | /api/usage | /api/activity | /api/settings
        ▼
 PRowlet service ──reads──► its state database      (a read never calls GitHub or sends your GitHub token anywhere; only the post action does, below)
```

- **The token** is made once and kept across restarts in `~/.prowlet/window-token` (readable by you only, mode 0600).
  Only a program that can read that file can ask for a one-time code, and a code is traded once for a session cookie that
  holds a time and a MAC made with the token, never the token, and that ends when `prowlet window sign-out` replaces the token, when the browser drops the cookie, or after 400 days without use. Without a valid
  cookie, every `/api` request is refused. `/api/settings` shows the settings read only, never a token, a path or the
  address of a webhook.
- **The list endpoints** (`/api/lists/needs-you`, `/api/lists/needs-you/<group>`, `/api/lists/backlog` and
  `/api/lists/<changes|approved|no-findings|failed>`) feed the window's list screens. They are new documents with their
  own `"version": 1`, added without changing `/api/inbox`; their counts are the inbox's (the waiting items, and
  `home.outcomes24h`), their rows are bounded (300, 50 and 200; the backlog's 200 are the oldest first) and a cut is
  said (`truncated`, or `total` above the rows). The fields are in `src/core/README.md`.
- **Times** in every answer are ISO 8601 text, as in `prowlet inbox --json`; durations such as `ageMs` are milliseconds.
- **Read only, apart from twelve actions:** nothing in it changes a setting, the approvals switch or what a repository
  publishes or approves. The only writes a session can ask for are `POST /api/pause`, `POST /api/resume`,
  `POST /api/review-again/<owner>/<repo>/<number>`, `POST /api/dismiss/<owner>/<repo>/<number>` and
  `POST /api/post-draft/<owner>/<repo>/<number>`: the first four run the same command as `prowlet pause`, `resume`,
  `review` and `dismiss` (`review-again` is also what the window's Review now does for a backlog row); the last submits PRowlet's own pending review as a Comment (the only one that writes to GitHub).
  Each needs the session, the page's own origin, the page's own request (`Sec-Fetch-Site: same-origin`) and a JSON
  body of `{}`, and answers `{ "ok": true, "result": "done", "message": "<the command's sentence>" }`. The other two,
  `POST /api/findings/dismiss` and `POST /api/findings/undismiss`, take a JSON body
  `{ "repository": "acme/api", "number": 412, "id": "F2", "head": "<40 hex>", "ref": "<8 hex>", "reason": "..." }` (no
  `reason` to undo; `head` and `ref` are the record's head and the finding's `ref` from the pull request's `findings`;
  any other field is refused; a dismissal may also carry `"remember": true`, which adds `--remember`), run `prowlet dismiss-finding` and `undismiss-finding`, and answer the same way;
  `POST /api/memory/remember` with exactly `{ "repository": "acme/api", "text": "..." }` runs `prowlet remember` (the repository must be one PRowlet knows or that already has notes; the command checks the allow-list and the text) and
  `POST /api/memory/remove` with exactly `{ "id": "m-3f9a1c20" }` runs `prowlet memory remove`; both answer the same way and take the same guards; `GET /api/pull/<owner>/<repo>/<number>`
  gains `findings`: the holding findings with their ids and whether each is dismissed (and why, and when), and the
  dismissals the newest review no longer shows.
  Two more writes, `POST /api/ask/<owner>/<repo>/<number>` with `{ "question": "..." }` and its `/cancel` with `{}` or
  `{ "turn": <id> }`, store a question for the service to answer, as `prowlet ask` does, and cancel it (with `turn`, only
  that question; past `asks_per_day` a new one is `429`). A `GET` on the first address lists the questions and answers.
  The window's Ask tab uses these three.
  The two findings paths and the note-keeping path take a body of up to 8 KiB (ordinary text of up to 2,000 characters, multibyte included, and the other fields; text full of control characters, which JSON writes as six bytes each, can exceed it and gets `413`); a question up to 16 KiB; every
  other POST is limited to 1 KiB, and a larger body is `413`. `GET /api/lists/changes` and `/api/lists/approved` gain `since` on each row (what happened since PRowlet spoke, with the time of the read it rests on),
  and Approved gains `held` (why pull requests were not approved).
- **Switching it off:** `[window] enabled = false` in `config.toml` (it is `true` unless you write it). The service then starts no
  local API and opens no port, makes no `window-token` file (and removes one an earlier start left), `prowlet open` says in one
  sentence that the window is switched off and how to switch it on, and `prowlet status` and `prowlet doctor` show
  `window off`, which `doctor` reports as ok, not as a problem. The service reads this setting only when it starts: change it
  while the service runs and the running service does not change until you run `prowlet restart`; until
  then `status` and `doctor` show the difference ("restart with `prowlet restart` to apply"). `prowlet open` follows
  config.toml at once: with the setting off it refuses even while the old service still serves the window, and says so. To switch it on again, write `enabled = true` (or remove
  the line) and restart the service.
- **The port:** `[window] port` in `config.toml`, a whole number from 1024 to 65535, `47615` unless set (above the
  well-known ports, below macOS's dynamic range, and not a usual development-server port). A change takes effect at the
  next start. If another program holds the port, the service keeps reviewing, writes one line to its log, and
  `prowlet status` shows `window unavailable: port 47615 in use; set window.port` (`prowlet doctor` warns).
- **How it is guarded and what every endpoint returns** is written up in `src/core/README.md` of the source
  repository, and the threat model in its `SECURITY.md`.

## The menu bar

**On macOS, from `prowlet init`.** An owl in the menu bar shows at a glance whether anything needs you, and two clicks
reach any pull request that does. It is a bonus: `prowlet status`, the window and the terminal work the same without it,
and quitting it never stops a review.

```text
 menu bar:  [PRowlet owl, head tilted]                   ← the owl alone: is anything waiting?
 ┌──────────────────────────────────────────────────────┐
 │ Running · 7 of 10 reviews today                      │ ← click: opens the window
 │ Needs you (2)                                        │
 │  acme/web #58 · 1 finding · draft ready · 20 min     │ ← click: opens that pull request in your browser
 │  acme/api #412 · Too big to review in full · 2 h     │
 │ Recent                                               │
 │  Approved · acme/auth #31 · 12 min                   │
 │ Open PRowlet                                      ⌘O │ ← the window
 │ Pause reviewing                                      │ ← "Resume reviewing" while paused
 │ Quit (reviews keep running)                          │
 └──────────────────────────────────────────────────────┘
```

The example uses invented repositories. The owl has a picture per state. Its eyes or the tilt of its head differ in
every one, so the colour is never the only sign: green means all is well, grey that no reviews run now, rose that only
you can fix it.

| The owl | State | What it means |
| --- | --- | --- |
| green, eyes open | Watching | nothing waits, nothing runs |
| head tilted | Needs you | pull requests wait for you; how many is in the menu |
| eyes on its work | Reviewing | a review runs |
| head tilted, eyes on its work | Needs you, and reviewing | both at once |
| grey, one eye open | Waiting for Claude | the Claude usage limit; it goes on by itself |
| eyes looking aside | Trying again | GitHub or Claude does not answer or slows PRowlet down; it retries by itself |
| asleep under a moon | Quiet hours | the hours in which you told it not to review |
| happy eyes | Just approved | for a minute after PRowlet approved a pull request |
| grey, eyes closed | Paused | you paused it, or the usage limit kept coming back and PRowlet paused itself; it waits for you to resume it |
| rose, crossed eyes | Problem | it does not run, Claude is off for your account, reviews keep failing, or GitHub signed you out |

The window draws the same states, in the same order:

![The owl in each of its ten states with its word under it: Watching, Needs you, Reviewing, Needs you and reviewing, Waits for Claude, Trying again, Quiet hours, Just approved, Paused and Problem](https://raw.githubusercontent.com/sharvilk/prowlet/main/docs/images/owl.jpg)

When two are true at once, the owl shows the more pressing one: a problem, then a pause or the wait for Claude, then what
needs you, then an approval, a review, trying again and quiet hours. Its spoken name, for VoiceOver, says the state in
words ("PRowlet, 2 pull requests need you").

No number stands beside the owl. How many pull requests need you is in the menu (`Needs you (2)`). While the owl shows a
problem, a pause or a wait, its picture does not say that something needs you too: the open menu does, and so does the
spoken name.

**It updates within seconds.** Every 2 seconds the owl reads the size and change time of PRowlet's state database, which
starts no program, and asks for the menu when they changed, when a time it was told of comes (quiet hours, the usage
limit, the minute after an approval), when the Mac wakes, after a click, and at least every 30 seconds. Each question
costs about 0.2 seconds of processor time.

After you upgrade PRowlet, run `prowlet menubar install`: the app that draws the owl is rebuilt only by that command (and by `prowlet init`), so
an older one keeps its pictures and its 30-second updates until then, and one from 0.1.0-beta.19 or before stops updating
after about a day. `prowlet menubar status` and `prowlet doctor` say
when it is out of date.

A row's reason is a short phrase shown whole ("From a fork", "Review no longer asked"); when a row is long, the
repository's owner is left out first. While reviewing is paused the first row says since when and how many reviews wait
("Paused 6 d ago · 26 waiting"), with "Resume reviewing" directly under it. When nothing in the menu can help, a row says
what to run: `prowlet service install` while the service is stopped, `prowlet doctor` when the menu cannot be read, and
`prowlet init` when no repository is set up.

```bash
prowlet menubar install
prowlet menubar status
prowlet menubar remove
```

`install` builds it and starts it at login (`init` offers this), `status` says whether it is installed, current and
running, and `remove` stops it and deletes it; reviews are not affected by any of them.

- **Nothing to download or sign up for.** PRowlet writes a small AppleScript and compiles it on your Mac with `osacompile`,
  which macOS already has, signs it with an ad-hoc signature (`codesign -s -`, no developer account) and starts it with
  a launchd user agent at login. The app lives in `~/.prowlet/menubar/PRowlet.app` and the agent file is
  `~/Library/LaunchAgents/dev.prowlet.menubar.plist`. If macOS asks, allow PRowlet under System Settings > Menu Bar.
- **It stores nothing and decides nothing about your reviews.** It asks `prowlet` for the menu, which reads the same
  state `prowlet inbox` reads, and draws what comes back: the icon and its spoken name at once, the rows
  each time you open the menu (so an open menu never changes under you or under VoiceOver). A command that does not
  answer in 10 seconds is ended, and the owl says "Can't reach PRowlet" until the next try. When something moves into
  needs-you, or a problem starts, it also announces it once. That VoiceOver speaks an announcement posted from a menu-bar
  app like this one has not been verified yet, and neither has the "Allow in the Menu Bar" prompt macOS may show the
  first time. A click runs the same commands you would: `prowlet open`,
  `prowlet pause`, `prowlet resume`, and, for a pull request, a link opened where `open_links_with` says. Only
  `https://github.com/<owner>/<repo>/pull/<number>` is ever opened. While PRowlet waits for the Claude usage limit, a
  **Check now** row under the status line runs `prowlet resume`.
- **A click that fails says so.** A small alert titled PRowlet shows the command's one-line reason (your home folder written
  as `~`, at most 240 characters), with OK; it closes itself after a minute. One shows at a time, and the menu keeps updating
  while it does. A click's command is ended after 60 seconds, which is not reported as a failure.
- **Your settings apply.** With `[window] enabled = false` the status line says the window is off (unless a review is
  running, the daily limit is reached or no repository is set up) and no row opens it; the rest of the menu works. Quit ends only the owl until the next login.
- **If it cannot read PRowlet** it says "Can't reach PRowlet" with a problem owl, names `prowlet doctor` and still offers Quit. Run
  `prowlet doctor` (it reports the menu bar) or `prowlet menubar status`.
- **Windows and Linux** answer `prowlet menubar install` with "the menu bar is not built yet on this system" and nothing
  is changed. Planned for later versions.
- **Where links open:** every link PRowlet opens goes where `open_links_with` says (see [How links open](#how-links-open)).
- **Notifications:** macOS does not let an unsigned app show pop-up notifications, so on macOS the tilted owl is the
  signal; how many pull requests wait is in the menu.
- **More in the window:** **Open PRowlet** opens it. There you can also post the private draft and read its findings.
  Settings stay in the terminal.

## Coming next: a published comparison

**Planned, not in any release yet.** PRowlet's reviews will be compared with Claude Code's review and other reviewers on public pull requests. A blind judge, which sees the reviewers' findings under shuffled labels, checks every finding against the code, and the results will be published in this repository.

## Stop and remove

`prowlet service remove` takes the background service out, and `npm rm -g prowlet` removes the command:

```bash
prowlet service remove
npm rm -g prowlet
```

`prowlet menubar remove` takes the menu bar owl out the same way (`init` installed it on a Mac); it is separate, so removing
the service leaves it in place and the other way round.

PRowlet keeps its files in `~/.prowlet` (or in the folder named by `PROWLET_HOME`): `config.toml`, the state
database `state.db`, `prowlet.log` (kept under about 6 MB: past 5 MB its newest megabyte moves to
`prowlet.log.1`) and `clones/`. Neither command above deletes that folder; delete it by hand to
remove everything. The service file is `~/Library/LaunchAgents/dev.prowlet.service.plist`, and `prowlet service
remove` deletes it.

## Start fresh

`prowlet reset` clears PRowlet's history and keeps everything you set up. It moves the state database (`state.db`, and its
`-wal` and `-shm` files when there are any) `prowlet.log` and `prowlet.log.1` (the newest part of the log before its last cut, when there is one) into a new folder, `backups/reset-<local time>/` inside
`~/.prowlet`, with a `manifest.txt` that lists what moved. `config.toml` and its `.bak` files, `clones/`, the GitHub
sign-in (PRowlet stores no token), the window token and your notes (`profile/`) stay where they are. Nothing is deleted: delete the backup folder
by hand when you no longer want the old history. A second reset in the same second gets a folder of its own.

Some of the old state is not history, so it is copied into the new database:

- the pause switch (`prowlet pause`), the approvals switch (`prowlet approvals off`) and the request-changes switch (`prowlet request-changes off`), as you left them; a pause PRowlet
  made itself for a usage limit stays that kind of pause;
- the repository pins, which tell a repository that was deleted and made again from the one PRowlet watched;
- the records of every approval PRowlet posted that may still be on GitHub, so a new commit still takes the approval
  back, as it would have without the reset: an approval that stands, one whose write PRowlet could not confirm, a held
  review whose approval was recorded before the process died, and a review that was in the middle of approving (reset
  first settles it the way the service does on its next start). An approval already taken back or settled is history and
  is not copied.

Everything else (reviews, findings, dismissals, inbox, activity, usage, the queue) starts empty.

The old database is brought up to this PRowlet's schema before it moves (as every command does when it opens it), so the
backup is in the current schema: an older PRowlet cannot open it. Reset stops the background service first, which can take
a few minutes while it finishes a GitHub write; it prints a line before each slow step. Ctrl-C (or a `kill`) before anything has moved
cancels the reset: nothing moves, the service is started again and the command exits with the signal's code. Once the
history starts to move the reset finishes and starts the service before it reports the signal.

```text
$ prowlet reset
This moves PRowlet's history aside. Nothing is deleted.
  moves   state.db, state.db-wal, state.db-shm, prowlet.log, prowlet.log.1
  from    /Users/you/.prowlet
  to      /Users/you/.prowlet/backups/reset-<the time of the reset>/
  stays   config.toml and its .bak files, clones/, the window token and everything else in that folder
  carried over   the pause switch, the approvals switch, the repository pins, and the records that keep each approval PRowlet posted on a pull request still watched
A running background service is stopped for a moment and started again.
Every pull request waiting for you becomes the backlog; none is reviewed until you ask.
Reset? [y/N] y
Reset done. PRowlet starts from a clean history.
  moved to   /Users/you/.prowlet/backups/reset-20261125-210000/  (state.db, prowlet.log, prowlet.log.1)
  deleted    nothing; delete that folder by hand when you no longer want the old history
  kept       config.toml and its .bak files, clones/, the window token, 2 repository pins
  approvals  kept watching 2 approvals PRowlet posted; a new commit still takes each back
  reviews    paused, as before; `prowlet resume` starts them
  approving  off, as before; `prowlet approvals on` turns it on
  requests   requesting changes is off, as before; `prowlet request-changes on` turns it on
  service    The background service was stopped and started again. PRowlet is running; its first check is done.
```

Anything but `y` or `yes` at the question changes nothing. `prowlet reset --yes` asks nothing; without a terminal and
without `--yes` it refuses. The new database is a first run, so every pull request already waiting for you becomes the
backlog and none is reviewed until you run `prowlet review <owner/repo#N>`. If `prowlet start` or `prowlet run --once` is
running in a terminal, reset changes nothing and names its process id. If the old database cannot be read (damaged,
empty, or written by a newer PRowlet) reset still goes ahead, because that is when you need it: the new history starts
paused with approving off, nothing is carried over, no approval is watched, and the output says so. If the background
service does not show life after it is started again, the output says the reset is done and must not be run again.

## License

Apache-2.0, as in the LICENSE file in this package.

The window bundles two fonts, both under the SIL Open Font License 1.1: Inter (copyright The Inter Project Authors) and
JetBrains Mono (copyright The JetBrains Mono Project Authors). The licence text of each is kept beside the fonts in the
package (`dist/window/fonts/`) and named in the NOTICE.
