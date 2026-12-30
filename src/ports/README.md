# src/ports: the impure side of the watcher

The pure core defines what it needs as types ([../core/watch-ports.ts](../core/watch-ports.ts)); these files are the
implementations that touch the machine. The older ports (clock, random, process, atomic state files) are described in
[../README.md](../README.md). The rules the watcher follows are in [../core/README.md](../core/README.md).

```text
 src/core/command-*.ts ──use──► AppPorts ◄─implements── app.ts ──► config.toml, state.db, lockfile.ts, reviewRunner.ts
 src/core/watcher.ts ──uses──► GithubHttp ◄─implements── github-http.ts ──► api.github.com   (GET only)
 (the publish step: a draft, a Comment or, behind every gate, an approval; the head-move pass: a dismissal and a held approval) ──► ApprovalWriter / WithdrawWriter ◄─implements── githubWriter.ts ──► api.github.com   (three review routes)
        │                                                     │ asks for a token
        │                                                     ▼
        │                                  TokenSource ◄── gh-token.ts ──► `gh auth token` (process port)
        ├────────────uses──► WatchStore ◄─implements── watch-store.ts ──► ~/.prowlet/state.db (node:sqlite)
        │                                                     └─ sqlite.ts loads node:sqlite quietly
 watch-runner.ts: pass ─► wait (GitHub's interval, or back-off) ─► pass ...   until told to stop
```

## menubar.ts: the menu bar applet's files

`nodeAppletFiles({ tiles })` is the file side of the macOS menu bar (how it all works: [../core/README.md](../core/README.md),
"The menu bar"). `addResources(bundle)` copies the owl pictures (two per state, at 20 and 40 pixels, taken from the built package's `dist/menubar-tiles`, a folder the build
puts beside `dist/ports`; `src/menubar-tiles` in a test) into `<bundle>/Contents/Resources/tiles` and writes the marker
`written-by-prowlet`; it rejects when the pictures are missing. Every method after it takes the state folder, and works
in its `menubar` folder, whose real path is the only place it will move or delete anything. A link anywhere on the way is
refused, so what it points at is never touched.

- `removeBundle(bundle, stateFolder)` deletes only PRowlet's own app: the path must be `PRowlet.app` directly inside
  `<state folder>/menubar`, a real folder that holds the marker (read again just before the delete). A bundle that is not
  there is not an error.
- `swapIn(stateFolder)` moves `menubar/build/PRowlet.app` (which must hold the marker) to `menubar/PRowlet.app`. The old
  app waits in `menubar/previous/` meanwhile, outside the build folder; when the second move fails the first is undone.
  When that fails too the old app stays in `previous/` and the call rejects with `OldAppKept`, naming it; the next swap puts a
  leftover one back when nothing is in its place. Afterwards `previous/` and `build/` are removed.
- `clearBuild(stateFolder)` deletes `menubar/build`, but only an empty one or one that holds the marker file PRowlet puts
  there first; any other folder at that path is refused and left.
- `lock(stateFolder)` takes `menubar/install.lock` (a file created exclusively, holding the process id) and returns the
  function that releases it, or null while another live process holds it. A lock whose process is gone, or that is
  older than ten minutes, is taken over; the release deletes the file only while it still names this process.

## github-http.ts

`githubHttp({ tokens })` returns the read-only port. It sends `GET` to `https://api.github.com` with
`Authorization: Bearer <token>`, `Accept: application/vnd.github+json`, `X-GitHub-Api-Version: 2022-11-28`, `User-Agent: prowlet`, and `If-None-Match` when given an ETag. There is no
code path for another method. It returns the status, the headers (lower-case names) and the parsed JSON body, `null` for a 304 and `undefined` for a reply that is not JSON. A 401 makes the token source forget
its token. A response is read as it arrives and given up as soon as it passes 8 MiB (the body is cancelled, so it is never held whole). Such a response, or a failure to reach GitHub (within 30 seconds), is a typed error that never
contains the token. A caller may pass an abort signal with a read (the notification sender does, so a stop request abandons a slow read); it ends the request as the 30-second limit does. Each request has its own controller: the caller's signal is chained into it (`core/forwardAbort.ts`) and the 30-second timer ends it, and both are given back when the request ends, on every path, so a signal that lives as long as the service holds no listener from past requests and no timer outlives its request. Redirects are followed by `fetch`, which drops the `Authorization` header when the host changes.

## githubWriter.ts: the review writer

`githubWriter({ tokens })` is the only code that writes to GitHub. `app.ts` builds it in one place, inside `lastLook`
(`core/lastLook.ts`), so every string of every write is cleaned of token shapes and of this computer's facts once more (only a comment on a rooted path refuses a write) and no
caller can hold a writer without that (`tests/lint/writer-calls.test.ts`); what it takes out is written to the history as
a `last_look` line. It is a separate port from `github-http.ts`, which
stays GET only, and it takes a token source of the same kind: `app.approvalWriter()` (the one writer the app hands out, whatever the writer it wraps can do: `createPendingReview`, `createCommentReview`, `createApprovalReview` and `dismissReview`, and nothing else; the window's post action has its own narrow `app.submitWriter(gate)` with `submitPendingReview` only, and the request for changes has its own `app.requestWriter(gate)` with `createChangesReview` only, a third object; no call takes an event from its caller; a submit of an existing pending review is reachable only through `submitWriter`, which the window's Post action alone uses, and the request for changes only through `requestWriter`, which only the publisher may name, so the publish step, the head-move pass and the approval commands, which hold `approvalWriter`'s object, cannot reach it at run time or in the type (`tests/ports/app.test.ts` pins the keys of all three objects, so a call added to one fails there); the publish step and the head-move pass hold the approval writer; each call of `app.approvalWriter(gate)` and `app.requestWriter(gate)` hands out a writer behind that attempt's stop gate: a stop (SIGINT, SIGTERM or SIGHUP) before the attempt's first step makes every call answer `refused_after_stop` without sending, and a stop after it changes nothing) builds it from `app.tokens()`, the one object the read (`app.github()`) uses, so both sign in as the same account (the reminder logic relies on that); `tests/ports/app.test.ts` checks that identity. The token is the owner's, asked of `gh` and held in memory. The
types it implements are in [../core/review-writer-types.ts](../core/review-writer-types.ts). The writer has no policy about when to write: the publish step (`core/publishStep.ts`) calls it for a private draft, on a repository that posts to post a Comment in one request, and, behind every gate (the switch in code is on, but a repository opts in), to approve; no `src/` file outside this one and the type file names `submitReview` or `deletePendingReview`, `createApprovalReview` is named only by the publisher, `core/approvalHolds.ts` and `app.ts`, `createChangesReview` only by the publisher and `app.ts` (the ledger, the head-move pass, the publish step and the draft post may not), `submitPendingReview` and `submitWriter` only by `core/postDraft.ts`, `core/ports.ts` and `app.ts`, `dismissReview` only by `withdraw.ts` and `app.ts` (`tests/lint/writer-calls.test.ts`), the words APPROVE and REQUEST_CHANGES appear only in this file, REQUEST_CHANGES exactly once (`tests/lint/review-event-words.test.ts`).

```text
 caller ──► ReviewWriter ──validate──► one of three requests ──► https://api.github.com (fixed host, no redirects)
              (create, dismiss, delete: the create route serves the draft, the Comment and the approval)
              │  bad input: refused here, nothing sent
              └─ every reply (or none) becomes { ok: true, ... } or { ok: false, kind, message, status? }
```

| Operation | Request | Sends | Result on success |
| --- | --- | --- | --- |
| `createPendingReview` | `POST /repos/{owner}/{name}/pulls/{n}/reviews` | `commit_id`, `body`, `comments` (each `path`, `line`, `side`, `body`, and `start_line` and `start_side` for a range); no `event` | `{ ok: true, reviewId }` |
| `createCommentReview` | the same request | the same fields and the fixed `event: "COMMENT"` (no input can change it); the reply must say `COMMENTED` for the commit sent, else it is a `bad_response` that carries the review's id | `{ ok: true, reviewId }` |
| `createApprovalReview` | the same request | the same fields and the fixed `event: "APPROVE"` (no input can change it); the reply must say `APPROVED` for the commit sent, else it is a `bad_response` that carries the review's id | `{ ok: true, reviewId }` |
| `createChangesReview` | the same request | the same fields and the fixed `event: "REQUEST_CHANGES"` (no input can change it); the text must not be empty, white space or only invisible characters such as a zero-width space (GitHub requires one for this event), refused before sending as `the review text is empty`; the reply must say `CHANGES_REQUESTED` for the commit sent, else it is a `bad_response` that carries the review's id (a standing request may exist) | `{ ok: true, reviewId }` |
| `dismissReview` | `PUT .../reviews/{id}/dismissals` | `message` | `{ ok: true, reviewId, state }` |
| `deletePendingReview` | `DELETE .../reviews/{id}` | nothing | `{ ok: true }` |
| `submitPendingReview` | `POST .../reviews/{id}/events` | the fixed `event: "COMMENT"` (no input can change it) and the commit the review was written on (40 hex digits, not sent: it is what the reply is checked against); the reply must say `COMMENTED` for that review id and that commit (compared in lower case), else `bad_response`; a missing or non-positive id, or a commit that is not 40 hex digits, is refused before sending | `{ ok: true, reviewId }` |

Why a pending review: GitHub's REST documentation says a review created without an `event` is left in the state
`PENDING` (verified in the documentation). That a pending review is visible only to its author is GitHub's behaviour
as its help describes it for the web interface; the REST page does not say it, so it is not yet confirmed here and is to be
confirmed by a live probe before the writer is used for real. PRowlet posts as its owner, so the draft is meant to sit
in their own review box on the pull request, for them to submit. `createPendingReview` checks that GitHub's reply says
`PENDING` and that its `commit_id` is the commit that was sent (compared in lower case; a reply without one counts as a
mismatch); anything else is a `bad_response` that carries the review's id, so the caller knows something was posted: a
pending one can be deleted; one that came back submitted cannot (an `APPROVED` one can be dismissed, a `COMMENTED` one
only edited by hand).
A request for changes exists as one call, `createChangesReview`, and nothing takes an event from its caller (the submit call takes no event; the one that took an event was removed as unused): `REQUEST_CHANGES` is written once in this file, in the `FIXED` table that pairs each event with the state GitHub must answer (one value per call, so a call cannot send one event and expect another's state; the request's entry is passed by that call alone), and a fuzz test over every call and thousands of inputs checks that each event is sent only by the call that fixes it (`COMMENT` by the Comment call and the submit, `APPROVE` by the approval, `REQUEST_CHANGES` by the request, no event by the draft, the dismissal and the delete). The call sits on its own gated object, `app.requestWriter(gate)`, and the lint allows only the publisher to call it. The writer object's name is allowed in the port type and the port that hands it out, in `command-turn.ts` (the one file that builds the publish step's input and so asks for it), in `publishStep.ts` (which only carries it to the publisher, never names the call) and in the publisher (which receives it); the lint cannot see the writer carried under another name, so a change that hands it on is reviewed for that. Whether to dismiss is the
caller's call; `dismissReview` and `deletePendingReview` act on the id they are given and GitHub refuses a delete of a
submitted review.

Worked example: `createPendingReview({ repo: 'octo/hello-world', number: 12, commitId: <40 hex>, body: 'Looks fine.',
comments: [{ path: 'src/a.ts', line: 20, side: 'RIGHT', body: 'Why?', startLine: 15 }] })` sends
`POST https://api.github.com/repos/octo/hello-world/pulls/12/reviews` with `Authorization: Bearer <token>`,
`Accept: application/vnd.github+json`, `X-GitHub-Api-Version: 2022-11-28`, `User-Agent: prowlet` and the JSON body
`{"commit_id":"<40 hex>","body":"Looks fine.","comments":[{"path":"src/a.ts","line":20,"side":"RIGHT","body":"Why?","start_line":15,"start_side":"RIGHT"}]}`.

Every URL is built from checked parts: the repository must pass the repository-name rules (`owner/name`, exactly one
slash), numbers and review ids must be positive safe whole numbers, a comment `line` and `startLine` at most 10,000,000, a commit id is 40 hex digits (sent in lower case),
a comment needs a path (no NUL), a positive `line`, `side` of `LEFT` or `RIGHT`, text, and a `startLine` below its
`line` when it is a range; review and comment text is capped at 65,536 characters, and a review carries at most 100 comments. The host is fixed. The request has a
30-second timeout, `redirect: 'manual'` (a redirect is never followed), and a reply over 1 MiB is refused: a
`Content-Length` above the cap is refused without reading, otherwise reading stops at the cap. The token
comes from the token source for each request, goes only into the `Authorization` header, and is never in a URL, a log,
a sentence or a result; a 401 makes the token source forget it. No operation throws: input that is not the expected
shape (a null request, a comment that is not an object, a repository that is not a string) is refused as `bad_request`,
and anything unexpected thrown inside an operation, a getter that throws on the input for example, becomes the
`internal` failure. `retryAfterMs` comes from `Retry-After` (whole seconds, or an HTTP date), else from
`X-RateLimit-Reset`, else 60 seconds; an empty or unreadable `Retry-After` is never taken as 0, and a wait longer than one hour is cut to one hour (3,600,000 ms), whichever header it came from.

What a caller sees when it fails (`kind`, then the sentence exactly; GitHub's own message text is read only to tell the
three 422 cases of a create apart and is never repeated):

| kind | When | Sentence |
| --- | --- | --- |
| `bad_request` | input refused, nothing sent | `the review request was not sent: <reason>`, the reason one of: `the request is not an object`, `the repository is not written owner/name`, `the pull request number is not a positive whole number`, `the review id is not a positive whole number`, `the commit id is not 40 hex digits`, `the review text is empty` (a request for changes only), `the review text is too long`, `the comments are not a list`, `there are more than 100 comments`, `a comment is not an object`, `a comment has no usable file path`, `a comment line is not a whole number from 1 to 10000000`, `a comment side is not LEFT or RIGHT`, `a comment is empty or too long`, `a comment start line is not a whole number from 1 to 10000000 below its line`, `a comment start side is not LEFT or RIGHT`, `a comment gives a start side without a start line`, `the dismissal message is empty or too long` |
| `token_unavailable` | the token source threw | `the GitHub token could not be had; run `gh auth login`` |
| `auth` | 401 | `GitHub did not accept the token (401); run `gh auth login`` |
| `forbidden` | 403 that is not a rate limit | `GitHub refused the request (403): the token may not review in this repository` |
| `rate_limited` | 429, or 403 with `Retry-After` or `X-RateLimit-Remaining: 0`; `retryAfterMs` when GitHub said how long | `GitHub is limiting requests; try again later` |
| `not_found` | 404 | `GitHub could not find the pull request or the review (404)` |
| `pending_review_exists` | create, 422: this account already has a pending review on the pull request | `a pending review by this account already exists on the pull request` |
| `line_not_in_diff` | create, 422: a comment line (or the start of a range) is not in the diff | `a comment is on a line that is not part of the pull request diff` |
| `commit_not_in_pull_request` | create, 422: the commit is not one of the pull request's | `the commit is not part of the pull request` |
| `rejected` | any other 422 or other 4xx, except 408, 409, 423, 425 and 499 | `GitHub rejected the request (<status>)`, with the status number |
| `server` | 5xx, and 408, 409, 423, 425 and 499 (a timeout, a conflict, a lock: the write may have been made, so it is never read as a refusal) | `GitHub had a problem; try again later` |
| `network` | the request failed or timed out | `could not reach GitHub; will try again` |
| `bad_response` | a redirect, an over-large reply, or a reply without a review id and state (or a created review that is not `PENDING`, or whose `commit_id` is not the one sent) | `GitHub sent a reply that was not what was expected` |
| `refused_after_stop` | not from GitHub: the stop gate (`core/stopGate.ts`, in front of the writer `app.approvalWriter` hands out) refused the call because a stop was asked for before the publish attempt's first step; nothing was sent | `PRowlet was asked to stop, so nothing was sent to GitHub` |
| `internal` | something unexpected was thrown inside an operation | `the review writer hit an unexpected error; check the pull request for a review` |

The three 422 wordings that tell `pending_review_exists`, `line_not_in_diff` and `commit_not_in_pull_request` apart
are not published by GitHub and are unverified until a live probe of GitHub's 422 responses has been run. An unmatched wording falls to `rejected (422)`, so a
wrong guess makes the failure less specific. The 65,536-character cap is also unverified.

Assumed from GitHub's documentation, not proved against GitHub (no live test of a request for changes has been run): that a
create with `event: "REQUEST_CHANGES"` and a non-empty `body` answers state `CHANGES_REQUESTED` with the commit sent; that a
later approval by the same account replaces a request and a later Comment leaves it standing; that a request on one's own
pull request is refused with a 422 (the wording is unknown, so it falls to `rejected`); and that dismissing a review on a
branch that restricts who may dismiss is refused to everyone not on that list (the status and text of that refusal are not
known; any 403 or 422 on a dismissal is reported as a failed take-back). Also unknown: whether submitting a request removes the
owner from the requested reviewers, whether a push alters a standing request, and whether a closed or merged pull request
accepts a dismissal. The code does not rely on any of these being a particular way beyond the answer check above.

What it never does: send `REQUEST_CHANGES` from any call but `createChangesReview`, or an event that its input names, create a review with an `event` its call did not fix, post a comment outside a review, resolve a
thread, touch a notification, merge, or send any other request; talk to any host but `api.github.com`; follow a
redirect; read anything (no GET: reading reviews stays on `github-http.ts`); decide whether a write should happen.
`tests/lint/github-read-only.test.ts` does not try to recognise a write by how it is spelled. It pins the
capabilities a write needs, for every `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs` and `.cjs` file under `src`
(comments ignored, and text inside single- and double-quoted strings, and inside template literals without `${}`,
ignored when looking for `fetch`):

- A file may use `fetch` (called, passed on or aliased), `new Request(`, import `node:http`, `node:https`, `node:http2`,
  `node:net`, `node:tls`, `node:dgram` or one of these packages: `undici`, `axios`, `node-fetch`, `cross-fetch`,
  `isomorphic-fetch`, `got`, `ky`, `superagent`, `needle`, `request`, `requests`, `phin`, `bent`, `ws`, `octokit`,
  `@octokit/*`, or import `node:child_process`, only if
  it is in the allow-list below, and only for the capability listed. The computed map of file to capabilities must
  equal the allow-list exactly.
- The program `gh` may be named (quoted, as a quoted path ending in `/gh`, or at the start of a shell string) only on
  the lines listed below. Programs other than `gh`, and the arguments passed to any program, are not checked: any file
  may start any program through the process port, so `processes.run('git', [..., 'push'])`, `curl -X POST`, `ssh`,
  `node -e`, or `sh -c 'cd x && gh pr merge 1'` (`gh` not at the start of the string) pass this test. `git` runs in a
  clone with a credential helper that holds the pinned account's token for the command, so a `git push` added there
  would be a real write with their rights. No code in `src` passes `push` to git today; that was checked by hand, not by
  this test. The fix, not built yet: an allow-list of the program names passed to `processes.run` and `programs.find`.
- `github-http.ts` may name a `method` only as `method: 'GET',` and has no `body:` key.
- `githubWriter.ts` has exactly the three review routes (create, dismiss, remove) in its `ROUTES` table (compared whole, whitespace and trailing
  commas ignored); outside the table it names no `method` (except the line that passes the table's method on and the
  type that carries it) and no endpoint path.
- `notifyWebhook.ts` has exactly one `method` line, `method: 'POST',`.
- `GithubHttp` (the read port in `core/watch-ports.ts`) has the one method `get`.

| File | Allowed | Why |
| --- | --- | --- |
| `ports/github-http.ts` | `fetch` | the read-only GitHub client, GET only |
| `ports/githubWriter.ts` | `fetch` | the review writer's four routes |
| `ports/notifyWebhook.ts` | `fetch` | the notifier's one POST, to the owner's own address, never to GitHub |
| `ports/process.ts` | `child_process` | the one place programs are started; ESLint forbids it everywhere else |
| `ports/gh-token.ts` | `gh` on its one `auth token` line, with its whole argument list written out (`--user=<login>`) | asks the owner's `gh` for the sign-in token |
| `ports/repoAccess.ts` | `gh` on a `programs.find('gh', ...)` line | finds `gh` to build git's credential helper for a clone and a fetch (a read of the sign-in) |

Every write shape and every honest line in the test file is a regression sample: each write sample must fail in an
ordinary file and each honest line must pass.

Its limits: it reads text. A new file that legitimately needs the network, a process module or `gh` must be added to the
allow-list on purpose, which is the point: the change then gets a human look. It cannot see a program name or an
address built at run time (`'g' + 'h'`, a name read from the environment), a module loaded under a name it does not
know, or code outside `src`. A write added inside an allowed file is caught only by the route-table, method and
body checks above. A reviewer should still read any change that touches a request.

The package list is a deny-list: a package not on it (`graphql-request`, `ofetch`, `@actions/github`, `simple-git`,
`execa`, among others) is not seen. `src/core` cannot import any package (ESLint allows only relative imports there), so
this applies to `src/ports` and `src/index.ts`. `package.json` has no runtime `dependencies` today; adding one is the
moment to check what it can reach. The fix, not built yet: assert that `dependencies` stays empty.

It fails some honest lines; rephrase the line rather than widen the allow-list. These are: the word `fetch` in a
template literal with `${}` or in a regular-expression literal, or `fetch` as a property, method or destructured name
(the failure says `capability fetch` without the line); and a string that is exactly `gh`, starts with `gh `
(`'gh is not installed'`), or ends in `/gh` (`'https://github.com/cli/gh'`). A `' // '` inside a string hides the rest
of its line.

`tests/ports/githubWriter.test.ts` runs the writer against a fake `fetch` with synthetic replies: the statuses and
fields follow GitHub's REST documentation, the 422 message texts are guesses.

## gh-token.ts

`app.ts` builds `ghTokenSource` once per app and exposes it as `app.tokens()`; `app.github()` and the review writer (`app.approvalWriter()`) read and write with that same instance, and a test in `tests/ports/app.test.ts` proves it. `ghTokenSource` runs `gh auth token --hostname github.com --user=<login>` for the pinned login through the process port (an argument vector, no shell)
with only `PATH`, `HOME`, `GH_CONFIG_DIR` and `XDG_CONFIG_HOME` passed on (never `GH_TOKEN` or `GITHUB_TOKEN`), and keeps the token in
memory for ten minutes (invalidated after a 401, so a fresh `gh auth login` is picked up). It is never written to a
file or the database, never logged, and never in an error: if `gh` echoes the token on stderr it is cut out of the
message. `GH_HOST` is never passed on and the host is named in the arguments, so the token of an Enterprise host that
`gh` is pointed at can never be sent to api.github.com. A token must be printable ASCII with no space, so it cannot end a header line.

**The pinned account.** `config.toml`'s `[github] account` reaches the token source through `app.pinAccount(login)`, which
every stateful command calls each time it reads the settings (and `start` again when they change). The ask is always
`gh auth token --hostname github.com --user=<login>` (the login is one argument, so it can never be read as a flag; it passed the one login rule first: 1 to 39 letters, digits, `-` or `_`, never first `-`). There is no
unpinned ask: until `pinAccount` has been called the source gives no token and starts no `gh`; it fails with the sentence
"config.toml does not say which GitHub account PRowlet acts as: run `prowlet init`" (reported as
`account_unavailable`). The cached token remembers which account it was asked for, so a changed pin drops it at once, and a
read still in flight for the old pin is never reused for the new one. `app.forgetToken()` drops the cached token without
changing the pin: the watcher calls it when `/user` answers as another account, so the next pass asks `gh` again.

`GH_TOKEN` and `GITHUB_TOKEN` are left out of `gh`'s environment altogether. Measured with `gh` 2.106.1: `gh auth token`
without `--user` answers with `GH_TOKEN` when it is set, while with `--user` it ignores both variables and returns the
stored login's token. Leaving them out guards other `gh` versions that might not. The clone helper (see "Signing git in")
never sees them either, because git is not given them.

```text
 config.toml [github] account ─► pinAccount(login) ─► ghTokenSource ─► gh auth token ... --user=<login>
                                                          │ token (memory only, 10 min)
                                       app.github() ◄─────┴─────► app.approvalWriter()   (one account for both)
```

What an ask that fails becomes (a `TokenUnavailableError` with `account` set, so the watcher reports it as
`account_unavailable`). The sentence is fixed text plus the pinned login; `gh`'s own words are never repeated and the
token is never in it:

| `gh` did | Sentence |
| --- | --- |
| exited non-zero (no sign-in for that account, or any other refusal) | ``` `gh` has no sign-in for @<login>, the account PRowlet acts as; run `gh auth login` and sign in as that account ``` |
| exited non-zero and complained of an unknown flag (`gh` too old for `--user`) | ``` the GitHub CLI (`gh`) is too old to pick an account (`gh auth token` has no `--user`); upgrade it, then run `prowlet doctor` ``` |
| exited 0 and printed no token | ``` `gh` gave no token for @<login>, the account PRowlet acts as; run `gh auth login` and sign in as that account ``` |

Not found, could not start, took too long, and printed-something-that-is-not-a-token keep their existing sentences.

## watch-store.ts and sqlite.ts: the state database

`openWatchStore(path)`; the default path is `state.db` inside the state folder (`stateFolder` in `app.ts`: `~/.prowlet`, or `$PROWLET_HOME`); tests pass `:memory:` or
a temporary folder. The folder is created 0700 and the file 0600 before SQLite opens it, so its `-wal` and `-shm`
companions have the same owner-only mode. `busy_timeout = 5000` is set first, then `journal_mode = WAL`, so a second PRowlet opening the file at the same moment waits up to 5 s instead of failing with "database is locked".

`openWatchStateReadOnly(path)` (used by `doctor`) opens an existing file read-only and gives `getState()`, `listJobs(states)`, `listStandingChangeRequests()` (the live request rows, none when the file predates the ledger), `listUsage(since)` (the recorded passes, none when the file predates the table), `listOwnSkips(since)` (the repositories where a pull request of the owner's own was left alone since then, at most 1,000) and `close()`: no migration, no mode change. A schema newer than this build knows is refused with a `StoreError` whose code is `newer-schema`; SQLite refusing the file (not a database, corrupt) carries `sqlite-<number>`; a file that opens but whose tables are missing or damaged (an empty file) fails at the first read with a `StoreError` that has no code. `doctor` turns each of these into one fixed sentence and never prints SQLite's text.

Migrations are numbered, run together in one write transaction, and the number done is the file's `PRAGMA user_version`,
which is read again after the write lock is taken: a second process opening the same older file at the same moment finds
the work done and does not fail with `duplicate column name`. A
database from an earlier version is upgraded in place when it is opened; its rows keep their meaning (a version 1
pending row was listed by the first-start search). Version 2 added the pending-check columns, the claim counters and
the `dropped` job state (SQLite cannot change a CHECK, so the migration rebuilds the `jobs` table and copies its rows,
ids included). Version 3 added `review_days`. Version 4 added `jobs.findings`, `jobs.promoted` and the `events` table. Version 5 added `jobs.last_failed_at` and `jobs.dry`. Version 6 added `jobs.gave_back`. Version 7 added the `notifications` table. Version 8 added the outcome columns on `jobs`. Version 9 added the `repo_pins` table. Version 10 added `jobs.rereview`. Version 11 added the `pass_usage` table. Version 12 added the `posted` kind, for notifications and for a job's outcome (SQLite cannot widen a CHECK: the migration rebuilds the `notifications` table with the same columns and rows and its id counter, and replaces the `outcome` column of `jobs` and its index, keeping every value). Version 13 added the `approval_log` and `approval_holds` tables and `jobs.approval_settled_at` (the approval path). Version 14 added the `review_records`, `chat_turns` and `pull_retention` tables (the record kept of a finished review; below). Version 15 added `approval_holds.unread` (the held review left required files unread, so the head-move pass checks `approve_requires_full_read` again before it approves; existing holds default to 0). Version 16 added `jobs.asked` (how many times the owner asked for the head to be reviewed again; it goes into the marker of the Comment that review posts; older rows read 0). Version 17 added the indexes `notifications_by_pull` and `events_by_pull` on `(repo, number, id)`, so one pull request's own rows are read without walking the table. Version 18 added `jobs.owner_requested` (the owner was a requested reviewer when the job was queued, or asked for the review; a re-review job carries it from the job it follows; the migration sets it to 1 on every row that is not a re-review, or was asked for again, because those passed the requested-reviewer gate before they were saved, and leaves the other re-review rows at 0), `jobs.request_spent` (the review the job follows was posted or approved, which took the owner off the requested reviewers, or the owner asked for the head directly; only then does `owner_requested` stand in for being on the list when a follow-up publishes; older rows read 0) and the `head_seen` table (one row per pull request: `repo`, `number`, `head_sha`, `first_seen_at`, `last_read_at`; `noteHeadSeen` returns the first-seen time of the head and records the read, and a different head replaces the row's head and first-seen time; the quiet period before a follow-up is measured from it, and the head-move pass reads the pull request read longest ago first). Version 19 added the `dismissed_findings` table (the findings the owner dismissed; below). Version 20 added `jobs.entered_backlog` (1 for a job that entered as backlog, kept after the owner promotes it; the migration marks the jobs in the backlog), `jobs.revived_at` (when a dry-run job was queued again for a live run; null otherwise) and three indexes the window's Home reads by time (`jobs (created_at, id)`, `jobs (state, updated_at, id)`, `notifications (created_at, id)`). Version 21 added `head_seen.pull_state` (`open`, `closed` or `merged`, what the head-move pass read; null until a read stores one) and `head_seen.state_at` (when), which the window's "Now" column reads through `pullSince`; rows from before keep null. Version 22 added the unique index `chat_turns_one_pending` (below); a file at 21 gains it with every row kept. Version 23 added the `memory_use` table (`note_id` primary key, `last_used_at`, `times_shown`: when each of the owner's notes was last given to a review and to how many; `markNotesShown` writes it, in one transaction, and `listNoteUse` reads it, as does the read-only reader, which answers an empty list for a file from before version 23). Version 24 added `memory_use.times_set_aside` (how many findings each note has set aside; `markNotesSetAside` counts them, and a file at 23 reads as zero for every note). Version 25 added `chat_turns.notes` (below); a file at 24 gains the column and every row reads as having no notes. Version 26 added the `change_requests` table (the request ledger; below) and nothing else: a file at 25 gains an empty table and every other table, index and row stays exactly as it was. Version 27 rebuilt `review_records` with the wider `posted_kind` check (a request for changes). Version 28 added `change_requests.fixed_keys` (the findings of a request already answered fixed, below), `own_dismissal` and `dismissed_by_owner` (a request the owner dismissed by hand, below); a file at 27 gains the columns and every row reads as none. Version 29 added `approval_holds.minors` (the review's verdict as JSON text, set only on a hold that waits for running checks and approves with comments; a file at 28 gains the column and every existing hold reads as having none). Version 30 added the `kept_passes` table (below) and nothing else: a file at 29 gains an empty table and every other table, index and row stays as it was. A database at version 30 is refused by an older PRowlet ("from a newer PRowlet; update PRowlet").
Version 27 rebuilt `review_records` with one wider CHECK, `posted_kind` also accepting `changes_requested` (a CHECK cannot be widened in place): the table is made again with the same columns, every row copied across and its index made again, and nothing else changes. A database at version 27 is refused by an older PRowlet.
The tables after version 27:

```text
kv         key, value (JSON)            the watcher's small values, one key per field of the watcher's state, listed
                                        below (times are milliseconds since 1970, except the ISO cursors)
pr_checks  repo, number  (primary key)  what is known about each pull request: verdict accepted|skipped|pending
                                        (pending = found, not yet read: the durable list of candidates), the skip
                                        reason and detail (GitHub's words for a refusal), fingerprint (what the
                                        decision depended on), seen_updated_at (the search hit's time), baseline
                                        (backlog, sticky), listed (by the first search), request_at (when GitHub dated
                                        the request), event_at (the newest notification seen), source
                                        notification|search, read_attempts (failed reads
                                        while pending; restarts when the row is re-opened), first_seen_at, checked_at
jobs       id, repo, number, head_sha,  one review to do: base_sha, base_ref, title, author, via user|team|both,
           UNIQUE(repo, number,         state queued|backlog|reviewing|done|failed|superseded|dropped,
           head_sha)                    source notification|search, attempts (failed claims), failure (why it was
                                        given up on, or why a refusal dropped it; `engine:<kind>` when a review
                                        failed), findings (how many a finished review kept; null otherwise),
                                        promoted (the owner asked for it: `prowlet review`; a moved head's new job
                                        stays queued instead of going to the backlog), last_failed_at (when it last failed or the circuit
                                        breaker gave it back; null if never), dry (the review that finished it was a
                                        dry run, so it is never published as it is: a live start puts it back
                                        in the queue to be reviewed again), gave_back (times in a row the
                                        circuit breaker gave it back; cleared by a finished review or by
                                        `prowlet review`), rereview (1 for a job the head-move pass queued: the
                                        claim-time gate lets it past `not_requested` and `teams_unreadable` only;
                                        an older file reads 0), asked (times the owner asked for this head to be
                                        reviewed again by `prowlet review`; 0 for none), owner_requested (1 when the owner's request stands behind the job; 0 for one the watcher or the head-move pass queues for the owner's own pull request, which nobody can ask them to review), request_spent (1 when the review this job follows took the owner off the requested reviewers, or the owner asked for the head directly; both below, version 18), created_at, updated_at; and the outcome columns
                                        below (all null until a finished review records one)
events     id, at, kind, repo,          the history `prowlet log` shows: a kind, the pull request when there is one, and a
           number, head_sha, detail     fixed sentence (never text from a pull request or from the model); only the
                                        newest `history_rows_kept` rows are kept (20,000 until set; 0 keeps every row): a row past that is removed as a new one is added, and by the retention sweep
notifications id, job_id, kind,       the notification outbox, one row per item the owner is to be told about (the wiring is in
           repo, number, head_sha,    ../NOTIFIER.md): kind draft_ready|needs_you|no_findings|posted|approved|failed|reminder,
           title, summary, counts     the pull request (null for a condition), title and one-line summary (fixed text or
           (JSON), review_id,         the pull request's title), counts, review_id (digits; the pending review),
           condition, episode,        condition breaker|usage_limit (PRowlet itself needs the owner), episode (unique:
           dry, created_at,           a condition is raised once per episode), dry (recorded, never sent), created_at,
           notified_at, attempts,     notified_at (sent, or given up on, or nothing to send to; null while it waits; the last two are also marked reminded, so no reminder is read for them),
           retry_at,                  attempts and retry_at (failed sends), last_touched_at, reminded, reminder_of (the
           last_touched_at,           item a `reminder` row is about), touch_retry_at (when the touched check looks next: the retry after a failed read of GitHub, or the sweep's next look);
           reminded, reminder_of,     written in the transaction of the outcome that caused it
           touch_retry_at             (`finish`, `releaseClaim`, `abandonClaim` take the row); the newest `notifications_kept` rows are
                                      kept (5,000 until set; 0 keeps every row), removing only handled ones; the retention sweep also trims them
review_days day (primary key, local      how many reviews were started on that local day, for the daily cap; a review
           `YYYY-MM-DD`), started        a usage limit cut short is taken back off; one small row a day; the retention sweep removes the rows older than 35 days
repo_pins  repo (primary key),           the GitHub id of each watched repository, pinned the first time it is read
           repository_id, pinned_at      and never overwritten (below)
pass_usage id, job_id, attempt, pass,    what each claude run of a review attempt used: attempt counts every attempt at
           at, outcome done|failed|     the job from 1, failed and stopped ones included; the four token counts,
           stopped, repo, number,       cost_usd (what claude reports at API prices), turns, duration_ms and
           input_tokens, output_tokens, api_duration_ms are null when claude did not say; models is JSON, one entry per
           cache_read_tokens,           model. UNIQUE (job_id, attempt, pass); never pruned (a review adds about five rows)
           cache_write_tokens,
           cost_usd, turns, duration_ms,
           api_duration_ms, models
approval_log  repo, number, head_sha     the record written before an approval is posted; (repo, number, head_sha) is the
              (primary key), logged_at   primary key, so a head is never approved twice (below)
approval_holds job_id (primary key), kind a posted Comment whose approval the pull request's state alone, or another reviewer's request for changes, held back (held), or an
              held|unconfirmed, repo,    approval whose write was not confirmed (unconfirmed); open while settled_at is null,
              number, head_sha,          due when next_check_at has come (below)
              base_ref, repository_id,
              held_at, next_check_at,
              settled_at
change_requests id (primary key), job_id, repo, number, head_sha, repository_id, state, review_id, logged_at,
              standing_at, settled_at, settled_why, refused_at, next_check_at, finding_keys, fixed_keys,
              own_dismissal, dismissed_by_owner
                                        a request for changes of PRowlet's own, from the moment before it is posted until it is taken back (below)
review_records job_id (primary key),     what PRowlet kept of one finished review (below)
              repo, number, head_sha, base_sha, gate, reasons, findings_text, findings, draft_text, coverage,
              lenses, posted_kind, review_id, model, cost_usd, cost_partial, the four token counts, created_at
chat_turns    id, repo, number, head_sha, state, cancel_requested, stage, question, answer, ...
                                        one row per question asked about a pull request; `prowlet ask` writes it and the service's chat worker answers it (below)
pull_retention repo, number (primary key), closed_at, checked_at
                                        one row per pull request that has a record or a question (below)
head_seen  repo, number (primary key),   one row per pull request, never removed: the head PRowlet last saw and when it
           head_sha, first_seen_at,      first saw it (the quiet period before a follow-up is measured from it; a
           last_read_at, pull_state,     different head replaces head and time), what the pass read the pull request to
           state_at                      be (open, closed or merged) and when, and when the head-move pass last tried
                                         to read the pull request, whether or not the read worked (it tries the one
                                         tried longest ago first). `repo` is stored lower-cased and the empty head
                                         marks a pull request tried but never read; `noteRead` stamps the attempt,
                                         `noteHeadSeen` the head and the state (a call without a state leaves it);
                                         `pullSince` reads the row, the newest 20 jobs and the list row's own job for the window's "Now" column
dismissed_findings
           id, repo, number,             one row per dismissal of one finding of one pull request, nothing deleted:
           fingerprint, title, reason,   the finding's fingerprint (path, category and normalised title), its title as
           severity, security, head_sha, shown, the owner's reason (cleaned, at most 300 characters), what was
           dismissed_at, revoked_at      dismissed (its severity, whether it was a security finding, and the head of the
                                         review record it was made at) and the time; an undo sets revoked_at. A unique
                                         index allows one live (revoked_at NULL) row per finding of a pull request, so
                                         asking twice is one dismissal
memory_use note_id (primary key),        one row per note of the owner's that was ever given to a review: the time of
           last_used_at, times_shown,    the latest one and how many reviews; `markNotesShown(ids, now)` upserts, `listNoteUse()` reads;
           times_set_aside               how many findings the note set aside, counted by `markNotesSetAside`
```

### Dismissed findings (version 19)

`dismissFinding({ repo, number, fingerprint, title, reason, severity, security, headSha, now })` answers `dismissed` for the
first live dismissal of a finding and `already` when one is live (nothing is written the second time); a non-positive
number, a negative time, an empty fingerprint, reason or head, a severity that is not one of the four, or a `security`
that is not a boolean throws a `StoreError`. The severity and the flag are what a later finding with that fingerprint is
compared against: the dismissal reaches it only when it is not rated higher and not a security finding the dismissed one
was not. `revokeDismissal(repo, number, fingerprint, now)` sets `revoked_at`
on the live row and answers whether there was one; the row stays, and the finding can be dismissed again as a new row. A row
whose stored severity is not one of the four (a value a later version wrote) reads as `nit`, the narrowest reach, so the
dismissal fails closed.
`listDismissals(repo, number)` returns every row of the pull request, revoked ones included, newest first. A finding of
another pull request, or of another repository, never matches. The rows are read by the next review of the pull request
(which leaves a dismissed finding the dismissal reaches out of what it carries and does not let it hold the approval), by `prowlet findings`,
the terminal UI and `GET /api/pull/...`; the how is in [../core/README.md](../core/README.md#prowlet-findings-dismiss-finding-and-undismiss-finding-command-findingsts-findingdismissalsts).

### The review record, the questions and retention (version 14)

When a review finishes, PRowlet keeps a record of it so that questions about the review can be answered later from what
PRowlet found, not from a fresh guess. Only text PRowlet has cleaned is stored: every text goes through `stripHidden`,
then `redactSecrets`, then `redactHomePaths` (`cleanForRecord` in `core/keptReview.ts`) before it reaches the store,
whatever cleaning it had earlier. The `coverage` JSON also carries `redactionKinds` (the count of values replaced by marker kind, never the values; absent on a record made before kinds were kept, which reads as kinds unknown; no column was added), and `foldDuplicates` (the `fold_duplicates` setting the review was written with; absent on an older record). A finding in the `findings` JSON may carry `dismissed: true` (the owner had dismissed it, so the review did not list it) and `diagram` (its diagram, never Markdown-escaped; the text ends with it). The store takes the record as it is given and checks only its numbers, commits and gate.

```text
 review finishes ok ─► publishStep ─► finish (job state, outcome, notification: one transaction)
                                         │ closed
                                         ▼
                       saveReviewRecord (one transaction)
                         INSERT review_records            a second record for the same job throws, writing nothing
                                          (a job reviewed again, asked > 0 or rereview = 1, replaces its record)
                         INSERT OR IGNORE pull_retention  closed_at and checked_at stay empty
```

One more record is replaced: the one kept before a request for changes is sent (`coverage.requestIntent`, `posted_kind`
`nothing`), by the finished review's. If that never comes, `recordChangeRequest` or `adoptLostChangeRequest` sets its
`posted_kind` to `changes_requested` and its `review_id`, in the ledger write's transaction.

`review_records` has one row per reviewed job, keyed by `job_id` (so one head, one review, one record) and indexed by
`(repo, number, created_at, job_id)`:

| Column | Holds |
| --- | --- |
| `repo`, `number` | the pull request, `owner/name` in lower case |
| `head_sha`, `base_sha` | the commit the panel read, and the base commit its diff was taken against (40 hex digits each) |
| `gate`, `reasons` | the panel's `PASS`, `REVISE` or `STOP`, and the closed list of reasons for it (JSON list of text) |
| `findings_text` | the findings as readable cleaned text, one block each: `[severity] file:line`, then title and explanation; a finding the verifier refuted is marked |
| `findings` | the same findings as JSON: `id`, `severity`, `category`, `file`, `line`, `endLine`, `text`, `kept` (false for a refuted one), `lens`, `verdict`, and when present `claim` (`true`: the finding said the change does not do what the pull request claims; the next review reads it so a carried finding keeps counting as intent when it is a major or a blocker, and as a minor when it is a minor; a record without it reads as not a claim), `lowered` (`true`: the finding was corrected down to a nit; the next review carries it when `lowered_holds_approval` makes it hold), `group` (the id of the overlapping-lines group it belongs to) and `sameAs` (the id of the finding the cross-examiner said it repeats) |
| `draft_text` | the review body PRowlet sent to GitHub (a draft, a Comment or an approval), cleaned again; null when it wrote none |
| `coverage` | JSON: `readInFull` (files a Read opened with every changed hunk inside it), `diffOnly` (read in part or not opened), `deleted`, `binary` |
| `lenses` | JSON: each lens, whether it ran, how many findings it reported, or why it did not run |
| `posted_kind`, `review_id` | what PRowlet did with it: `comment`, `approval`, `changes_requested` (a request for changes; version 27), `draft` or `nothing`, and the GitHub review's id when one was written (a needs-you outcome counts as a draft only when a private draft was left) |
| `model`, `cost_usd`, `cost_partial`, `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_write_tokens` | what `claude` reported for the review's passes (models joined with a comma); each figure is null when no pass reported it, and the cost is never filled in from the panel's own budget share. `cost_partial` is 1 when some pass reported no cost or only part of its figures, so the sum is partial (`prowlet usage` marks the same sum with `*`) |
| `created_at` | when the review finished, milliseconds |

`getLatestReviewRecord(repo, number)` returns the newest record (by `created_at`, then job id) or null;
`listReviewRecords(repo, number)` returns them all, newest first. A JSON column that does not parse as the expected shape
is read as empty, so one damaged row never stops a read; a record whose `findings` column is damaged also carries `findingsUnreadable: true`, so a caller that must tell "no findings" from "findings lost" (a held approval's note check) can. A dry run keeps no record, and neither does a review that failed
or was stopped.

`chat_turns` holds one row per question asked about a pull request: `id`, `repo`, `number`, `head_sha` (the head the
answer is about), `state` (`asked`, `running`, `answered`, `failed` or `cancelled`), `cancel_requested` (1 when a cancel
arrived while running), `stage` (`gathering`, `reading` or `writing`), `question`, `answer`, `sources` (JSON),
`cannot_tell`, `failure`, `model`, `cost_usd`, the four token counts, `duration_ms`, `redactions`, `notes` (version 25: JSON
text of a closed list of note kinds with their numbers, `[{"kind":"sources_dropped","count":2},{"kind":"no_source"}]`,
never free text; the kinds are `sources_dropped`, `no_source`, `answer_cut`, `left_out` and `limit_lifts` with the instant
a usage limit lifts; null when there are none, and for every row from before version 25), `asked_at`,
`answered_at` and `asked_from` (`window`, `terminal` or `command`). It is indexed by `(repo, number, id)` and by
`(state, id)`, the second for a worker that looks for the oldest `asked` row.

### Chat turns (versions 22 and 24)

A turn is a chat question about a pull request and its answer. "Ask" in this section is that question; it has nothing to
do with the owner asking for a review again (`jobs.asked`, `prowlet review`). The store methods below are all that
reads or writes `chat_turns`. `prowlet ask` calls `enqueueTurn`, `listTurns` and `requestTurnCancel`; the service's chat
worker (`core/askWorker.ts`) calls `failStaleTurns` once at its start and then `claimNextTurn`, `setTurnStage`,
`turnCancelRequested` and `finishTurn`; `status` and `usage` call `listAskUsage`. The window does not ask yet.

```text
          enqueueTurn ──► asked ──claimNextTurn──► running ──finishTurn──► answered | failed | cancelled
                            │                         │  ▲
        requestTurnCancel ──┤ cancelled               │  └── setTurnStage: gathering, reading, writing
                            │                         └─ requestTurnCancel sets cancel_requested: whatever the worker
                            │                            then finishes with, the turn ends `cancelled`
        failStaleTurns ─────┴─ asked past the timeout ─► failed `expired`
        failStaleTurns ───────────── running ──────────► `cancelled` when flagged, else failed `restart`
```

One index keeps the rule that a pull request has at most one pending turn, so two processes can never both queue one:

```text
CREATE UNIQUE INDEX chat_turns_one_pending ON chat_turns (repo, number) WHERE state IN ('asked', 'running')
```

| Method | What it does |
| --- | --- |
| `enqueueTurn(turn)` | One transaction: makes the pull request's `pull_retention` row when it has none, then one `INSERT` of an `asked` turn. Returns the new id. When the index refuses the insert (a turn is already `asked` or `running` for that pull request) it returns `null` and stores nothing, not even the retention row. Any other database error is thrown. |
| `enqueueTurnWithin(turn, { max, since })` | `enqueueTurn` under a daily limit: in the same transaction it first counts the turns asked at `since` or later (any pull request, any state) and returns `'day_full'`, storing nothing, when there are already `max`. A `max` that is not a positive whole number is a `StoreError`. |
| `claimNextTurn()` | A plain read first: `null` at once when no turn is `asked`, so the worker's look every two seconds takes no write lock and never waits on another process that holds one. Otherwise one transaction: the oldest `asked` turn (lowest id) becomes `running` at stage `gathering` and is returned. |
| `setTurnStage(id, stage)` | Updates the stage only `WHERE state = 'running'`; returns whether a row changed. |
| `finishTurn(id, outcome, now)` | One `UPDATE ... WHERE id = ? AND state = 'running' RETURNING state`. A cancel request always wins, without a second call: when the turn's `cancel_requested` is 1 the row ends `cancelled` whatever the worker brings, with `answer`, `sources`, `cannot_tell`, `failure` and `notes` set to null, while the model, cost, token figures, duration and redaction count are kept so the spend is still counted. Otherwise it writes the outcome's end state (`answered` or `failed`) with all its fields. Always clears the stage and sets `answered_at`. Returns the state the turn now holds, or `null` (nothing written) when the turn was not running, so a turn already `cancelled` or finished is never overwritten. |
| `requestTurnCancel(repo, number, now, id?)` | One transaction: an `asked` turn becomes `cancelled` (`cancelled`); otherwise a `running` turn gets `cancel_requested = 1` (`flagged`; its worker's next `finishTurn` ends it `cancelled`, and so does a start); with neither it returns `nothing_pending`. With `id`, only that turn can be hit, so `prowlet ask` never cancels a newer question on the same pull request, and a turn that already finished says `nothing_pending`. |
| `turnCancelRequested(id)` | True when the flag is set or the turn is already `cancelled`; false for an unknown id. The worker reads it from its own connection, so a cancel written by another process (the terminal command, the window) reaches it. |
| `listTurns(repo, number, before, limit)` | A page of the pull request's turns, newest first: `limit` is 1 to 12 (`ASK_TURNS_SHOWN`), `before` is the cursor (only turns with a lower id). The page is also cut, oldest turn last, while its JSON would pass 900,000 characters (`MAX_TURNS_JSON_CHARS`), so a reply stays under the local API's cap; the newest turn is always kept. It returns `{ turns, truncated, before }`: `truncated` says older turns remain, and `before` is the id of the oldest turn returned, the cursor for the next page. |
| `failStaleTurns(now, askTimeoutMs)` | For a service start, in one transaction: a `running` turn whose cancel flag is set becomes `cancelled` (with `answered_at`, no failure); every other `running` turn becomes `failed` with failure `restart` (its worker is gone); and every `asked` turn whose `asked_at` is more than `askTimeoutMs` before `now` becomes `failed` with failure `expired`. Returns `{ restarted, expired }`: `restarted` counts only the turns failed as `restart`. Answered, cancelled and already failed turns are never touched. Only the process that holds the service lock calls it. |
| `listPendingTurns()` | Every `asked` and `running` turn, oldest first. |
| `listAskUsage()` | The turns that ran to an end, newest first, as `{ endedAt, costUsd }`: state `answered`, `failed` or `cancelled`, with a duration and an `answered_at` (a worker finished them). A turn that never ran (cancelled while `asked`, `expired`, or failed as `restart` by a service start) has no duration and is left out; one that a stop ended while it ran has a duration and is counted. `costUsd` is null when no run of the question reported a cost. This is what the `asks` lines of `prowlet status` and `prowlet usage` count; it is read apart from `listUsage`, so a question is never added into a review attempt's figures. |

`sources` is stored as the JSON text the answering step gives it; the store does not read it. `answered_at` is the time the
turn reached any end state, answered or not. The cost and token figures stay null when `claude` did not report them.

Errors (all `StoreError`, nothing written): a repository that is empty or only blanks; a pull request number that is not a positive
integer; a head that is not 40 lower-case hex digits; a question that is empty; a door other than `window`, `terminal` or
`command`; a time that is not a non-negative integer; a turn id that is not a positive integer; a stage that is not one of
the three; an outcome that is not an object, ends in a state other than `answered`, `failed` or `cancelled`, has text that
is not text or null, a `notes` that is not text or null, a `cannotTell` that is not true, false or null, a cost or duration that is negative or not finite, or a token or redaction count that is not a whole number from 0; a page size outside 1 to 12; a `before` that is not a positive integer;
an ask timeout that is not a positive whole number of milliseconds. A busy pull request is not an error: `enqueueTurn`
returns `null`. A file from a newer PRowlet is refused as for every migration ("the state database is from a newer
PRowlet ... update PRowlet"). Nothing here raises an alert: the `chat_turns` table is not watched by anything yet.

The settings that bound a question (`ask_stream`, `ask_model`, `ask_budget_usd`, `ask_scope`, `asks_per_day`,
`ask_diff_chars`, `ask_conversation_entries`, `ask_comment_chars`, `ask_minutes`) are read by `config.toml`'s reader and
shown by `prowlet status` and `prowlet doctor`; the store takes the timeout and the daily limit as arguments and reads
none of them
(`core/README.md`, "Chat settings").

`pull_retention(repo, number, closed_at, checked_at)` has a row for every pull request with a record or a question
(`saveReviewRecord` and `enqueueTurn` make it with both times empty and never change an existing one) and, once the
retention sweep has seen it, for every pull request the head-move pass read as closed or merged. `closed_at` is the time
of the sweep that first saw the pull request read as closed or merged, and `checked_at` is the `state_at` of that read
(the state the head-move pass keeps on `head_seen`: `pull_state` `closed` or `merged`); both are set only when a stamp is
made. `closed_at` is set back to empty when a later read finds the pull request open or when the pull request was written
to after the stamp, and `checked_at` stays, so a cleared stamp is made again only from a newer close read. `listPullRetention()` returns every row.
Retention (`core/retention.ts`) is a pure decision: given now, `[rereview] keep_review_days` (7 unless set; 0 keeps for
ever) and the rows, `pullsPastRetention` lists the pull requests whose `closed_at` is set and at least that many whole
days old; the sweep removes their records and questions. The rest is [below](#what-is-kept-and-for-how-long).

### Kept finder passes (version 30)

`kept_passes` holds the passes of a big review that finished, so that the next review of the pull request need not run
them again (the rules for using one are in [`core/README.md`](../core/README.md), "A big review keeps the passes it
finished").

| Column | |
| --- | --- |
| `repo`, `number`, `hash` | the pull request and the hash that tells the pass apart (for a pass of a part, its prompt without the map of the other parts and, for the trace, the commit messages; for the plan, no prompt), with model, effort, tools and version; together the key |
| `pass`, `commit_sha`, `created_at` | which pass (`diagnosis` is the plan), the commit it read, and when the answer was made (milliseconds): its age. A plan asked about new files keeps the age it had |
| `used_at` | when it was last saved or taken |
| `body` | JSON: the parsed answer (findings with what the cleaner removed, or the plan: its groups of paths, and the length of the diff of each test, document and skimmed file) and the tool calls: tool, path opened, place searched, line range. Never a prompt or a diff |

`saveKeptPass` replaces the row of the same key and then applies the limits: 126 rows for the pull request (the plan and
five passes for each of 25 parts), then 400 rows and 50,000,000 characters of `body` in all (`KEPT_PASSES_PER_PULL`,
`KEPT_PASSES_IN_ALL`, `KEPT_CHARS_IN_ALL`; one row is at most 500,000). Past a limit the row longest unused goes first
(`findKeptPass` given a time records the use), and plans go after every other row, so a pull request never loses its plan
while other rows of it stand. The character bound is there because 400 rows near their longest would be 200,000,000
characters.

Rows go with `finish(done)` unless it is told the head had moved, with `retire(dropped)` for any reason but `not_open`,
when `noteHeadSeen` reads `closed`, when `saveCheck` skips the pull request as `repo_not_allowed`, with
`forgetKeptPasses` (the watcher calls it for a pull request it reads as closed without merging), with `clearKeptPasses`
(`prowlet reset` calls it before the history is put aside), and in the sweep after two days or once `head_seen` says
`closed`. A merged pull request's rows stay until its review ends or they are two days old.

Measured on an Apple silicon laptop under load, with the store filled to a limit and then 100 more saves (a save is one
synchronous transaction that counts the characters of every row):

| Store filled with | `state.db` | a save, median (longest) |
| --- | --- | --- |
| 100 rows of 500,000 one-byte characters (the character bound) | 51 MB | 46 ms (61) |
| 400 rows of 125,000 one-byte characters (both bounds) | 51 MB | 43 ms (51) |
| 100 rows of 500,000 three-byte characters | 152 MB | 191 ms (274) |

The bound counts characters, not bytes, so text outside ASCII takes more disk, up to four bytes a character. The
write-ahead log added about 4 MB while the saves ran. Rows that are removed leave free pages that later rows reuse; the
file does not shrink.

### What is kept, and for how long

The state database is bounded: no table grows without a limit. `sweepRetention(now, keepReviewDays)` does all the
removing, in one transaction. The service calls it (`core/retentionSweeper.ts`) once when it starts and then at most
once an hour from the watch loop's own turn, never by a review (with several reviews at once, while they read); a failure rolls the whole sweep back, is
printed once (`the retention sweep failed and removed nothing: ...`), and stops nothing. The first sweep after a start
that removes anything prints one line with the rows removed per table (an upgraded database loses everything past its
windows at once); later sweeps are silent. The service never sweeps in a `--dry` run, and runs the first sweep before
the first turn's own writes.

No fresh trusted time, no sweep. GitHub's own time is the reference for the clock: every successful GitHub response
carries a `date` header, and the service notes in memory, at most once a minute, the skew (that date minus its clock)
and when it was read (`core/githubDate.ts`; the port stays pure, the wrapper only reads a header). Nothing of it is
stored: a skew from an earlier run says nothing about this one. The sweeper is asked at the top of each turn of the watch loop and again right after the turn's own GitHub reads, so a sweep follows the responses that made the skew fresh whatever GitHub's poll interval is (it is never asked inside a review):

```text
 skew read by this process within the last 10 minutes?
   no  ──► wait, silently; asked again at the next turn, so a sweep follows within a minute or two of the first
           response after a start, a wake from sleep or the network coming back
   yes ──► more than a day either way ──► skip, say so once ("differs from GitHub's by more than a day")
       └─► within a day ──► sweep (at most once an hour)
```

What this guards: a clock that jumped forward or back by more than a day (found by the first response after it, and
the skew read before it is too old to count), a restart after a jump (the rows the start writes at the jumped time are
not evidence), and a machine that slept (its sweep waits for the first answer, and then runs). A machine offline for
any time simply waits; no error is raised. What it does not guard: a clock off by less than a day, and a GitHub whose
`date` header is itself wrong. There is no check against the rows in the database any more: nothing needed it once
the sweep waits for a fresh skew. `history_rows_kept` and `notifications_kept` are also applied as
each row is written; both keep the newest N rows by count, so gaps in the ids do not shrink what is kept.

```text
 head_seen (what the head-move pass read: open, closed, merged, and when)
      │  1. closed_at stamped on pull_retention with the sweep's own time, the first time the sweep sees that read of it closed
      ▼
 facts of every pull request, one grouped read per table:
      closed_at · last activity (not the head-move pass's own reads) · live? · listed by the first start? · dismissed?
      │  2. planSweep (core/retention.ts, pure)
      ▼
 records and questions ── keep_review_days after the close (default 7; 0 keeps everything, below too)
 every other row ──────── the later of keep_review_days and 30 days after the close
      │  3. one DELETE per table, keyed by a temp table of the pull requests
      ▼
 4. the logs, by age or by row count
 then PRAGMA wal_checkpoint(PASSIVE)
```

A pull request is **live**, and none of its rows go, while any of these holds: a job is queued, in the backlog or being
reviewed, or failed with its approval notice still to be told at the next start; a finished job's outcome is still being
watched (the head-move pass has not forgotten it); an approval hold is not settled; a request for changes is writing or
standing; a question is asked or running; a check is pending. A job
in the backlog is live, so the pull requests the first start listed are never swept while they wait: their number is
bounded by what the owner is asked to review.

The close is stamped with the sweep's own time the first time a sweep sees the head-move pass's read of the pull
request as closed or merged, not with the time of that read: what the pass writes while it handles a close (it forgets
the outcome and logs a line, a moment after reading) is then older than the stamp. A database upgraded to this version
therefore counts its windows from its first sweep. A stamp counts only while nothing of the pull request (a job, check,
dismissal, question, record, hold, request, notification or history row) is newer than it. A pull request written to
after the stamp has reopened, and the sweep clears the stamp in the same pass, because the head-move pass reads only pull
requests with an outcome, a hold or a request, and so may never read the reopening. The state the pass kept on
`head_seen` is left alone (screens say "closed as of" from it), and `pull_retention.checked_at` keeps the read the stamp
was made from: a cleared stamp is not made again from that same read, only from a newer read that finds the pull
request closed. A pull request never seen closed counts as closed at its last
activity once that, and the pass's last read, are 180 days old, unless it has a `pr_checks.baseline` mark from the
first start's listing or any owner dismissal: those two hold until a close is seen and its windows pass, so an old
request is not reviewed as new if it comes back and a dismissal keeps holding. An open pull request that is neither
dormant nor stamped closed is never swept.

The owner's own decisions are never removed with a pull request: a same-head reopen leaves no trace, so a pull request
that looks closed may be open again. A dismissal the owner made and did not undo, and a request for changes the owner
dismissed on GitHub (`dismissed_by_owner`, which keeps PRowlet from requesting changes there again by itself), stay;
`prowlet reset` carries the same rows (with `approval_log`) for the same reason.

| Table | Bound | Why |
| --- | --- | --- |
| `review_records`, `chat_turns` | `keep_review_days` after the pull request closed | the base for asking about a review; the setting's whole meaning |
| `jobs`, `pr_checks`, `approval_holds`, `head_seen`, `pull_retention`, and the rest of `change_requests` and `dismissed_findings` (a request PRowlet wrote, a dismissal the owner undid) | the later of `keep_review_days` and 30 days after the close, never while live | 30 days is the longest window a screen reads them by (the usage chart's 30 days) |
| `dismissed_findings` not undone, `change_requests` with `dismissed_by_owner = 1` | the newest 50,000 rows each, never removed with a pull request | the owner's own decisions; a dismissal keeps holding on every later review, and PRowlet does not request changes again by itself where he dismissed its request |
| `approval_log` | the newest 50,000 rows (one per approved head), never removed with a pull request | it is the record behind "a head is never approved twice", also for a head whose approval the owner dismissed, so it must outlive the pull request's other rows; the cap is far beyond normal use |
| `events` | the newest `history_rows_kept` (20,000 until set) by count, and a closed pull request's own rows go with it 30 days after the close (or `keep_review_days`, when longer), so the count is not the only bound | a log |
| `notifications` | the newest `notifications_kept` (5,000 until set) handled rows, a sent notice about PRowlet itself (a tripped breaker, a usage limit, an account problem named by its episode), which nothing marks touched, 30 days after it was sent and only once its condition no longer stands (`conditionStands`: breaker still raised, pause still on, the account failure still the last one), and a closed pull request's handled rows with it; a row still to be sent, and a sent `draft_ready` or `needs_you` row the inbox still lists (not yet seen handled), are never removed | a log; the count trims only rows nothing lists, so the inbox's own 1,000-candidate limit is not what the cap is compared with |
| `pass_usage` | 400 days by `at` | a log: `prowlet usage` shows what is kept (a little over a year), not every review since the first |
| `review_days` | 35 days | only today's count is read; the rest is margin for a change of time zone |
| `kv`, `repo_pins` | none needed | a fixed set of keys, and one row per watched repository |
| `memory_use` | none needed | one row per note of the owner's, and "last used" must not reset |

With `keep_review_days = 0` no pull request's rows are removed at all; the logs and `pass_usage` are still bounded.

Deleted pages go back to SQLite's free list and later rows reuse them; the file is not vacuumed, so it stops growing
instead of shrinking, at the size its busiest period needed. The write-ahead log is checkpointed (passive: it never
waits for a reader, where a truncating checkpoint can wait out the 5 second busy timeout) at the end of each sweep, and
the 16 MiB `journal_size_limit` set when the file is opened cuts the log file back once it has been fully checkpointed. Worked example, on a copy of a database built over a year (131 pull requests, closed 1 to 364 days ago, 6 open,
one with a standing request for changes): 129 review records became 10, 131 jobs became 19, 500 review days became 36,
37 owner dismissals and all 131 approval records stayed, and the second sweep removed nothing.

Errors: `sweepRetention` throws a `StoreError` for a `keepReviewDays` that is not a whole number from 0 or a time that is
not a non-negative integer, and the SQLite error of the statement that failed (the whole sweep rolled back) otherwise.
Nothing raises an alert: the service prints the one line above.

### Usage (version 11)

Migration 11 is one `CREATE TABLE pass_usage` and an index on `at`, so a file from version 10 keeps every row and gains
an empty table; recording starts at the upgrade (older reviews have nothing). `recordUsage(attempt, passes, now)` runs in
one transaction: it takes the job's highest stored attempt plus one, writes a row per pass name (a pass that ran
twice in one attempt, a second try or the checks of a second reading, is one row with both runs added up, marked incomplete when one of them reported nothing or not everything) and returns the attempt number; with no passes it writes nothing and returns 0, and a job id that
is not a positive integer throws a `StoreError`. The command's turn calls it right after the panel returns, for a review
that finished, failed or was stopped, so a failed attempt's passes are kept. A pass that ran but was cut off before `claude` reported is a row with every figure null (the panel passes it in as `NO_USAGE`). `listJobUsage(jobId)` returns one job's rows (the unique key on the job serves it); `listUsage(since)` returns the stored rows
at or after `since` (null for all), oldest first; the per-model JSON is read back defensively (an entry of the wrong shape
is dropped). The read-only reader that `doctor` uses does not offer either.

### The outcome columns (version 8)

After a review PRowlet records, on the job row, what it did on GitHub for that head, so a later pass can act when the
pull request's head moves (withdraw PRowlet's own stale approval, or review again where it approved or asked the owner).
One outcome per reviewed head, because a job is one head. Rows from before version 8 keep NULLs.

```text
outcome               approved | needs_you | draft   an approval, a needs-you item that wrote nothing on GitHub,
                      | posted                       a private (pending) draft, or a Comment review posted for the owner
review_id             integer, null only for         GitHub's id of the pending review PRowlet created for this head
                      needs_you                      (a needs_you outcome may carry one, or null)
posted_head           40 lower-case hex              the head the review was posted against
repository_id         non-empty string               GitHub's id for the repository (it survives a rename or transfer)
outcome_at            integer, ms since 1970         when the outcome was recorded (the `now` given to `finish`)
outcome_forgotten_at  integer or null                set when nothing is left to do for the pull request; hides the row
```

There is one review id, not two. The writer submits a pending review in place, by the id `createPendingReview` returned
(`POST .../reviews/{id}/events`), so an approval PRowlet submits keeps the id it was created with. A draft the owner later
submits on GitHub is the same pending review submitted, so it keeps its id too; that second half is GitHub's documented
behaviour and nothing in this repository tests it. A partial index on `(repo, number, outcome_at, id)` over the rows that
have an outcome and are not forgotten serves `listOutcomes` and `forgetOutcomes` by a seek on `(repo, number)`, and
`listOutcomePulls` by a scan of that index, which holds only the live outcome rows (never the whole table), followed by a
sort for the newest-first order.

`finish(id, state, now, findings, dry, notification, outcome?)` takes an optional trailing
`outcome` `{ kind, reviewId, postedHead, repositoryId, holdsApproval? }`; `holdsApproval: true` (only on a `posted` outcome) also writes an approval hold in the same transaction (below). It is written in the same transaction as the state and only when
the job row actually changed (the job was still `reviewing`), with `outcome_at = now`; a job that was no longer being
reviewed gets neither. Callers that pass no outcome are unchanged. An outcome is accepted only with the `done` state and
not for a dry run (a dry run publishes nothing, so there is nothing to record); the outcome is an object, and `now` must
be a non-negative integer. A later `finish` never clears an outcome: it records a write that is still on GitHub, so an
approval stays recorded until `forgetOutcomes` hides it. A `done` job from a live run is queued again only by `requestReview` (the owner asked for a review again), and never when the head is approved or an approval may be live: an `approved` outcome answers `done`, and an `approval_log` row for the head or an unsettled `unconfirmed` `approval_holds` row answers `approval-may-be-live`; both change nothing, so a real approval cannot be left behind by a requeue. A `held` hold (the pull request's state blocked the approval; nothing was approved) and a settled hold do not block it, and a requeue settles the job's open hold (`settled_at` set, in the same transaction), so the hold pass cannot approve the head on the earlier review afterwards. A job whose outcome is `draft`, or `needs_you` with a stored review id (a PRowlet pending review may be waiting on GitHub at the head), answers `draft-pending` and changes nothing, unless the caller passes `draft` (`{ head, answer }`, the head it asked GitHub about and what it learned): `pending` (PRowlet's own pending review is there, at that head or an earlier one) answers `draft-pending`, `gone` (submitted, deleted, dismissed or never there) lets the ask through, `unknown` (GitHub could not be asked), or a `head` that is no longer the newest job's, answers `draft-unknown`; both refusals change nothing. The store never reaches GitHub; `doneHeadToCheck(repo, number)` names the head the caller must ask about: the newest job's head when it is a live finished job that is not approved (null when there is nothing to ask). `clearAsk(id)` sets a job's `asked` back to 0, once its ask was carried to another head's job. An approval refusal is checked before the draft. An `approved` head answers `done` even after its approval was dismissed, unless the caller passes `approval` (`{ jobId, reviewId, answer }`, about the review `approvalToCheck(repo, number)` named): `dismissed` ends the approval (settled, its `approval_log` row and holds gone) and answers `again`, `unknown` answers `approval-unknown`, `stands` answers `done`. For any other done job it answers `again`: the same job goes back to `queued` (attempts 0, `failure` and `last_failed_at` cleared, `promoted` set, `rereview` set so the claim-time gate lets it past `not_requested` after GitHub dropped the owner, `asked` up by one), because (repo, number, head) is unique and there can be no second job for the head; the outcome of the earlier review stays until the new review's `finish` replaces it, and `saveReviewRecord` replaces the job's record (only a job the owner asked to review again, `asked > 0`, may replace its record; a head-move re-review is a job of its own and a second record for any other job is refused). A job `done` in a dry run has no outcome, and `requestReview` and `requeueDryReviews` queue it again. A
`needs_you` outcome may carry a review id, though it wrote nothing on GitHub (null is also allowed).

```text
listOutcomes(repo, number)       the pull request's rows with an outcome and no outcome_forgotten_at, oldest first by
                                 outcome_at then job id: { jobId, repo, number, kind, reviewId, postedHead,
                                 repositoryId, outcomeAt } (outcomeAt is the integer; the caller makes it ISO)
listOutcomePulls(limit)          distinct { repo, number } with a not-forgotten approved or needs_you outcome, the
                                 newest outcome first, at most `limit`
forgetOutcomes(repo, number, now)  sets outcome_forgotten_at on that pull request's rows that have an outcome and are
                                 not already forgotten; returns how many; deletes nothing
listPullJobs(repo, number, limit)  that pull request's jobs in any state, newest first by id, at most `limit` (a limit
                                 of 0 or less, or a fraction, is floored at 0); `LIST_PULL_JOBS_SQL` seeks on the
                                 (repo, number) index, never the whole table
pullFirstSeenAt(repo, number)    `pr_checks.first_seen_at` of that pull request (when PRowlet first found it), or null; one
                                 primary-key lookup (`PULL_FIRST_SEEN_SQL`); the first-review wait's ceiling reads it
changeMark()                     a text that differs after any write to the database, by this connection or another
                                 process: SQLite's `data_version` (other connections) with `total_changes()` (this one)
```

The local API's `/api/inbox` reuses its last answer for 1.5 s while `changeMark()` is unchanged; `data_version` alone would
not do, because it does not move for the connection's own writes.

### The request ledger (version 26)

A request for changes is a standing opinion on GitHub that blocks a merge, so PRowlet keeps a row for every one it makes,
written before the review is posted and kept, as history, after it is taken back. The owner and PRowlet are one GitHub
account, so the ledger is the only thing that tells PRowlet's request from one the owner wrote by hand: a review is
PRowlet's only when its id is in a live row, and nothing is ever dismissed on any other proof.

```text
  logChangeRequest ──► writing ──recordChangeRequest──► standing ──settleChangeRequest──► cleared
   (before the POST;      │                                  │                              (fixed, owner_dismissed, stopped,
    INSERT OR IGNORE)     └────────── settleChangeRequest(not_found) ─► lost               closed, merged, superseded, already_dismissed)

  change_requests       id (primary key, its own), job_id (the job whose review wrote it; a job may own several rows over time,
                        one settled by hand and a fresh one for the same head), repo (lower case), number, head_sha (the head the
                        request was written at, the one its marker names), repository_id (the pinned id then), state
                        writing|standing|cleared|lost, review_id (null while writing), logged_at, standing_at, settled_at,
                        settled_why (fixed, owner_dismissed, stopped, closed, merged, superseded, already_dismissed, not_found),
                        refused_at (a dismissal of it was refused), next_check_at, finding_keys (JSON list of the keys, the
                        fingerprints, of the findings the request rests on; at most 200, empty when none were given),
                        fixed_keys (JSON list of those keys that a review which went out on its findings answered fixed, and
                        that no later review has shown again; added by migration 28, empty for a row from before),
                        own_dismissal (PRowlet is about to dismiss the request: a dismissed review is then not the
                        owner's doing), dismissed_by_owner (the row settled as already dismissed without that: no new
                        request by itself until a review the owner asked for starts)
  change_requests_live  UNIQUE (repo, number) WHERE state IN ('writing', 'standing'): one live request per pull request, as a
                        fact of the store; a second `logChangeRequest` answers `already` and the publisher writes nothing
  change_requests_due   (next_check_at, job_id) WHERE live: what the head-move pass lists
```

`logChangeRequest` commits with `synchronous = FULL` (and a full fsync on macOS), as the approval record does: the search for
a request that may have landed starts from this row, so it must survive a power loss. `listLiveChangeRequests(limit, now)`
gives the due rows, `listStandingChangeRequests` every live row (for `pause`, `status` and the reset), `changeRequestIds`
the review ids of every row of the pull request, live or settled, that are PRowlet's own, `newestChangeRequest(repo, number)` the pull request's newest row in any state (what the screens say of whether a request stands or was taken back; read only), and `hasStuckChangeRequest(repo)` whether a live row of the
repository has a refused dismissal. Nothing is deleted: a settled row stays, and is not pruned. A request and its job are
separate: the job's own outcome is `posted`, one per reviewed head, while the request spans heads.

**A request in the counts.** There is no column for it: a notification row of kind `posted` whose summary starts with `Requested changes: ` is a request for changes. `countNotificationsSince` and `countReviewsEndedSince` count such a row as `requested`, never as `posted` (a `CASE` on the same words, grouped by the result), and `listNotificationsOfKindSince('requested', ...)` lists those rows while `'posted'` leaves them out; no other kind is touched whatever its summary says. No stored shape changed, so the schema version is the same.

Only a live row stands in the way of a new one: a job whose request was settled (dismissed by hand, say) writes a fresh row for
the same head, and `logChangeRequest` answers `already` only while a `writing` or `standing` row exists for the pull request.
Every query that names a job reads live rows only, so a job with several rows is never ambiguous; `changeRequestIds` lists
the review ids of all of them in the order the rows were made. A state file made by a build that carried migration 26 before it
was reshaped keeps the old key (the job as the primary key) and nothing in the store reads or writes the `id` column, so such a
file runs without error; the only difference is that a job there still owns one row, so asking again for the same head after
a settled one answers `already`. No migration rewrites it.

`finding_keys` is what lets a request be taken back as fixed only when every finding it rests on is settled (a damaged
list reads as none, and a request with none is never taken back as fixed). `noteFixedRequestKeys(jobId, keys)` replaces
`fixed_keys` of the live row as a whole: the next review is asked only about what the last one still listed, so a problem fixed
in one push has to be remembered until the others are fixed too. It never touches a settled row.

`markOwnDismissal(jobId)` sets `own_dismissal` on the live row; `clearRequest` calls it right before it sends a dismissal.
`settleChangeRequest(.., 'already_dismissed', ..)` sets `dismissed_by_owner` only when `own_dismissal` is not set, and every other
reason clears it. `hasOwnerDismissedRequest(repo, number)` is true while a row of the pull request has it, and `requestReview` (the
owner asking for a review, from the command line or the window, when the ask is accepted; a refused ask clears nothing) clears it on every row of the pull request and marks nothing
on a request that stands, so a dismissal made after the ask is still the owner's.

`listLostChangeRequests(since, limit)` gives the rows given up as `lost` with no review id since a time (newest first), and
`adoptLostChangeRequest(jobId, reviewId, now)` makes such a row `standing` again with the id of a request found on GitHub after
all (false when the row is not one, or the pull request already has a live row). `prowlet reset` carries the rows marked
`dismissed_by_owner` (the rows alone), so the block survives it.

Migration 26 is additive: one table and two indexes, nothing rebuilt, so an upgrade does not move a row or change how any
existing query reads. An older PRowlet refuses a version 26 file ("from a newer PRowlet"). Version 27 (a rebuild of `review_records`, above) and version 28 (`fixed_keys`, an `ALTER TABLE` of the ledger, so migration 26 itself stays as released) followed it; versions 29 and 30 are above.

### The approval record and the holds (version 13, `unread` added by 14)

Migration 13 adds two tables and a column for the approval path (migration 12 is untouched). A version 12 database gains them and keeps every row.

```text
approval_log      one row per (repo, number, head_sha), primary key on all three; logged_at (ms)
                  written BEFORE an approval is posted, never removed: a head that has a row is never approved again, and an
                  APPROVED review is claimed as PRowlet's own only when its head has a row (the owner could send PRowlet's draft as an approval by hand).
approval_holds    one row per job (job_id primary key): kind held|unconfirmed, repo, number, head_sha, base_ref, repository_id,
                  held_at, next_check_at, settled_at, unread (version 15: 1 when the held review left required changed files unread;
                  read back as unread unless the stored value is exactly 0), minors (version 29: NULL, or the verdict and counted-finding keys as JSON of a hold that waits for running checks and approves with the comments its review listed, at most `HELD_MINORS_MAX_CHARS` characters; text that is not a JSON object reads back as `unreadable`, which never approves; `finish` refuses one on an outcome that is not a held posted one).  `held`: a posted Comment whose approval the pull request's state alone, or another reviewer's request for changes, held back.
                  `unconfirmed`: an approval whose write was not confirmed. Open while settled_at is NULL; due when next_check_at <= now.
                  `finish` writes it as an upsert on job_id: a job reviewed again reopens its row with the new hold's columns and settled_at NULL;
                  a live `unconfirmed` row at the same head stays unconfirmed and keeps its held_at (the start of its give-up day).
jobs.approval_settled_at   set when an approved outcome was withdrawn or found already dismissed: the head-move pass reads its reviews no more. It stays set over a later outcome that is not an approval, and a new approval (`finish` or `recordApproval`) clears it
```

```text
logApproval(repo, number, headSha, now)   INSERT OR IGNORE: 'logged' the first time, 'already' for a head that has a row.
                                          A bad repo, number, head (40 lower-case hex) or time is a StoreError before any SQL.
                                          The commit runs with `synchronous = FULL` (and `fullfsync = ON` on macOS), then the
                                          connection's `NORMAL` returns: one extra sync per approval, so a power loss cannot roll
                                          the row back (under WAL with `NORMAL` a committed transaction may be lost).
approvalLogged(repo, number, headSha)     whether the head has a row
listApprovalHolds(limit, now)             the open holds that are due, in due order (next_check_at, then job id), at most `limit`
listOpenApprovalHolds(repo, number)       the pull request's holds that are not settled, due or not, by job id (an undo of a dismissal settles the ones whose review set the finding aside)
hasLiveApprovalHold(repo, number)         whether the pull request has an open hold whose approval may be live, due or not: `unconfirmed`, or `held` with an approval record for its head
                                          A bad repo or number is a StoreError before any SQL.
deferApprovalHold(jobId, nextCheckAt)     postpones a hold; it stays open (the pass backs off: every pass for the first hour, then every 30 minutes)
leaveApprovalUnconfirmed(jobId, now)      a held approval becomes `unconfirmed`, due at once
settleApprovalHold(jobId, now)            sets settled_at on an open hold; never deletes
markApprovalSettled(jobId, now)           sets jobs.approval_settled_at once
isApprovalSettled(jobId)                  whether that time is set (the menu bar: a withdrawn approval is not "just approved")
recordApproval(jobId, reviewId, now, notification?)
                                          one transaction: the job's outcome becomes `approved` with the review id and
                                          outcome_at = now (only from a live `posted` or `needs_you` outcome, not forgotten), the hold is
                                          settled, the notification (if any) is written; true when the outcome changed
```

`finish` writes a `held` row when the outcome says `holdsApproval` (a `posted` outcome) and an `unconfirmed` row when it says
`unconfirmedApproval` (a `needs_you` outcome), in the same transaction; both at once, or either on another kind, is a StoreError.
`listOutcomePulls` puts a pull request with an approved outcome that is not settled first, so a busy queue cannot starve a withdrawal.
A crash between `logApproval` and the post leaves a row and no approval: the next attempt sees `already` and only looks for the review. After a
failure that surely made no review the row stays too, so a head gets one approval attempt. The owner's `approvalsOff` switch is one more key of the state.

Worked example:

```text
finish(7, 'done', 1000, 2, false, undefined,
       { kind: 'draft', reviewId: 4412, postedHead: 'a1b2...(40 hex)', repositoryId: 'R_kgDOabc' })
                                 job 7 is done; outcome draft, review 4412, outcome_at 1000
(the pull request's head moves to c3d4...)
listOutcomes('acme/api', 412)  -> [{ jobId: 7, kind: 'draft', reviewId: 4412, postedHead: 'a1b2...', outcomeAt: 1000, ... }]
(the pull request is closed)
forgetOutcomes('acme/api', 412, 5000)  -> 1
listOutcomes('acme/api', 412)  -> []        the row is still in `jobs`, only hidden
```

Errors (`StoreError`), raised before anything is written, so the job stays `reviewing` and no column changes: "an outcome
must be approved, needs_you, draft or posted"; "only a posted outcome can hold an approval" (`holdsApproval` on another kind, or not `true`); "only a needs_you outcome may have no review id"; "an outcome review id must be a
positive integer" (zero, negative, fractional or beyond the safe integers); "an outcome posted head must be 40 lower-case
hex characters"; "an outcome repository id must not be empty" (a blank one counts as empty); "an outcome must be an
object"; "an outcome can only be recorded with the done state"; "a dry run cannot record an outcome"; "the time must be a
non-negative integer" (`now` in `finish` with an outcome, and in `forgetOutcomes`). `listOutcomes` and `forgetOutcomes`
also refuse a repo that is not a non-empty string ("the repo must be a non-empty string"; a blank repo counts as empty)
and a number that is not a positive integer ("the pull request number must be a positive integer"); `listOutcomePulls`
refuses a limit that is not a positive integer with "the limit must be a positive integer". When `finish` is given an
outcome it also checks the rest of its arguments: "the job id must be a positive integer", "the findings count must be
a non-negative integer" (when given), "dry must be true or false" (when given), "the notification must be a
notification object" (when given; every field of a notification has to be there with its type: a kind and a
condition, when it has one, that the notifications table knows, each count a non-negative integer, the job id and the
number positive integers or null, the creation time a non-negative integer), and "a dry notification cannot go with a
recorded outcome" (a dry notification is never sent, so it is refused rather than recorded). Every one of these is checked before any SQL runs, so
a wrongly typed argument is a `StoreError`, never a raw `TypeError` and never a silent empty list or a silent write.
`listOutcomePulls` refuses a bad limit where `listEvents` clamps it (to 0, an empty list), because a silent clamp to 0
would read as "nothing to do" and hide a caller's bug.

`releaseInterrupted(now, dayOf, keep)` puts every job found `reviewing` back to `queued` in one transaction, except the ids in `keep` (jobs the start-up could not close after a possibly-posted approval; they stay `reviewing`, counted); given `dayOf`
(the local day a time falls on) it also takes one count off the `review_days` row of the day each job's `updated_at`
(its claim time) falls on, never below 0, so a crash does not cost the daily cap. Each job it takes counts one more interrupted review in a row (`failure`, `interrupted:<n>`, cleared by a review that finishes or fails); the third ends it `failed` (`interrupted`) instead, with the notification `gaveUp` gives, and it is not counted in what is returned. Both commands call
`releaseInterruptedReviews` at boot, which first finishes the jobs whose head has an approval record and no watched
approval (see "Crash and sleep" in `src/core/README.md`) and then calls `releaseInterrupted` itself, so those jobs are no longer
`reviewing` when it runs. `touchJobNotifications(jobId, now)` marks the job's open `needs_you` rows touched (the head-move
pass calls it once it has recorded an approval it found for an unconfirmed hold), so no reminder follows.

The keys of `kv` are the camelCase field names of the state (the list is checked against the code by a test):

<!-- kv-keys:start -->
`firstStartAt` (when the first pass began), `baselineDone`, `baselineComplete`, `baselineScopes` (what the first search
covered), `baselineAt` (when the first search finished), `notificationsEtag`, `notificationsSince`,
`notificationsResume` (a long window being read across passes), `lastSearchAt`, `followUpReadyAt` (when the soonest quiet period of a colleague's follow-up ends, or null), `ownHeldSince` (by `owner/repo#N`, since when an own review has been held back for a colleague's; only for pulls with such a review queued), `ownSince` (for each allow-list entry, or '*', where `own_pull_requests` is on: when the watcher first saw it on; one number per entry of the configuration at most, an entry that leaves it or turns the key off is removed at the next pass), `ownOff` (the entries where the key was off at that look), `ownBackOn` (by entry that had it off and no longer does, when that was seen; at most 100, and one that no time of a place is older than is removed), `ownLogin` (the login whose own pull requests the database holds), `lastOwnSearchAt` (when the search for the owner's own pull requests was last asked), `mode` (notifications or
search-only), `modeReason`, `notificationsProbeAt`, `login`, `teamIds`, `identityCheckedAt`, `lastFailure`,
`lastPassAt`, `usageLimit` (the queue-wide pause a usage limit started: when it ends, how many limits in a row, which
limit, whether the time came from the message or from a back-off, how many re-limits in a row, whether the check at the end of the wait was answered and how many checks failed; the checks during the wait and a fingerprint of the Claude account signed in meanwhile, see below; empty before any limit and after a review worked),
`throttle` (rate-limit signals without a usage limit in a row, and when reviews are held until; empty after a review worked), `requestReserve` (while `reserve_requests` holds the background passes: until when, the requests GitHub showed as left, the reserve and GitHub's hourly budget when it said; and whether a dry run saved it; empty otherwise, cleared when the service stops and by whichever command finds one left), `adminPause` (when an administrator's switch-off was first seen in the episode; empty after a review worked),
`lastUnrecognisedFailure` (the newest failed run whose output was not recognised: when, the job, the failure kind and a bounded cleaned tail of what Claude printed; overwritten each time, shown by `prowlet log --failure`), `lastLimitTail` (the same, for the newest recognised usage limit; overwritten each time, shown by `prowlet log --failure` after the first),
`approvalsOff` (the owner's approval switch, set by `prowlet approvals off`: false until turned off, and a stored value that is not exactly false counts as off), `requestChangesOff` (the owner's switch for requesting changes, set by `prowlet request-changes off`: false until turned off, and a stored value that is not exactly false counts as off; it stops new requests only), `paused` (the owner's pause switch, or PRowlet's own after the usage limit came back five times in a row), `pausedAt` (when it was turned on; null while off), `pausedFor` (`usage-limit` when PRowlet paused itself; null for the owner's pause), `breaker` (the circuit breaker
over ordinary review failures: the streak, the trips, when reviews are held until, whether the condition was
raised, and with two or more places how many failures ran beside a counted one; empty after a review worked), `reviewOrder` (five whole numbers: how many reviews have begun, and that count as it was when the usage-limit pause, the throttle, the administrator episode and the breaker were each last recorded, 0 for none; one row that is overwritten, so it does not grow; a value that is not whole reads as all zeros), `bigWait` (the large queued jobs a claim passed over while a big review ran, at most 100 ids, and that review's job; one overwritten row, read by the views only; a flag marks that job as one a restart left claimed, whose size is not known), `restWait` (the queued jobs whose review failed beside others, each with those jobs, at most 100, cleared at a start, read by the views only), `lastReview` (when the last review finished and whether it was a dry run), `ownAsks` (when the owner last asked for a
review on this Mac, by job id; see "The owner's own words" in the core README),
`lastServerAttempt` (the time of the last claim-time 5xx that counted as an attempt, for the whole queue, and whether a whole claim, every one of its GitHub reads, has worked since),
`startedWith` (the version, node and command file of the PRowlet that last started the loop, the process id that held the lock then, and when; init and service install compare it with their own to decide whether a live service must be restarted),
`notifyFailures` (per notification channel, how many notifications it did not take while another channel delivered them, since when and the last time; a channel that sends clears its entry, and the next send, even one with nothing to send, drops an entry for a channel the config no longer turns on),
`windowStatus` (the local API of a running service: the port it asked for and why it is not listening, in_use, failed or no_page (listening, but the window's page files could not be read), or null while it serves the window, and the id of the serving process; null before any start and after a clean stop; status and doctor show it only while that process holds the lock)
<!-- kv-keys:end -->

Inside `usageLimit`, the checks during the wait are `checkedAt`, `checking`, `asked`, `switched` and `early`, and `seat` is
the SHA-256 fingerprint of the Claude account that was signed in, never the account itself.

`recordPending(items, now, statePatch)` is the one write that finds work: it adds the pending rows and applies the
cursor or search time they advance in a single transaction, so a cursor never moves past a request that was not written
down. A decided pull request is re-opened by a search hit that changed, or by a notification newer than the last one
seen for it; a pending row is never overwritten with older information. `releaseClaim` puts a claimed job back
counting an attempt and, at the third, marks it `failed` with the reason; `requeue` puts one back without counting; `retire`
moves a claimed job to `superseded` or `dropped` (with the reason). `saveCheck` with a skip that is a verdict on the
pull request (any reason but `unreadable` and `forbidden`) moves the pull request's waiting jobs (queued or backlog) to
`dropped` in the same transaction, matched under the name it was found under and under the name GitHub reports now;
a job the head-move pass queued (`rereview = 1`) is spared when the reason is `not_requested` or `teams_unreadable`, the two
refusals it passes at claim; a dropped or superseded job whose head is accepted again is waiting again.

Repository names are stored lower-case. The token is not stored. A job moves to
`superseded`, `dropped`, `done` or `failed` and stays; what removes rows, and when, is [What is kept, and for how long](#what-is-kept-and-for-how-long). Pull request
titles are stored as data and never printed by a command.

The command line's writes: `requestReview(repo, number, now, draft?)` acts on the pull request's newest job that is not
`superseded`: `backlog`, `failed` and `dropped` go to `queued` with `attempts` back at 0, `failure` cleared and
`promoted` set; a job `done` in a live run goes back to `queued` as above (`again`) unless the head is approved (`done`), an approval may be live (`approval-may-be-live`) or a PRowlet draft is pending or could not be checked (`draft-pending`, `draft-unknown`), which change nothing; a `queued` job is moved up (`promoted` set, `last_failed_at` cleared, `gave_back` 0, `attempts` kept; it answers `moved-up`), so `claimNext` takes it ahead of every job that was not asked for and every job that failed (among the asked-for jobs that never failed, the oldest (the one PRowlet filed first) still goes first); `reviewing` is left alone (it answers `reviewing`); a job `done` in a dry run is queued again like a `failed` one, with attempts at 0 and its reason cleared (it answers `queued`), because a dry run published nothing. When a head moves, `saveCheck` files
the new head's job as `queued` instead of `backlog` if the pull request's newest earlier job (whatever its state) was
`promoted` and was still waiting (`queued`, `backlog` or `superseded`, never `done`, `failed` or `dropped`), and a revived
job (a refusal lifted, a head back) gets `attempts` reset. `finish(id, 'done', now, findings, dry, notification, outcome?)` stores the count and whether the review was a dry run (and the outcome, see above);
`abandonClaim(id, now, day)` puts a claimed job back with no attempt and takes the review off `day`'s count in one
transaction (a review stopped from outside); with `rotate` (the circuit breaker gave it back) it also stamps
`last_failed_at`, as `releaseClaim` does, and adds one to `gave_back`: from the second give-back in a row it also counts
an attempt when the `lastReview` value in `kv` (the time the last review finished, of any job) is later than
the job's previous `last_failed_at` (a stored `lastReview` that is not valid JSON counts as no review and raises nothing), and from the third give-back in a row it also counts an attempt when `limit.seatSpent` is true (the failed run used the owner's Claude seat), whatever `lastReview` says, so a job that keeps failing at a cost ends `failed` after about five runs instead of being retried for ever while nothing else works, and a shared outage that costs nothing fails no job; with `limit` (`maxAttempts`, `reason`) a job whose attempts then reach the maximum ends `failed` with
that reason (the call returns `failed`, else `requeued`). `requeueDryReviews(now)` puts back to `queued` (it sets `revived_at`, so the finished review's wait counts from the revival; attempts 0, reason and last-failure stamp cleared, `gave_back` 0, with `promoted` left as it was) every job that is `done` with `dry` set and is its pull request's newest job that is not superseded, and returns how many; `requeueBudgetFailures(current, now)` does the same (`revived_at` set, attempts 0, reason cleared) for the newest job of each pull request that is `failed` with a reason `engine:budget` or `engine:budget:<dollars>` whose stored number is below `current` (the present `review_budget_usd` in dollars) or when `current` is null (no budget), so a raised or removed budget gets a try while a lowered or equal one stays failed; a reason with no number is put back once; `engine:big-budget:...` (a large pull request whose every part ran out of money) is never put back; `start` and `run --once` without `--dry` call it after `requeueDryReviews`; `countUnannouncedFailures()` counts jobs that ended `failed` whose notifications were all a dry run's (never sent), so a live start can say they stay failed; `start` and `run --once` without `--dry` call it before the first watcher pass. `finish` sets `gave_back` to 0, and so does `requestReview` on
a `failed`, `dropped` or `queued` job, which also clears `last_failed_at`. `requeue` (a claimed job put back for a reason that is not its fault) and `sendBack` (a queued job whose pull request moved) stamp `last_failed_at` without counting an attempt, so the job goes behind the others. `claimNext(now, skip)` leaves the jobs whose ids are in `skip` (first reviews still waiting for their head to stand still) in the queue, and orders by
`last_failed_at IS NOT NULL, last_failed_at, promoted DESC, created_at, id`: jobs that never failed first (the ones the owner asked
for ahead of the rest), then the ones that failed, the one that failed longest ago first, so a job that just failed waits
behind every job that has not, a promoted one included, and promotion never lifts a failed job over another failed one. `addEvent` and `listEvents(limit)` write and read the history.

`sqlite.ts` loads `node:sqlite` on first use. On Node 22 the module prints an ExperimentalWarning when first loaded;
that one warning (a type of ExperimentalWarning that mentions SQLite) is held back for the instant of the import and
`process.emitWarning` is put back; any other warning passes. Node 24 prints none.

Example, reading the queue by hand:

```text
$ sqlite3 ~/.prowlet/state.db "select repo, number, substr(head_sha,1,7), state from jobs order by id"
acme/api|412|a1b2c3d|queued
acme/web|9|e4f5a6b|backlog
```

Errors (`StoreError`): "the state database is from a newer PRowlet (schema 6; this one knows 5); update PRowlet"; "the
state database could not be opened (<sqlite's message>)" (a file that is not a database, a folder that cannot be
written); "the state database holds an unreadable value for '<key>'". A damaged database fails closed: the watcher
does not run on a guess. A `StoreError` is not a GitHub problem, so the watcher loop does not retry it; it ends the
loop and the service manager restarts the process.


### Re-review jobs (version 10)

`jobs.rereview` is `INTEGER NOT NULL DEFAULT 0`; migration 10 is one `ALTER TABLE jobs ADD COLUMN`, so a file from
version 9 keeps every row and reads `rereview = 0` for each (the store reads any value other than 1 as false). The
head-move pass queues a job with it set to 1 (`saveCheck` with `rereview: true` in the job). `saveCheck` writes the flag
when it inserts the job, and sets it again from the request when it revives a superseded or dropped job for the same head,
so an ordinary request clears a flag a revived job had. `listRereviews()` counts the flagged jobs of each pull request that were not asked for again,
in any state, for `prowlet status` (`SELECT repo, number, COUNT(*) ... WHERE rereview = 1 AND asked = 0 GROUP BY repo, number`); `listAskedAgain()` sums the asks of each pull request's jobs that are not superseded (`asked > 0`; a superseded job's ask was carried to the job for the new head, so it is counted once) for the `asked again` row. `saveCheck` takes an `asked` count in the job: the claim uses it to carry an ask to the new head's job when the head moved before the review ran (a job of that head that is waiting takes it; one that already ran is a duplicate and unchanged); the
read-only reader (`openStateReadOnly`) does not offer it. The claim-time gate's handling of the flag is in
[../core/README.md](../core/README.md#the-gate).

### The repository pins (version 9)

The first time PRowlet reads a pull request of a watched repository it pins the repository's GitHub id (the number in
`base.repo.id` of the pull request, as text), so a later read that brings another id (a repository deleted and made again under
the same name) can be told from the one that was watched. The publication policy compares the opt-in's pinned
repository id with the pull request's repository id as an approval gate: a mismatch is never approved.

```text
repo_pins   repo           lower-case owner/name as the watcher keys it   (primary key)
            repository_id  1 to 20 digits, as text
            pinned_at      integer, ms since 1970
```

`pinRepository(repo, id, now)` is `INSERT OR IGNORE`: the first id stays whatever a later call brings, and an id that is not 1 to
20 digits is refused with a `StoreError`. The watcher calls it at its two pull reads (a pending pull request being decided, and a
job being claimed), only for a repository still on the allow-list, and a store error there is swallowed: it is not a failed
read of the pull request. For a repository watched before this version, the first read after the upgrade becomes the pin;
`rerecordUnreadablePin(repo, id, now)` is the one way a pin is written again: in one transaction it reads the stored value and, only when that value is not 1 to 20 digits, replaces it with `id` and the time (`recorded`); a stored id that reads fine is never replaced, whatever `id` is (`readable`), and a repository with no pin is left without one (`absent`). Only `prowlet init` calls it, and only after the owner's own yes at a terminal. `listRecordedRepositoryIds(repo)` gives the distinct repository ids on that repository's outcome rows (`jobs.repository_id`) and approval holds, which `init` shows next to GitHub's answer and uses to refuse when one differs; the read-only reader has it too. It returns `all` (every id) and `approvalBacked` (the ids on approval holds and on outcomes that are approvals; every other outcome stores the id GitHub gave at the time, so it can only disagree, never confirm). The two tables are read apart: a file from before approval holds still gives its outcome rows, and a file from before the outcome columns gives an empty list for them. The GitHub port's `get` takes `noRedirect`, which makes the fetch hand a 301, 302, 307 or 308 back as the answer instead of following it. `prowlet status` shows a `repository` row only for a repository whose recorded id reads as null (where approve is on, every review there goes to the owner in the inbox instead of being posted or approved, and status says so). Readers do not throw for what the
file holds: `getPin` answers null for a missing row or a stored value that is not 1 to 20 digits, `listPins` shows such a value as
null, and the read-only reader (`openStateReadOnly`) answers an empty list for a file from before version 9, which has no table.
A pull request answer with no usable id is still read and queued; it only pins nothing.

`knowsRepo(repo)` says whether PRowlet has ever held a job for a repository or pinned it (one indexed read of `jobs` by its
`(repo, number, head_sha)` key and one of `repo_pins`); the window uses it to accept a note for a repository it has seen. `listKnownRepos()` lists every such repository once, by
name (a union of the two tables), so the window's Memory list can offer a first note for one the allow-list accepts.

## window.ts: the local API's server

`nodeWindow({ folder, files, pid?, limitMs? })` is the `WindowPort` that `prowlet start` uses for the local API, read-only apart from twelve actions (the pure handler,
its guards and every endpoint are in [../core/README.md](../core/README.md#the-local-api-localapits-command-windowts-portswindowts)). It is the only file that imports a network module, and it only accepts connections: it makes no outgoing request (`tests/lint/github-read-only.test.ts` names it as a holder of
`network` on purpose).

```text
 start ─► window.token() ─► issueToken: <state folder>/window-token  (kept across starts when private and token-shaped, else new: 43 base64url characters, mode 0600)
       └► window.listen({ port, handle }) ─► node:http server on 127.0.0.1, exclusive
              socket ─► requestListener ─► handle(request) ─► status + fixed headers + JSON
              (peer = socket.remoteAddress, port = socket.localPort: facts of the connection, never of a header)
```

- **Launcher files:** `token()` also removes every `window-open-<id>.html` that an earlier `prowlet open` left in the state folder (`sweepLaunchers`, `core/launcher.ts`, age 0): a new start has no live codes, so any such file is spent. Only names of exactly that shape are touched; a failure to list or remove is ignored.
- **Token:** `keptToken` returns `ok` (a token), `invalid` or `unreadable`. The state folder must be a directory owned by this user with no group or other permission bit, as PRowlet creates it, 0700 (`invalid`, cause `folder`, otherwise; the message is "must belong to you with no access for others (chmod 700 ~/.prowlet)", naming the real folder when it is not that path). The file is opened once with `O_NOFOLLOW | O_NONBLOCK` (a FIFO is refused by the `fstat`, never waited on), judged by `fstat` on that handle (a regular file, owned by this user, no group or other bit) and read from the same handle, so a swap between check and read cannot matter; it must hold exactly 43 base64url characters. A missing file, a link, another owner, an open mode or other content is `invalid` (cause `file`); an I/O error such as EIO or EMFILE is `unreadable`. A start keeps an `ok` token, so the session cookies it signed still work after a restart or an upgrade; on `invalid` (file) `issueToken` writes a new token (`crypto.randomBytes(32)`) through `files.writeAtomic` (a temporary file renamed into place, the folder flushed afterwards) with mode 0600, making the folder 0700 if it is new, and the sessions of the old one end; on a `folder` or `unreadable` result the start fails and the window is unavailable. `prowlet open` reads the token through the same `readToken` and never computes a proof from a file that is not `ok`. `prowlet window sign-out` replaces the file the same way, with or without a file. While the service runs, the handler reads through `readToken` (the same check) at most once a second: `invalid` makes it call `issueToken` and refuse everything signed before (an `invalid` folder keeps no session at all and writes nothing), `unreadable` keeps the current token. Each of those logs one fixed line at most once a minute.
- **Codes, nonces and the session MAC:** `randomId` is 32 random bytes as 43 base64url characters; the handler keeps the one-time codes in memory and no session. `hmac` is HMAC-SHA256 as hex (the server proof); `sessionMac` is HMAC-SHA256 as base64url (the session cookie's MAC).
- **The page:** `pages()` reads the files named in `PAGE_FILES` (`core/localApi.ts`) from `pageFolder` (`DEFAULT_PAGE_FOLDER`: `dist/window` beside `dist/ports`, where `scripts/copy-window.mjs` puts the page's source from `src/window`) once, when the service starts, and rejects if any is missing; the handler serves them from memory, so no request reads a file. `readPageFiles(folder)` is exported for the smoke test, which loads the built folder.
- **`pid`:** the id of the serving process (`process.pid`); `command-window.ts` records it in `windowStatus`.
- **`safeEqual`:** SHA-256 of both texts, then `crypto.timingSafeEqual`, so the compare time does not depend on the
  length or on where the texts differ.
- **Limits:** at most 32 connections (an extra one is dropped); every connection is destroyed after 5 s without a byte
  (`socket.setTimeout`), so a socket that sends nothing, or stops in the middle of a header, cannot hold one of the 32 for
  longer; 5 s from a complete request to its answer (`503`, then the socket is destroyed); a POST body read only when the
  handler asks and at most 1 KiB, or the limit the handler passes (8 KiB for a finding's dismissal or undo and for adding a note, whose bodies carry a reason or text of up to 2,000 characters; the five action paths accept a body of `{}`; `413` and `Connection: close`; a declared `Content-Length` over the limit is refused without
  reading); header and request timeouts of 5 s, checked once a second (`connectionsCheckingInterval: 1000`; Node's
  default is 30 s), so a header sent a byte at a time, which the idle limit never sees, is closed within about 6 s;
  keep-alive 5 s. `limitMs` replaces the 5 s for the connection, header, request and per-request limits (tests use a
  shorter one).
- **Host:** a request with more than one `Host` header (counted in `rawHeaders`, because the parsed `headers` keep only
  the first) reaches the handler with no host, so it is the same fixed 403 as a wrong Host.
- **Every answer** has `Cache-Control: no-store`, `X-Content-Type-Options: nosniff` and `Content-Length`, and the content
  type the handler names (JSON unless it is a page file); a page file also carries the handler's `Content-Security-Policy` and
  `Referrer-Policy`. No CORS header is ever set. The handler's headers are written first, so none of them can replace one of
  these.
- **What the handler is told of a request:** besides the method, target, peer, port, `Host`, `Origin` and `Cookie`, the
  value of `Sec-Fetch-Site`, `Sec-Fetch-Mode` and `Sec-Fetch-Dest`, whether any `Sec-Fetch-*` header is present, the
  `Content-Type`, and `Authorization`.
- **`listen` never rejects:** `EADDRINUSE` is `{ ok: false, reason: 'in_use' }`, any other error `'failed'`. `close()`
  stops listening and drops every open connection (keep-alive ones included), so a stop is not held up by a browser tab.
- **Stored:** only the token file. Nothing else is written, and nothing is logged here.

Tests: `tests/ports/window.test.ts` (a real server on port 0, the page's files and headers on the wire, the unknown paths).

## windowClient.ts: the client of `prowlet open`

`nodeWindowClient({ timeoutMs? })` is the `WindowClient` port: one `post({ port, path, headers?, body })` to
`127.0.0.1:<port>` with `node:http`, resolving `{ ok: true, status, body }` for any answer (a 403 and a 429 too) and
`{ ok: false }` for no answer, a timeout (3 s for the whole exchange) or a reply over 8 KiB. It exists apart from `fetch` because
`fetch` adds `Sec-Fetch-*` headers, which the service refuses on `/api/proof` and `/api/code`: the request carries only `Host`,
`Content-Type`, `Content-Length` and what the caller names, never an `Origin`. It is a network holder like `window.ts`
(`tests/lint/github-read-only.test.ts`), and it only ever connects to the loopback address.

```text
 prowlet open ─► windowClient.post({ port, path: '/api/proof' | '/api/code', headers?, body }) ─► 127.0.0.1:<port>
                                                                          └► { ok, status, body } | { ok: false }
```

Errors: no listener, a reset or a timeout is `{ ok: false }`, which `prowlet open` turns into "nothing answered on port N";
it never throws. Tests: `tests/ports/windowClient.test.ts`, and `tests/core/open-command.test.ts` against the real server.

## browser.ts: starting a browser for `prowlet open`

`nodeBrowser({ env })` is the `BrowserPort`: `executable(path)` (the file exists and can be run: `access` with `X_OK`, so a file that is present but not executable is not chosen) and `launch(file, args)`, which starts
the program through `launchDetached` in `process.ts`: `spawn` with an argument array, `shell: false`, `detached`, no standard
streams, `unref`, resolving true once it has started and false when it could not (a missing file, no permission). It is
the only code that starts a browser, and `process.ts` stays the only file that imports `child_process`. The program and its
arguments come from `core/browser.ts`; nothing from a request, a page or the environment picks them.

The program gets a minimal environment (`BROWSER_ENV_NAMES`): `HOME`, `USER`, `LOGNAME`, `PATH`, `LANG`, the display and
session variables (`DISPLAY`, `WAYLAND_DISPLAY`, `XAUTHORITY`, `XDG_*`, `DBUS_SESSION_BUS_ADDRESS`) and what Windows needs to start a
program (`SystemRoot`, `windir`, `ComSpec`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `ProgramFiles`, `ProgramFiles(x86)`, `TEMP`, `TMP`), and
nothing else, so `PROWLET_HOME`, a webhook or any other variable stays behind. Tests: `tests/ports/browser.test.ts`.

## links.ts: opening a pull request's link

`nodeLinks({ platform, home, env, browser, programs })` is the `LinkPort`: `open(url, setting)` opens a pull request's link where
`open_links_with` says. It is the only way PRowlet itself opens a link. It uses the browser port's `launch` (a detached
`spawn` with an argument array, `shell: false`, the minimal environment above) and `core/browser.ts` for finding Chrome, so no
shell is ever involved and nothing but the link is put in an argument.

```text
 url ──► exactly https://github.com/<owner>/<repo>/pull/<n> ?  no ─► { ok: false, sentence }, nothing looked up or started
          │ yes
          ├─ default           /usr/bin/open <url>            (Linux /usr/bin/xdg-open, Windows cmd.exe /c start "" <url>)
          ├─ chrome-incognito  <Chrome binary> --incognito <url>
          ├─ chrome-profile    <Chrome binary> --profile-directory=<name> <url>
          └─ command           <program> <arguments, each {url} replaced>   (a plain name is found on PATH; an absolute path is used as is)
```

What the owner can see:

| Case | Result |
| --- | --- |
| The address is not a pull request link | `only a pull request link on github.com can be opened; nothing was started` |
| Chrome asked for and not installed | opens in the default browser; the outcome carries `Google Chrome is not installed, so the link opened in your default browser` |
| The command's program is not found | `the program in open_links_with was not found` |
| The program could not be started | `the program that opens links could not be started` |
| No opener on this system | `this system has no way to open a link; nothing was started` |

`prowlet tui` shows the sentence followed by `; the link is <url>`. Chrome is the installed Google Chrome in a usual place (the same
paths `prowlet open` tries). Tests: `tests/ports/links.test.ts`.

## lockfile.ts: the single-instance lock

`fileLock({ path, processes, selfPid })` is the lock behind `run --once` (and later `start`): `<state folder>/prowlet.lock`
holds the process id and the time that process started. It is written whole to a temporary file and put in place with a
hard link, which fails when a lock exists, so a reader never sees half a lock and two processes cannot both win. A lock
that exists is read and the process asked about with `ps -p <pid> -o lstart=,comm=` (the program's name and start time,
never its arguments); `core/lockfile.ts` decides: live means the process exists, is `node`, `prowlet` or `MainThread` by name, and
started when the lock says. Anything else (no such process, another program, a process id reused later, a file that is
not a lock, our own id from an earlier life) is stale and is replaced, up to three tries. Replacing is done by renaming
the stale file to a unique `.prowlet.lock.<random>.stale` name, checking that the moved file holds the text that was
judged stale, and deleting it; a different file (another process replaced the stale lock while `ps` was being asked,
which takes tens of milliseconds) is linked back at once and the process finds that lock live. Without a usable `ps` the
process id alone is checked (`kill(pid, 0)`). `release` removes the lock only when it still names this process.

```text
 acquire ──► write .prowlet.lock.<random>.tmp ──link──► prowlet.lock     ok: { release }
                                              └─ exists ─► read, ps ─► live  ─► { ok: false, heldBy: pid }
                                                                   └─ stale ─► rename aside, verify, delete, try again
 inspect ──► the same reading, without taking the lock                       { held, pid }
```

`inspect` from the process that holds the lock answers held, with its own pid: the local API (and so the window's health
and inbox) runs inside that process, and the process table's rule that our own id in a lock file is a leftover from an
earlier life would otherwise make a running service report itself stopped. Only a port that has itself acquired the lock
and not yet released it says so; a starter that meets its own id in a file it did not write still finds it stale.

Errors: file system errors from creating the folder or the lock (`EACCES`, `EPERM`, `EROFS`, `ENOTDIR`, `EEXIST`) pass
through with their code; three lost tries in a row throw `LockError` ("the lock could not be taken"). `run --once` turns
each into a fixed sentence (src/README.md, the commands table).

On Linux with Node 24 the main thread is named `MainThread`, and `ps -o comm=` prints the thread name, so a running
PRowlet shows up as `MainThread` rather than `node`; that name is accepted too, and the recorded start time must still
match `lstart`, so a reused process id is still stale. GitHub's Ubuntu runner with Node 24 confirms it: the real-ps test
failed there until `MainThread` was accepted, and passes with it. If it fails again, its message prints what `ps`
answered for the test's own process.

Known limits: between renaming a lock aside and linking it back (two file system calls, no waiting on another program)
a third process could take the lock; the put-back then fails and two processes run, which needs three starters inside
the same few microseconds after a crash. A reused process id that is another Node program (`node`, or `MainThread` on Linux
with Node 24) started in the same second as the old PRowlet looks live; it holds the lock until that process ends. If
`prowlet status` names a process that `ps -p <n> -o comm=,lstart=` shows is not PRowlet, stop the service and delete
`<state folder>/prowlet.lock`. No alerts exist.

## history.ts: the history for `prowlet reset`

`nodeHistory(paths)` is the `HistoryPort` (`app.history`). It names five files and no others: `state.db`,
`state.db-wal`, `state.db-shm`, `prowlet.log` and `prowlet.log.1`, in the state folder.

```text
 readOld    state.db ─► opened read-write (migrations run) ─► the caller's start-up recovery ─► kept finder passes removed ─► WAL checkpoint (TRUNCATE)
              ─► switches read, standing approvals' rows read ─► every handle closed
 moveAside  manifest.txt, then one rename each of the files present
              └──► <state folder>/backups/reset-YYYYMMDD-HHMMSS[-2, -3 ...]/     mode 0700, made fresh (mkdir, never reused)
 carryOver  the rows readOld read ─► the fresh database, one transaction, every approval counted back
```

`present()` and `moveAside` refuse (`MoveRefusedError`) when `backups` or a history file is a symbolic link: a link is never
moved as if it were the file. `backups/` is forced to 0700 whatever the umask or its earlier mode.

`readOld(recover)` never rejects. It returns `none` (no file), `unreadable` (empty, from a newer PRowlet, or damaged: SQLite
reports the file as corrupt or not a database, whether at the open, the checkpoint or the listing), `failed` (anything else:
busy, permission, I/O, or a recovery or listing that failed for a reason other than damage; a reset refuses and moves
nothing) or `read`. Damage found while the recovery runs (or while the store reads its settings: a value that is not JSON
carries the code `sqlite-11`) takes the `unreadable` path too. `recover` is the
service's start-up recovery (a review that died between its approval record and its outcome becomes an unconfirmed
approval), run on the old database before anything is read. The switches are read after the checkpoint, and the rows are
read before anything moves, so the backup is never opened again. Every handle on the old database is closed before it
returns, on every path (a handle left open would later close over the fresh database's `-wal` and `-shm` at the same
path); `openWatchStore` closes its own handle when a migration refuses. The old database is migrated first, so the backup
is in this PRowlet's schema and an older PRowlet cannot open it.

Every `approval_log` row is read (all pull requests), so a later re-review finds that a head was already approved. The other rows that keep an approval watched are those of every pull request with an approved outcome that is not settled, or an
open hold that may be live: an `unconfirmed` hold, or a `held` hold whose head has an `approval_log` row.

A live request for changes of PRowlet's own (a `change_requests` row that is `writing` or `standing`) keeps its pull request watched
as well: the ledger row, the job it points at and the pull request's `head_seen` row are carried, and the copy is counted back
(live requests per pull request) like the approvals. `STANDING_SQL` is a second copy, in SQL, of what the ledger and the head-move
pass call standing; a test runs both over every state a request can be in. The findings and the owner's dismissals of such a pull
request are not carried, so a carried request is cleared by its pull request closing, by being told to stop, or by the next review.

`moveAside(stamp)` writes `manifest.txt` first ("reset in progress", the names), renames the files in, and rewrites it
("reset complete"). A rename that fails puts back what was moved and rejects with `MoveAsideError` (`code`, `left`,
`folder`, `movedCount`); `left` names the files that could not be put back; a file it never moved is not touched. When
something could not be put back (here or in `undo()`), the manifest is rewritten to say the rollback was only partial and
which files are still in the backup folder. `undo()` on a finished move first removes the fresh database (and side files)
made since, then moves the old files back, and returns the names that could not be put back. Nothing is ever deleted except
that fresh database and the manifest of a move that was put back whole. `carryOver(carry)` writes the rows `readOld` read by
the columns both databases have (for a live request for changes, the review record of its job and the live dismissals of its pull request come too, so a later review can still show its problems gone), in one transaction, counts each pull request's open approved rows back against the old
count, and rejects with `CarryError` (`code`, `pull`) after rolling back; it returns how many approvals, requests for changes and pins it wrote.
Everything else in the state folder is not named here, so it cannot move.

## signals.ts: stop requests

`processSignals.subscribe(handler)` adds a SIGINT, a SIGTERM and a SIGHUP listener to the process and returns the function that
removes them; `run --once` and `start` subscribe for the length of the run and turn a signal into an abort (see src/README.md).
Both exit 130 for SIGINT, 143 for SIGTERM and 129 for SIGHUP. A process with no subscriber keeps Node's default, so a signal ends it at once.

## fingerprint.ts: telling two texts apart without keeping them

`sha256(text)` returns the SHA-256 of a text in hexadecimal. It is `Ports.fingerprint`; the core uses it to notice that
another Claude account is signed in without keeping the address or organisation ([../core/README.md](../core/README.md),
"The checks during a wait"). It reads and stores nothing, and has no error.

## sleep.ts: waiting that a stop can end

`systemSleeper.sleep(ms, signal)` resolves after `ms` milliseconds or, at once, when `signal` aborts or is already aborted;
the timer and the abort listener are removed either way, so a stopped `start` leaves nothing running. It is the `sleeper`
member of `Ports`; the loop sleeps only through it, and tests hand in a fake that moves their clock. No alerts exist.

## screen.ts: the full-screen terminal for `prowlet tui`

`nodeScreen()` is the `screen` member of `Ports`. `interactive` is true only when standard input and output are both a
terminal; `size()` is the output's columns and rows (80 by 24 when the output cannot say); `write` is a `quietWriter`
on standard output, so a closed window drops the text. `open({ onInput, onResize })` turns raw mode on (only when
standard input is a terminal), reads standard input as UTF-8 and calls `onInput` with each chunk, calls `onResize` on
the output's `resize` event (the window changed size), and adds a process `exit` handler. The function it returns turns
raw mode off, pauses standard input, removes all three listeners, and may be called more than once. The exit handler
does the same and also writes the restore sequence (colours reset, cursor shown, normal screen back), so a process that
dies of an uncaught exception or `process.exit` leaves the shell usable; `tests/ports/screen.test.ts` kills a child
process that way and checks the sequence was the last thing written. Raw mode turns Ctrl-C into the byte `0x03`, so the
UI reads it as a key; a SIGTERM or SIGHUP still arrives as a signal through `signals.ts`.

## liveTerminal.ts: standard output as a terminal to draw on

`nodeLiveTerminal()` is the `live` member of `Ports`, used by the commands that show their steps
([../core/README.md](../core/README.md#showing-that-a-command-is-working-progressts-progressviewts)). `every` runs a
timer that never keeps the process alive and also redraws on a resize. `guard(restore, job)` calls `restore` on process
exit and on SIGINT, SIGTERM, SIGHUP and SIGQUIT, then sends the signal again so that the process ends by it; when
something else listens for that signal, the guard does nothing and leaves it to that listener. On SIGTSTP it calls
`job.suspend` and lets the process stop, and `job.resume` on SIGCONT, or after 100 ms where nothing stopped it (no shell
with job control). Both return a function that removes every listener they added. `errorTty` says whether standard
error is a terminal too. `foreground` says whether the process is in the terminal's foreground group; Node has no call
for that, so `inForeground` in `process.ts` runs `/bin/ps` and waits for it (at most 1 s). It answers yes
where there is no `ps`, and no when it took too long. `tests/ports/liveTerminal.test.ts` ends a guarded process each way, and runs commands on a
pseudo-terminal with Ctrl-C, Ctrl-D, Ctrl-Z and Ctrl-\.

The terminal port's `ask` answers `null` both for Ctrl-C and for an ended input; `interrupted()` tells them apart.

## terminalOutput.ts: writing when the other end is gone

`quietWriter(stream)` returns the function `src/index.ts` gives the commands as `io.out` and `io.err` (one for stdout,
one for stderr). It adds an `error` listener to the stream and wraps each write: `EPIPE` (a reader such as `head` quit) and
`EIO` (the terminal window was closed, so the next write fails) are swallowed, the text is dropped, nothing is printed
about it, and the run goes on to release its lock and exit with its own code (129 after a closed terminal, when the run sees the signal). Any other write
error is rethrown.

## passLedger.ts and passReclaim.ts: the runs a killed service leaves

`nodePassLedger({ dir, now, servicePid })` keeps one small file per `claude` run in flight in `<state folder>/passes`
(`<startedAt>-<pgid>-<servicePid>.json`, 0600, written whole beside it and renamed, synchronously, so a run is never in
flight without a note). `begin({ pgid, folder, jobId })` writes it and returns the function that removes it; the runner
calls it from the process port's `onStart` (called once, right after the spawn, with the process id, which is the group's id
under `group: true`) and removes the note in a `finally`, so every way a run ends strikes it out. A failure to write or
remove a note never fails the run. `list()` and `discard(file)` are what a start uses.

`reclaimKilledPasses` (`passReclaim.ts`, behind `app.reclaimKilledPasses`) reads the notes and the process table
(`ps -ax -o pid=,pgid=,lstart=`, run with `LC_ALL=C` and `TZ=UTC0` and read as UTC), applies `judgePass`
(`core/passRecovery.ts`), ends every group it found at once with SIGTERM, waits one grace (the process port's 10 s), sends
SIGKILL to what is left and waits up to 3 s more (30 s at most in all, every `ps` call included, however many groups),
removes the
pass's folder with `removePassFolder` (`workspace.ts`: only a `run-*` or `check-*` folder directly under
`prowlet-workspaces`, a real folder of the owner's, the workspace folder itself private and the owner's) and strikes the
note out; a group still there keeps its note and its job is returned as held, so it is not put back in the queue. Then
`removeOldWorkspaceFolders` removes, at most 20 per start and the oldest first, the folders no kept note owns that were last
changed more than `unownedFolderAgeMs` ago (6 hours, or longer when the timeouts are raised). An unreadable process table
ends nothing. `reclaimOrHold` (what the app calls) never rejects: when the cleanup throws it holds the job of every
readable note. `app.passNotes()` counts the notes for `prowlet doctor`. The rules, the diagram and every message are in
[../README.md](../README.md) ("A killed service's leftovers").

## process.ts: the output cap

`nodeProcesses.run` keeps at most `OUTPUT_CAP` (1 MiB) of each output stream, cut on a UTF-8 character boundary, and sets
`truncated` when it dropped any. A run may pass `outputCap` to change that for itself: the review passes pass 32 MiB
(`STREAM_OUTPUT_CAP` in `core/streamRun.ts`) with `endAtCap`, because their standard output carries the text of every file
the model read. The cap is applied as chunks arrive, so no more than the cap is ever held per stream, and the dropped
part is never stored. A run may also pass `stdoutCap` for standard output alone: the review runner gives git's diff the smaller of `max_diff_chars` and the pre-trust scan's diff size, in bytes at four a character, and `git log` the scan's commit size, and ends git there (`endAtCap`). Every other caller (git, `gh`) keeps the 1 MiB default. Turning the collected bytes into text cannot throw out of the run: a string the engine refuses (too long) leaves empty text and marks the stream cut. A truncated review pass fails as
`truncated` and is never read, so a stream cut in the middle can never pass as a complete one.

What the engine does with a review pass's output once it is kept whole is in [../README.md](../README.md#the-stream-the-tool-call-record-and-coverage): one JSON object per line, exactly one `result` line that ends the stream, tool calls recorded, a malformed stream failed closed (a repeated call id, a result with no earlier call, a non-boolean `is_error`) (a call outside Read, Grep and Glob that the sandbox refused is counted and does not fail the pass; one it did not refuse fails it as `forbidden-tool`), and a usage limit read only from the `result` line, `system` lines and standard error (a raw line on standard output that is not JSON is never read), never from the model's text or from tool results. For a person: a refused attempt shows nowhere yet (it is counted for a later gate), and a failed pass shows the failure kind's fixed sentence from that table.

## repoAccess.ts: the clone, the commits and the diff

`createRepoAccess({ processes, programs, env, clonesDir, maxClonesBytes, timeouts, account, remote?, remoteUrl? })` is PRowlet's
own access to a repository, split out of the review runner so that anything that needs a pull request's code at two recorded
commits uses the same rules. The review runner is its first caller and behaves as it did before the split.

```text
 prepare(owner, name, number, head, base)
    ─► clone folder there? no ─► store at or over its cap ─► refused       gh not found / not a valid login ─► refused
                               ─► git clone --bare --no-tags (temporary sibling, renamed in)
                               (one at a time for a folder: who waited finds the clone, and makes no other)
    ─► git rev-parse --is-bare-repository      not "true" ─► refused: the clone is damaged, remove it
    ─► cloneUse.enter(clone)                   counts this use; waits if the clone is being tidied
    ─► head in the clone? yes ─► git update-ref refs/prowlet/hold/<id>-pull <head>   (so every object in use is referenced, against a gc that starts later)
                          no ─► size check ─► git fetch +refs/pull/<n>/head:refs/prowlet/hold/<id>-pull ─► still missing ─► moved (the ref now names another commit) or refused
    ─► base in the clone? yes ─► git update-ref refs/prowlet/hold/<id>-base <base>
                          no ─► size check ─► git fetch <base sha>:refs/prowlet/hold/<id>-base            ─► still missing ─► refused
 release(pull)                             git update-ref -d on the refs this prepare made; cloneUse.leave(clone);
                                            the last use out starts the tidy (below), which release does not wait for
 diff(dir, base, head, max, signal, whole)   git diff <base>...<head>; past `max_diff_chars` (when set) or the 4,000,000 characters
                                       the scan reads ─► diff-past-limit (tells which of the two)
 numstat(dir, base, head)              git diff --numstat -z: how large a diff is, read when a size stops it
 changedFiles(dir, base, head)         git diff --name-only -z; a list cut at the output cap ─► too-many-files
 git(dir, args, options)               one git command with PRowlet's own settings; fetchInto(dir, refspec) adds the size check and the sign-in
```

Past the big-review bar of `[review]` the runner reads again with `whole`: then only `max_diff_chars` and 256 MiB end
the diff, and 64 MiB the list of names.

`prepare` takes one use of the clone and a successful one must be paired with exactly one `release`, after the last read of the clone
(the diff, the file list, the checkout, a question's whole answer), on every path: success, failure, abort. A `prepare` that does not
succeed has already released for itself. `release` never rejects. The review runner releases in a `finally`; a question's context
carries its own `release`, which `answerTurn` calls in a `finally` (and `buildAskContext` calls itself when it ends with no context).

**Every git call on a clone names the clone's git directory.** `git(dir, ...)` runs `git --git-dir <dir> <args>`, never
`git -C <dir>`, and so do the checkout's first call (`workspace.ts`, which asks the clone where its objects are) and the tidy.
The reason is what `-C` does when the clone folder exists but is not a repository: git looks for a repository in that folder, and when it
finds none it walks up the folders above and runs in the first repository it finds. A clone folder inside a home folder kept
in git would then be fetched into, written to by `update-ref`, or read for a diff as if it were the clone. `--git-dir` takes the
folder as the repository or fails (`not a git repository`), so every clone operation on a folder that is not a repository fails and nothing outside the
clone is touched. A missing folder fails earlier for `git(dir, ...)` calls, because the process is started with the clone as its working folder and
the start itself fails (no git output at all, a failed call); only the checkout's first call, which runs from the caller's folder, gets git's own
`not a git repository`. The clone's path is always absolute: the state folder is `$PROWLET_HOME`, which must be
absolute, or the home folder's `.prowlet`, and `stateFolder` refuses a relative home folder (a relative `HOME`) the same way it refuses a
relative `PROWLET_HOME`: one stderr line, exit code 2, before the service or any command starts. Git runs with the clone as its working
folder and would read a relative `--git-dir` from inside it; `createRepoAccess` throws for a clones folder that is not absolute (a defence:
`stateFolder` guarantees it, so it never fires in a running service), and `git(dir, ...)` rejects when `dir` is not
absolute. `git(...)` also rejects a null `dir` on any command but `clone`, and a `cwd` option on any command but `clone`: with no git directory,
the command would run in the working folder (the clones folder, or the `cwd` given) and find whatever repository lies above it. The only calls without it name their own target: `git clone --bare` (the new folder) and
`git init` (the checkout's private scratch repository). The checkout's other commands run in that scratch repository, which
they name through `GIT_DIR` in their environment, with the clone attached as an alternate object store, so none of them
searches upward either. Clones are bare, so a work tree is never needed on one; the only work tree is the checkout's own
scratch folder, written by `checkout-index --prefix`. `nodeWorkspace.checkout(repoDir, ...)` therefore takes the clone's git
directory (for PRowlet's bare clones, the clone folder itself; for an ordinary repository, its `.git` folder). Two gates keep
this true: `tests/lint/clone-git-dir.test.ts` fails on a `-C` in the source or on a new file that starts git, and
`tests/ports/cloneGitDir.test.ts` records every git call of prepare, diff, changed files, release with its tidy and checkout against real git, and runs
the same operations on a damaged clone folder inside another repository, comparing that repository's refs and files before and after.

Every step answers `{ ok: true, value }` or `{ ok: false, failure }`. A failure is `aborted` (a stop request landed during a git
call, never a refusal), `moved` (the pull ref now names another commit than the one asked for), `diff-past-limit`,
`too-many-files`, or `refused` with the sentence to show. The review shows each as its failure kind with that sentence; a question's
context turns each into one of its own notes (see the core README, "Chat context"). The `refused` sentences:

| Sentence | When |
| --- | --- |
| the pull request has no usable commit ids / the pull request has no usable number | `prepare` checks its own inputs: head and base must be 40 lower-case hex digits and the number a positive integer, before anything is started |
| the repository name cannot be used for a local clone | the owner or name does not make a safe folder |
| the clone store could not be measured: not making a new clone / not fetching; check that every folder under the clones folder is readable | measuring the clones folder failed |
| the clone store is at its size limit (<size>): not making a new clone / not fetching; raise [clones] max_gib in config.toml or remove clones you no longer need | the store is at or over `maxClonesBytes` before a clone or a fetch |
| GitHub CLI (gh) was not found on PATH; PRowlet uses it to sign git in to GitHub | no `gh` for the sign-in |
| the GitHub account PRowlet acts as is not a valid login; run `prowlet init` again | no pinned login yet, or it fails the login rule |
| the clone store could not be prepared / the repository could not be cloned | the folder or `git clone` failed |
| git could not check the local clone / the clone of <owner>/<name> is damaged; remove <folder> and PRowlet makes a new one | the bare-repository check failed or said no |
| the pull request could not be fetched into the local clone / the commit is not in the local clone after fetching | the head fetch failed or left the commit missing |
| the base commit is not in the local clone | the fetch by hash left the base missing |
| git printed more error text than the cap allows / git could not make the diff | the diff read failed |
| git could not list the changed files | the name list failed |

The review shows these as `checkout-failed` (`too-big` for the two size failures, `pull-request-moved` for `moved`, `aborted` for a stop), which the
queue, `prowlet status` and the log word as for any failed review. `diff-past-limit` and `too-many-files` are the review's `too-big` sentences;
the question's context says the diff is larger than PRowlet reads, or that the file list is not included.

Git ignores the owner's global and system configuration and the owner's attribute lookup; the sign-in is a credential
helper named for that one command, so the token is never in an argument, a file, the remote address or git's environment. The read-only
gate lists this file as the one that may find `gh`.

## reviewRunner.ts, cloneStore.ts and cloneUse.ts: the review panel on one queued job

`gitReviewRunner({ processes, workspace, programs, env, clonesDir, maxClonesBytes, github, rng, claudeFile?, stateFolder?, remote?, remoteUrl?, warn? })`
returns the `ReviewRunner` that `run --once` and `start` call. For a job it finds PRowlet's own bare clone of the repository (making it
the first time), makes sure the pull request's commits are in it, takes the diff and the list of changed files from git,
reads the pull request's description and commit messages from GitHub (first, before any clone) and calls `runPanel`. `github` is the app's read-only
GitHub and `rng` is the shuffle that hides which lens found what (`systemRng` unless `nodeApp` is given another). `stateFolder` is the state folder (`paths.folder`): every pass is started with a deny rule for it, since no pass has any reason to read PRowlet's database, log or clones (the clones are read by git, never by the model: the model works in a checkout with no `.git`). The checkout is made under the OS temp folder (`TMPDIR`), never under the state folder, and no deny rule covers it: a pass refuses to start (`spawn-failed`) if `TMPDIR` is itself under a denied folder. `nodeWorkspace.checkout` also returns the checkout's real path (`realRoot`) when `TMPDIR` is reached through a link, and a state folder that is a link gets a second rule for its real target (`stateFolderReal`, read at each review). An `outside-read` failure from the panel (the tripwire) passes through unchanged:

```text
 job ─► GET the pull request, GET its commits               the description and the commit messages, data for the intent
                                                               lens; either read failing (after one retry of a 5xx, 429, rate-limit 403 or
                                                               network error), or a commit list that is short or malformed
                                                               ─► failure `pull-unreadable`, no claude; more than 250 commits are read with `git log` from the clone (or too-big past `max_commits`)
                                                               ─► failure `too-big`, before any clone, fetch or claude; so is commit text past what the
                                                                  pre-trust scan reads (500,000 characters in all)
    ─► <state>/clones/<owner>/<name>.git exists?
          no ─► store at or over its cap?   yes ─► failure: the clone store is at its size limit ...
              ─► gh found?                  no  ─► failure: GitHub CLI (gh) was not found ...
              ─► git clone --bare --no-tags --quiet -- https://github.com/<owner>/<name>.git <temporary sibling>
                    ok ─► rename into place          failed or stopped ─► remove the temporary folder, failure
    ─► head commit in the clone?     no ─► git fetch --no-tags --no-recurse-submodules --no-auto-gc --quiet origin
                                           +refs/pull/<n>/head:refs/prowlet/hold/<id>-pull, look again
    ─► base commit in the clone?     no ─► git fetch ... origin <base sha>:refs/prowlet/hold/<id>-base, look again
    ... the panel, then (in a `finally`) release: delete those refs, give the use back, tidy the clone if it was the last
    ─► git diff --no-ext-diff --no-textconv <base>...<head>      over `max_diff_chars` (when set) or over the 4,000,000
                                                                 characters the pre-trust scan reads ─► failure `too-big`, no retry,
                                                                 before any pass (a cut scan is a hit that can never be posted)
    ─► git diff --name-only -z <base>...<head>                   the changed files as git lists them (new path of a rename);
                                                                 a list cut at the output cap ─► `too-big` before any pass, "the pull
                                                                 request changes more files than PRowlet can list for one review;
                                                                 review it yourself"; any other failure ─► `checkout-failed`, "git
                                                                 could not list the changed files"
    ─► capPullText: description `prompt_body_chars`, each commit message `prompt_commit_chars`, all messages `prompt_commits_total_chars`, only when set (cut lines, never inside a character;
                    the intent prompt's labels say when a cut was made)
    ─► runPanel(deps + rng, { repoDir, commit, title, body, commitMessages, diff, changedFiles }, panelOptions, signal)
    ─► the result carries `pullText` (the full text as read) for the publish step's pre-trust scan
```

The panel's options (`PanelOptions`: the total budget for the review and the passes' timeouts) come from the caller, which makes
them from `[schedule] review_budget_usd`; this file adds nothing to them. The workspace (`nodeWorkspace`), the process port and the
`claude` lookup are handed to the panel as they were to the single pass before it: the same sanitized checkout, the same flags,
the same cleaned environment. A review whose description or commits cannot be read is not run, because the intent lens would
otherwise check a description it never saw; the failure is an ordinary one (an attempt is counted, the job stays queued). The commit list is read as the publish step reads it: a read that fails, has a malformed entry, or returns a number of messages that is not the pull request's own commit count fails the review; a pull request with more than 250 commits (the endpoint lists no more) has its messages read with `git log` from the clone once it has the commits (read oldest first, as GitHub lists them; a different count than GitHub reports fails the review as a retryable `pull-unreadable`; output past the scan's commit size, or one message or all together over the scan's sizes, ends it `too-big` before any pass), and one with more commits than `max_commits`, when that is set, ends with the `too-big` failure before anything is cloned, fetched or paid for, and the GitHub reads come first for that reason. `sleep` (a timer by default) is the wait before the one retry.

**Size caps (`pullTextCap.ts`).** Only when the owner sets `prompt_body_chars`, `prompt_commit_chars` or `prompt_commits_total_chars` is the text cut; with none set the lens gets all of it. The author's text has no size limit of its own, so a cap is the owner's choice. Each cut is followed by one fixed line: for a description or a message, that this text was cut there and how many characters were left out and not checked; for the messages past the total, one line counting the messages and characters left out. These are prompt-size caps only: they add no budget, usage limit or count limit, so the default of no budget is unchanged. The panel is given the capped text; the uncut text is returned on the result as `pullText` and the publish step's pre-trust scan reads it, together with its own fresh read of the pull request, so cutting text never hides a steering phrase from the scan.

### A checkout of some files only (`workspace.ts`)

`nodeWorkspace.checkout(repoDir, commit, signal, { only })` takes `repoDir` as the clone's git directory and names it with `--git-dir` (see "Every git
call on a clone names the clone's git directory" above); it writes just the named paths when `only` is given. After `read-tree`
fills the private index, `git ls-files -z` lists it, the list is narrowed to the paths the commit really has (git fails on one it
has not, such as a file the pull request deleted), and `git checkout-index --force -z --stdin` writes them; the paths go on
standard input, NUL separated, so none is read as a pattern or an option. An empty narrowed list writes nothing and the tree is
empty. The sanitizer runs on whatever was written exactly as for a whole checkout: an instruction file or a hidden instruction
name is renamed to its inert name, a link is removed, and anything left fails the checkout. `treePaths` still lists the whole
index, because it reads the index and not the folder. A failure reads as for a whole checkout (`checkout-failed`, `aborted`); when a narrowed write fails, only the paths it wrote are checked for names a file system refuses, so a long name elsewhere in the index cannot turn an ordinary failure into `unreadable-tree`.

### Counting a file's lines (`fileLines.ts`)

`nodeFileLines().lineCount(root, path)` tells the answer engine how many lines a file of a checkout has, so a source that
names a line can be held to one that exists. It resolves the path inside `root` (a path that leaves it is null), reads
only a regular file that is not a link and is at most 8 MiB, and counts newline-ended lines plus a last line with no
newline (an empty file has none). A missing path, a folder, a link, a file with a NUL byte and a file over the bound are all null,
which the answer engine reads as "no such line". Any other file system error rejects.

### What a checkout refuses (`workspace.ts`)

```text
 read-tree ─► ls-tree -r -l (sizes, names) ─► too large or not UTF-8? ─► checkout-index ─► is every path there? ─► tree
                       │                             │ yes: nothing is written                  │ no
                       └─ cut listing                └─ files-too-large / unreadable-tree       └─ unreadable-tree
```

A checkout is bounded. Before
anything is written the sizes and the number of files are added up. More than 2 GiB (`CHECKOUT_MAX_BYTES`) or more than
200,000 files (`CHECKOUT_MAX_FILES`) ends the review as `files-too-large`: one needs-you notice ("the files of this pull
request are too large to check out; review it yourself"), no retry, the breaker untouched. Files that fit those limits
but would take more than a third of what is free on the temporary folder's volume end it as `low-disk` ("not enough free
disk space to check this out: free some space, then run `prowlet review <owner/repo#N>`"): that is the machine's state,
so it is handled like any other failed checkout (its tries, then the circuit breaker). A partial
checkout counts only the files it writes.

A name whose bytes are not UTF-8 ends it as `unreadable-tree`; `ls-tree` is asked with `core.quotepath` on, so the bytes
can be checked. After the write, every written path must be in the folder under that very name, or, when it is not, must
still open a file of its own. On a volume that ignores case or Unicode form (macOS unless set up otherwise), two files,
or a file and a folder (`docs` and `Docs/guide.md`), can be one path, and one is left in place of the other: that is
`unreadable-tree` too, so no pass reads one file for another. Folders that differ only so (`Docs/a.md` and `docs/b.md`)
are one folder there, lose no file and are read.

A name that begins with two dots (`..notes`) is inside the tree; only `..` itself leaves it.

### When a failed checkout is the pull request's fault (`workspace.ts`)

`read-tree` and `checkout-index` failing on a commit that is in the clone is `unreadable-tree` (one needs-you notice, no
retry, the breaker untouched) only when git can be shown to refuse the tree's names; anything else stays `checkout-failed`
and reaches the breaker. After `checkout-index` fails, `git ls-files -z` reads the index `read-tree` wrote: a path
component of 256 bytes or more, or the checkout folder's own path (link-resolved, as the file system measures it: `TMPDIR` often reaches the folder
through a link that adds bytes) plus a slash plus a file's path of the platform's limit or more (macOS's 1,024 bytes, Linux's 4,096), is the pull request's; so is a part of a path that is not plain ASCII and that the volume refuses when a file of that name is tried in the run folder (macOS refuses an unassigned character or a noncharacter). After `read-tree` fails, `git ls-tree -r -t -z`
must still work (the objects are there) and `git read-tree -n`, a dry run that writes no index (it makes and removes only its lock file), must fail too, and a small file must still be creatable in the run folder: a full disk
fails the real `read-tree` but not the dry run. Both listings run with the 64 MiB list cap and are split on NUL
without trimming; a listing that is cut, a timeout or a signal gives `checkout-failed`.

### The state folder's rights (`stateFolderMode.ts`)

`prowlet start` (not a dry run) makes the state folder `0700` when others can enter it, and says so once in the service
log: "prowlet: other users could enter the state folder; it is now yours only (0700)". Only `<home>/.prowlet`, the
folder PRowlet makes for itself, and only when this user owns it: a link, another user's folder, a `PROWLET_HOME`
elsewhere and anything inside or outside the folder are left as they are (`prowlet doctor` still reports them). The
folder is opened without following a link and changed through that handle.

### The clone store (`cloneStore.ts`)

```text
 <state folder>/                      ~/.prowlet, or $PROWLET_HOME
   clones/                            mode 0700
     <owner>/                         mode 0700, lower case
       <name>.git/                    a bare clone; only ever put here by a rename after a successful clone
       .<name>.git.tmp-<12 hex>/      a clone in progress
```

- **Names.** `<owner>/<name>` is checked with the same rules the configuration uses for repositories (an owner of up to 39
  letters, digits and hyphens; a name of up to 100 letters, digits, `.`, `_` and `-`, never `.` or `..`) and lower-cased, so
  no path can leave the folder and `Acme/API` and `acme/api` share one clone.
- **The temporary folder.** A clone is made in the hidden sibling folder and renamed to `<name>.git` only when git exits 0.
  A failed, timed-out or stopped clone has its temporary folder removed before the failure is returned, so a folder PRowlet
  renamed into place is a whole clone. A folder under the final name that a person made or half-deleted is not trusted:
  before every review the runner runs `git --git-dir <folder> rev-parse --is-bare-repository`, and anything but `true`
  (an empty folder, a clone without its `objects` or `refs`) fails the review with `the clone of <owner>/<name> is damaged;
  remove <path> and PRowlet makes a new one`. Nothing is removed automatically: remove the folder and the next review makes
  a new clone. If the process itself is killed mid-clone, the temporary folder stays: nothing
  uses it, it counts toward the store's size, and only a person removes it. If another run renamed a clone into place first,
  the temporary one is removed and the existing clone is used.
- **The size cap.** Before making a *new* clone the runner measures the clones folder (the disk space of every file, as
  `du` counts it, links not followed). At or over `[clones] max_gib` (no limit unless set; the store is not even measured without it) the review fails with the size-limit
  sentence. An existing clone is not refused for its size, only a fetch into it is (below); nothing is deleted automatically, and `prowlet status` shows the size.
  The same measurement runs before every fetch into an existing clone: at or over the cap the fetch is refused with
  `the clone store is at its size limit (20 GiB): not fetching; raise [clones] max_gib in config.toml or remove clones you no longer need`
  (a store that cannot be measured gives `... could not be measured: not fetching; ...`), so a store grows past the cap by
  one fetch at most. The store is measured again after every clone and fetch: one that leaves it at the cap or over is
  said once in the log; nothing fetched is taken away, and the clone is tidied when its review ends, as after every
  review; only a pull request into a branch other than the default one, whose commits are already in its clone, needs no fetch and still runs (a pull request into the default branch fetches the branch tip for `REVIEW.md`, so it is refused too). A tidy (below) keeps the
  clone itself from growing, so the cap is about the number of repositories. The walk reads
  each folder's files in parallel but visits folders one after another and costs about 13 seconds per million files (a
  measured figure; there is no background measurer, so every `status`, every new clone and every fetch pays it). A folder or file that
  cannot be read (not one that vanished meanwhile) makes `folderBytes` throw: `status` falls back to `the clone store could
  not be measured`, and a new clone is refused with `the clone store could not be measured: not making a new clone; check
  that every folder under the clones folder is readable`, as if the store were at the cap.
- **One fetch into a ref at a time.** Every review of a repository fetches the default branch's tip into the same ref,
  and git refuses a fetch while another holds that ref's lock. Fetches into one ref of one clone wait for each other;
  fetches into different refs, or into other clones, run side by side.
- **What a fetch keeps.** Each fetch stores the commit under a ref that belongs to that one `prepare`:
  `refs/prowlet/hold/<id>-pull` (forced, since a pull request can be force-pushed) and `refs/prowlet/hold/<id>-base`, `<id>`
  being 12 random hex digits. Two reviews, even of the same pull request, never share a ref, so one ending cannot take away
  what the other is reading, and no count of who holds what is needed. The refs keep the objects from being collected while
  the review runs. When the head or base commit is already in the clone nothing is fetched, but the hold ref is still written with
  `update-ref`, so every object a review uses is referenced. That protects against a gc that starts after the ref is written: a gc
  already repacking read the refs before, and writing a ref does not refresh an object's age, so one started earlier (by a previous
  service, see below) can still drop an old unreachable head; the review then fails once and is retried with a fetch, and the broken
  hold ref is swept by the next tidy. The pin adds one way to refuse a review that would have run before: when the commits are
  already in the clone, a ref write is now needed, and it fails only when the ref store cannot be written (disk full,
  permissions), with `the commit could not be held in the local clone`. `release` deletes them (`git update-ref -d`), so a clone keeps no ref for a pull request that is done with
  (`refs/prowlet/default`, the default branch's tip, is one ref per clone, overwritten by each review). No branch is moved, nothing is checked out, no submodule
  is fetched and a fetch never runs `git gc` (`--no-auto-gc`). The clone is a full clone, not a partial one, because the engine's
  checkout reads its objects through an alternate and must not trigger a lazy fetch.
- **Tidying a clone** (`cloneUse.ts`, run by `repoAccess.ts`). A review's checkout borrows the clone's objects, so git may not
  repack or prune a clone under a running review or question. Every `prepare` enters the clone (`cloneUse.enter`, one count per
  clone, shared by every part of the service, since the review runner and the chat worker each build their own `RepoAccess`);
  `release` leaves it. The last one to leave starts the tidy in the background and returns at once: a review is never held for it.
  A `prepare` that starts while a tidy runs waits for it, and a stop request or a question's timeout ends that wait at once (the
  `prepare` answers `aborted` and gives its count back). A tidy that has nothing to do takes a moment; one deadline of
  `TIDY_TIMEOUT_MS` (5 minutes) covers everything a tidy does, each git call getting what is left of it, and git is
  asked to end at that point and killed after the process port's 10-second grace, so a waiting `prepare` waits at most about
  5 minutes 10 seconds. The tidy does two things:

  ```text
   leave(clone) ── last user out ──► tidy(clone)
                                       1. delete every ref under refs/prowlet/hold, refs/prowlet/pull and refs/prowlet/base
                                          (what a crash left, and what earlier versions kept: one ref per pull request, forever),
                                          at most 5,000 per tidy, all in one `git update-ref --stdin` call (one rewrite of the
                                          packed refs, not one per ref)
                                       2. git -c gc.autoPackLimit=10 -c gc.pruneExpire=1.day.ago -c gc.autoDetach=false gc --auto
                                          does nothing until the clone has more than 10 packs or git's own count of loose objects
                                          (6,700), then repacks and drops what no ref reaches and is over a day old
  ```

  Why this is safe: nothing in this service is using the clone when a tidy starts or can start while it runs, and the single-instance
  lock (`lockfile.ts`) keeps a second `prowlet` service out. The one-day window guards what the lock does not: a person running git by
  hand in the clone, and a tidy that outlives its service (below). An unreachable object younger than a day is kept anyway, so
  neither can lose an object that was only just fetched. A tidy that fails (git not startable, `gc` exits non-zero or runs past 5 minutes) is written once per clone, per
  service run, to the error stream (`prowlet.log` under launchd) as `prowlet: could not tidy the clone <path> (<reason>); reviews go on`,
  and the next last release tries again. A tidy never fails a review, but it can delay one: a review or question that starts while
  a tidy runs waits for it, normally a moment and at most about 5 minutes 10 seconds. A clone whose tidy ran out of its time (or
  could not start git, even for a moment) is not tidied again for 24 hours, since each try would be killed and a starting review
  would wait for it again; the warning says so. That back-off is per clone, kept in memory and cleared by a restart. The warning
  is given once per clone per run: after it, a different later failure on that clone is not told again in that run. Every git call of the tidy, and of `release`, names the clone with `--git-dir`, and the tidy first checks
  that the folder says it is a bare repository: a damaged clone folder inside some other work tree (a home folder kept in git) is
  skipped with a warning (`the folder is not a bare repository`), never tidied through the repository above it. A clone
  folder that is itself a link to a repository elsewhere is skipped the same way (`the folder is a link`), because that repository
  is not PRowlet's to repack or prune; `release` still deletes the review's own hold refs there, which PRowlet made. A service stopping
  does not wait for a tidy, and nothing ends the `gc` once the service has exited (git runs in its own process group and the
  deadline is a timer inside the service), so it can run on after the service, and after the lock that kept a second service out, until
  it finishes, which for an enormous repository can be longer than 5 minutes. That is safe: a service started meanwhile may begin reviews on the clone while the old `gc` finishes, but `gc` keeps
  every object a ref reaches and every unreachable one younger than a day (a head fetched by the new service is that), replaces
  packs by writing the new one before removing the old, and a reader that finds a pack gone re-reads the list of packs; and git's
  own `gc.pid` lock stops a second `gc` meanwhile. The next tidy finishes any work an interrupted one left.
  What remains of a pull request's objects after its refs go is bounded by time (a day of reviews until the next tidy that finds
  the clone over a threshold), not by how many reviews there have been. Measured on a throwaway clone (40 reviews of one pull
  request, 150 new files each): old behaviour 41 refs, 41 packs, 1,564 KB, and 724 KB even after a full manual `git gc --prune=now`
  because the refs pinned every old head; now 0 refs, 5 packs, 788 KB (a day of dead heads still inside the window), and 136 KB
  once the window passes.

### Signing git in

`git clone` and `git fetch` get `-c credential.helper= -c credential.https://github.com.helper=!<helper>` on their own
command line (the helper is shown below), where `<gh>` is the absolute path found in the cleaned `PATH` (single-quoted when it holds a character the shell would
split on). The first, empty setting drops any helper the configuration names; the second is asked for `https://github.com` alone, so git
gives the token to no other address, whatever a redirect or a submodule names, and asks GitHub CLI, which reads its own
sign-in (`gh auth login`), for the pinned account. The token is never in an argument, a file, the remote address or git's environment: `GH_TOKEN`,
`GITHUB_TOKEN` and `GH_ENTERPRISE_TOKEN` are not passed on, so a token that exists only in one of those variables does not
reach git (run `gh auth login` instead). `GH_CONFIG_DIR` is passed on, since it says where `gh` keeps its sign-in.
`XDG_CONFIG_HOME` is given to `gh` alone: the helper runs `XDG_CONFIG_HOME=<value> <gh> auth token ...` (a shell prefix, so a `gh` path containing `=` still works)
(the value quoted for `sh`), and git's own environment does not hold it, so git never reads files under the owner's
`$XDG_CONFIG_HOME/git`. Commands that stay on this machine (`cat-file`, `diff`) get no helper. If `gh` is not installed, a command that
needs the network fails with the `gh` sentence; a review whose commits are already in the clone does not need it.

The helper is not `gh auth git-credential` (measured with `gh` 2.106.1: that answers with
`GH_TOKEN` when set and otherwise the active account, so a `gh auth switch` would change which account clones as). It is

```text
credential.https://github.com.helper=!f() { test "$1" = get || exit 0; t=$(<gh> auth token --hostname github.com --user=<login>) || exit 1; printf 'username=%s\npassword=%s\n' <login> "$t"; }; f
```

(with `XDG_CONFIG_HOME=<value> ` before `<gh>` when the owner has one): it answers only git's `get`, with the pinned
login's stored token (`gh auth token --user=` ignores `GH_TOKEN` and `GITHUB_TOKEN`, measured) and the login as the
username, and does nothing for `store` and `erase`. The login goes into the shell text only after it passes the login rule
(letters, digits, `-` and `_`, never first `-`), so it needs no quoting; anything else makes the command refuse with
`the GitHub account PRowlet acts as is not a valid login; run `prowlet init` again`, which is also what a command that needs the
network says when no account has been pinned yet (the pin is `null`). The review runner is given the pin as a
function (`account`, the app's current pin), read at each network command, so a pin changed in `config.toml` while the
service runs reaches the next clone or fetch.

### Isolation

The clone is PRowlet's own, so git ignores the owner's git configuration: every command runs with
`GIT_CONFIG_GLOBAL=/dev/null` and `GIT_CONFIG_NOSYSTEM=1` (no `url.*.insteadOf`, no `safe.directory`, no credential helper
of theirs), with `GIT_ATTR_NOSYSTEM=1` and `core.attributesFile=/dev/null` so the owner's global attributes cannot reach
`git diff` (a `* -diff` there would turn every hunk into `Binary files differ` and the engine would review without the code),
with `core.hooksPath=/dev/null` and `core.fsmonitor=false` set on the command line, `GIT_TERMINAL_PROMPT=0`, and
an environment limited to `PATH`, `HOME`, `LANG`, `LC_ALL`, `TMPDIR`, `USER`, `LOGNAME` and `GH_CONFIG_DIR`. Every git call is started in its own session (`group: true`, which is `setsid` on POSIX) with no standard
input, so git has no controlling terminal and cannot ask for a password on the owner's terminal. The commit ids must be 40
hex digits and the pull request number a positive whole number before any git runs. A fetch that succeeds but leaves the
job's head out of the clone, while the review's own ref (`refs/prowlet/hold/<id>-pull`) holds a different commit, returns `pull-request-moved` (the
pull request was pushed to after the job was claimed): the job goes back with no attempt counted. The repository's `REVIEW.md` is read here, and only when `job.baseRef` equals `job.defaultBranch` (compared exactly, so `Main` is not `main`) and is shorter than 255 characters: GitHub's base branch name is cut at 255, so a name at the cap may be a longer one cut to it and cannot vouch for the default branch (a pull request into any other branch makes no fetch and no tree read and gets no block, because its author can write that branch). After the diff and the file list the runner fetches the default branch's current tip with the clone's usual fetch (`git fetch origin +refs/heads/<default>:refs/prowlet/default`, signed in and limited like the other fetches); a fetch that fails ends the review with `checkout-failed` ("the default branch could not be fetched for its REVIEW.md and instruction files") before any claude run. Reading the tip, not the job's base commit, means a fixed file counts when the same job is asked for again. The fetched tip is then resolved to a commit id once (`git rev-parse --verify --quiet refs/prowlet/default^{commit}`; a failure ends the review with `checkout-failed`, "git could not resolve the default branch's tip for its instruction files"), and every later read of `REVIEW.md` and the instruction files names that commit, never the ref: another review of the same repository may fetch into it meanwhile. Then `git ls-tree -z <commit> -- REVIEW.md` and `git cat-file blob <id>` run in the clone
with the same environment, `GIT_SAFE` settings, time limit and output cap as every other call, and the result goes to the
panel as `reviewMd` for the correctness lens alone (`baseReviewMd.ts` holds the rules). The pull request's head is never read for it. No block is made when the default branch has no `REVIEW.md`,
or when it is a symlink, a submodule, a folder, a file with a NUL character in its first 8,000 characters, text that is not valid
UTF-8 (git's output arrives decoded, so any replacement character counts) or only white space. A leading byte order mark is dropped. Text over `prompt_review_md_chars` (when set) is cut there and the block's label says
so. A file past git's 1 MiB output cap arrives cut (git is ended, so its exit code is not zero): that is read as a cut file, capped at `prompt_review_md_chars` when that is set
with the label saying so. Right after the read, before the panel and so before any `claude` run, the whole text goes through the
pre-trust scan as source `review-md`: a hit returns the engine failure `review-md-hit` ("the repository's REVIEW.md has steering or hidden text"), which the run loop ends the job with, no retry, and one `needs_you` notification
naming `REVIEW.md`; none of the file's text is in the result. A git failure on either read (other than the cut above) ends the review with `checkout-failed` ("git could not read the default branch's tree" or "...
REVIEW.md"), because a review that silently lacked the repository's rules would look like one that had them; a stop request
returns the `aborted` failure. The reads write nothing but the one ref `refs/prowlet/default`, so `--dry` changes nothing else about them.

**The repository's instruction files (`repoMemoryRead.ts`).** After the `REVIEW.md` read, for the same pull requests only,
`readRepoMemory` reads the root `AGENTS`, `CLAUDE`, `CONTRIBUTING` and readme files and `.github/CONTRIBUTING.md` from the
same fetched tip, with git only (never the head, never a checkout):

```text
 git rev-parse --verify --quiet refs/prowlet/default^{commit}   ─► <commit>   (cannot resolve ─► the review is refused:
                                                                               "git could not resolve the default branch's tip
                                                                                for its instruction files")
 git ls-tree -z <commit>                  ─► root entries     ┐ every later read names <commit> or a blob id, never the ref,
 git ls-tree -z <commit> -- .github/      ─► .github entries  ┘ so a ref that moves meanwhile cannot mix two trees
 git cat-file blob <id>                   ─► one regular file's text, in fill order, until the budget is spent
```

What each file becomes is decided by the pure half, `core/repoMemory.ts`, and the text rules it shares with `REVIEW.md`
are in `core/gitText.ts`. A listing git cannot give (it failed, or its output passed the cap) makes the kinds it would have
shown `unreadable`: the four root kinds for the root listing, `.github/CONTRIBUTING.md` for the other. A `cat-file` that
fails (other than at the output cap, which is a file too long to scan) makes that one file `unreadable`. None of these
refuses the review; the review's history line names the files. A stop request at any call returns the `aborted` failure. The
result is the files for the finders and a record per kind; when none of the five kinds is in the tip there is no record.

Every git call is run with `endAtCap`: git is ended at once when an output stream passes the cap, not left to its timeout
(2 minutes for local commands, 10 for a fetch, 30 for a clone). The failure sentences, all of kind `checkout-failed`, are
listed with their conditions in [../README.md](../README.md#the-commands); a stop request that is set before, during or just
after any git call (the checks, the clone, both fetches, the diff) gives `aborted` ("the review was cancelled") instead, so
the job goes back with no attempt counted.

## app.ts: the real files behind the commands

`nodeApp({ env, home, processes, clock, selfPid, rng?, warn? })` (`warn` is where a one-line warning from the service goes; `src/index.ts` gives it the error stream, which `prowlet log` shows when the service runs under launchd) builds the `AppPorts` the commands use: the paths
(`<state folder>/config.toml`, `state.db`, `prowlet.lock`, `prowlet.log` (kept under about 5 MB, with its newest part in `prowlet.log.1`: see "logBound.ts") and the `clones` folder; the folder is `~/.prowlet`, or
`$PROWLET_HOME` when that is an absolute path), `cloneStoreBytes` (the store's size, for `status`), `readConfig` (missing, unreadable, or its text, at most 256 KiB), the state database, the lock, GitHub
(read-only, one instance, the token from `gh`), the review writer (`approvalWriter()`: built on first use, one instance, from the same `tokens()` object as `github()`), the process-table session detector and the reviewer above. `src/index.ts`
is the only caller. `workspaceLeftovers` (in `workspace.ts`) counts the `run-*` and `check-*` folders under `<temp>/prowlet-workspaces` and adds up their
disk space, for `doctor`; it returns `null` when a folder cannot be read, never deletes anything, and treats a missing
folder as none.
`makeCheckFolder` makes one fresh empty `check-*` folder under the same root, after the same ownership and permission checks, for the small `claude -p` check that ends a usage-limit wait; the app's `clearCheck` removes it in every outcome, and the check never runs in the state folder. The check is started with the same deny rules as a review pass (it is given `stateFolder`).

`app.askIo(config)` is what the service's chat worker answers a question with, built fresh for each question so a changed `[clones]` or `[timeouts]` applies at once: the process port, the node workspace, the program finder and the caller's environment (the same ones a review pass gets), the state folder and its real path (every question is started with the same deny rule for it), `repos` (a `createRepoAccess` on the clones folder: the same clone, fetch and diff code a review uses, with the `[clones] max_gib` cap and `[timeouts]`), `lines` (`nodeFileLines`) and `emptyFolder` (`makeCheckFolder`, the folder a question with no checkout runs in, removed afterwards). The engine, the store, GitHub and the settings are not part of it: `command-start.ts` adds them.

`app.history` is `nodeHistory(paths)` (see "history.ts" above); `prowlet reset` is its only user. `app.profile` is `nodeProfile(paths.folder, nodeFiles)` (see "profile.ts" below).

`PROWLET_HOME` is the one way to point PRowlet at another state folder (tests and probes use it). The rule:

```
PROWLET_HOME unset or empty (PROWLET_HOME=)  ──► ~/.prowlet   (an empty value counts as unset)
PROWLET_HOME=/abs/path                       ──► /abs/path
PROWLET_HOME=state (anything else)           ──► refused: nothing is read, written or created
```

"Anything else" includes a whitespace-only value and one with a leading space (`" /abs"`): both count as relative and are
refused. A trailing space after an absolute path (`"/abs "`) is kept as part of the path.

A relative value used to fall back to `~/.prowlet` silently, so a person who believed they were working in a separate
folder was reading and writing the real one. Now `stateFolder` throws `StateHomeError` and `run` in `src/index.ts`
turns it into one stderr line and exit code 2 (the usage code), for every command, before any file is touched. The
value is never echoed (it may be odd text). `--help` and `--version` are refused too, because the folder is resolved
before the command is chosen.

```
$ PROWLET_HOME=state prowlet status; echo $?
prowlet: PROWLET_HOME must be an absolute path; it is set to a relative one
2
```

The home folder gets the same check, whatever `PROWLET_HOME` says: a relative home folder (`os.homedir()` returns a
relative `HOME` unchecked) is refused with `prowlet: the home folder must be an absolute path; HOME is set to a relative
one` and exit code 2. Without `PROWLET_HOME` the state folder hangs from it; with one, the service file, the review
process's `HOME` and `gh`'s working folder still come from it. So the service never starts with a relative clones
folder or a relative home for those.

## profile.ts: the owner's notes folder

`nodeProfile(stateFolder, files)` is the `ProfilePort` behind `app.profile`: four calls (`read`, `write`, `append`, `list`) on names
relative to `<state folder>/profile/`, such as `repos/acme__api.md` or `log.md`. It is built over the same `files.ts`
port as `init` and so inherits its whole-file writes.

```text
 core/memoryStore.ts ──► ProfilePort ──► profile.ts ──► files.ts (writeAtomic, append, inspect, readStrict, listStrict)
                                             └─ <state folder>/profile/            mode 0700, made on the first write
                                                  ├─ repos/<owner>__<name>.md      mode 0600
                                                  └─ log.md                        mode 0600
```

- `write` goes to a temporary file beside the target, is flushed and renamed over it, so a crash leaves the old file or
  none, never half of a new one; the folders it makes are readable by the owner only. A folder that already exists keeps
  its permissions. `append` adds text to the end of a file (making it, mode 0600) without rewriting what is there; the
  log uses it.
- `read` answers `undefined` for a file that is not there, and only for that: any other failure (a permission error, say)
  rejects with the system's code, so a folder the owner cannot read is never "no notes". The text must be valid UTF-8, else
  the call rejects with `EBADUTF8` and nothing is replaced. Before every call the port looks, without following links, at
  `profile/` and at each folder between it and the file: one that exists and is not a folder (a symbolic link, say)
  rejects with code `ENOTDIR`. A file that exists and is not a plain file (a symbolic link, a folder) rejects with code
  `ENOTFILE`, for `write` and `append` as much as for `read`. A file with more than one hard link rejects `write` and
  `append` with `EMLINK`, so nothing is changed through a symbolic or a hard link. The state folder above `profile/` is not
  checked. These checks use `files.ts`'s `inspect`, `readStrict` and `listStrict`, which differ from `stat`, `read` and
  `list` only in not turning a failure into "nothing there".
- Every name is checked first: any empty, `.` or `..` segment rejects with code `EINVAL` before the disk is touched, so a
  name cannot leave the folder.
- `list` gives the names of the plain files in a folder, sorted, and an empty list when there is no such folder; a
  folder or a link in it is left out.

`prowlet reset` moves the history files only and never touches `profile/`. What the files hold, and every refusal the
commands print, is in [../core/README.md](../core/README.md#prowlet-remember-and-prowlet-memory-command-memoryts-memorystorets).

## files.ts, terminal.ts and the service files

`init` and `service` write four kinds of file, all for one user and none outside these places:

| File | Written by | Mode | Contents |
| --- | --- | --- | --- |
| `<state folder>/config.toml` | `init` | 0600, in a folder made 0700 | the settings (the webhook address can be a secret) |
| `~/Library/LaunchAgents/dev.prowlet.service.plist` | `service install`, `init` (macOS) | 0644 | the LaunchAgent that runs `prowlet start` |
| `~/.config/systemd/user/prowlet.service` | `service install`, `init` (Linux) | 0644 | the systemd user unit that runs `prowlet start` |
| `<state folder>/prowlet.log` | launchd or systemd append to it; PRowlet only truncates it, in place (`logBound.ts`) | the manager's | the service's output (the state folder is `~/.prowlet`, or `$PROWLET_HOME`) |
| `<state folder>/prowlet.log.1` | `start`, through `logBound.ts` | the log's own | the newest part (up to 1 MB) of the log as it was at its last cut |

`files.ts` writes a file whole or not at all: the text goes to a temporary file in the same folder (created exclusively with
the final mode, then `chmod`ed in case the umask cleared a bit), is flushed, and is renamed over the target; on any failure
the temporary file is removed and the old file is untouched. `remove` deletes one file and ignores a missing one. `stat` says whether a path is a file, a folder or something else
(a link is `other`, never followed) and gives its permission bits, or `undefined` when nothing is there; `realpath` resolves every link (or gives `undefined`), and `doctor` uses `stat` then
`realpath` and `stat` again for the modes of `config.toml` and the state folder. PRowlet
removes only a startup file whose marker (`Written by prowlet service install`) is the whole second line of a plist or the whole first line of a unit. `terminal.ts` asks one question
at a time through `readline` (`init --webhook -` reads its one line the same way, with no prompt); `interactive` needs both standard input and standard output to be a terminal, so a pipe, cron
or a script never waits.

Programs the setup commands start, always through the process port by file and arguments: `gh auth status --hostname
github.com`, `claude auth status`, `claude --version` and `claude --help` (`doctor` only), `launchctl print|bootstrap|bootout|kill SIGTERM|kickstart`, `systemctl --user daemon-reload|show|is-enabled|enable
--now|restart|disable --now`, and `loginctl show-user <user> --property=Linger --value` (read-only; lingering is never turned on). None of them is asked for a token. Tests use in-memory files, a scripted terminal and a fake
process port; nothing in them touches `~/Library/LaunchAgents`, `~/.config/systemd` or a real service manager.

## logBound.ts: the service log's limit

launchd and systemd append everything the service prints to `<state folder>/prowlet.log`, and nothing else shortens it.
`boundLog(path)` (`app.boundLog()`) does, and `start` calls it when its loop first turns and then at most once a day.

```text
 prowlet.log  > 5 MB ?  ─ no ─► left alone (a missing log is fine too)
        │ yes
        ▼
 read its last 1 MB, beginning at the first whole line
        ▼
 prowlet.log.1   written whole beside itself and renamed over the old .1   (the older .1 is gone)
        ▼
 prowlet.log     truncated to nothing in place: same file, same inode, never renamed or replaced
```

Right after a cut the two files hold about 6 MB at most; between looks (up to a day) the log grows by what the service prints, so it can pass 5 MB by up to a day's output. `.1` is always the newest part of the log as it was at the last cut.

Why truncating in place is safe: the writer holds the file open and appends. systemd's `StandardOutput=append:` is
documented to open it for appending, and launchd's `StandardOutPath` does too: on a running macOS service the log's
two descriptors (standard output and error) carry the append flag (`lsof +fg` shows `AP`), measured on 2026-12-21.
The tests use a child process that writes as an `O_APPEND` writer. An appending writer's next write lands at the new end, so no hole of zero bytes is left. The one loss
is a line written between the moment the size is read and the truncation: the time the 1 MB read and `prowlet.log.1`'s
write, flushes and rename take (measured on 2026-12-21 on a laptop disk: 5 to 16 ms for the whole cut of a 7 MB log; a slow
disk makes it longer). `.1` holds the bytes as they are, so text that is not UTF-8 is not altered, and it begins at a whole
line or, when the kept part has no newline, at a whole character. The file is never renamed, because the
writer would go on writing to the renamed file.

The file is opened with `O_RDWR | O_NOFOLLOW`, and the handle must be a plain file with the same device and inode as the
first look, so a link or another file put at the path in between is refused with nothing touched. The identity is the device and the
inode, so a file made after the original was deleted can share its inode on some file systems; the refusal of a link rests on
`O_NOFOLLOW`, and a regular file at the same inode is a file the owner's own account wrote. The kept part begins at a
whole line: when the byte before it is a newline the first line is kept; when it has no line to begin at (no newline, or a
single line longer than 1 MB whose newline is its last byte) it begins at the first whole character, so `.1` is never empty.

Errors: the log is a link or not a plain file, or was replaced between the look and the open (rejects: "the service log is not a plain file", nothing touched), `.1`
cannot be written (the log is left whole), or any other file error. `start` catches each, prints once per run
`the service log could not be shortened: <path> may keep growing` (never the error text) and tries again the next day.
Tests: `tests/ports/logBound.test.ts` (real files and a child process appending while the cut runs) and
`tests/core/start-command.test.ts` (the daily look and the one line).

## watch-runner.ts

`runWatcher({ pass, rng, signal })` calls the pass, then waits `nextDelayMs(...)`: GitHub's `X-Poll-Interval` after a
good pass, a doubling, jittered back-off after a failed one, so a signed-out token or a network outage is retried at a
gentle pace and never spins. It stops when the signal aborts (the wait ends at once). `sleep` is the real timer.

Worked example, a signed-out `gh` (`auth` failures): waits of about 5 min, 10 min, 20 min, 40 min, then 1 hour each,
and the first good pass after a `gh auth login` returns to 60 seconds.

The notifier's channels (`notifier.ts`, `notifyMacos.ts`, `notifyWebhook.ts`) are described in [../NOTIFIER.md](../NOTIFIER.md).

The notification outbox is part of the store: `raiseNotification` (null when the episode was already raised),
`listUnsent` (not sent, not dry, not waiting for a retry), `countUnsent`, `countGivenUp(maxAttempts)` (rows recorded after that many failed sends, not dry, still stored), `markSent`, `markHandled` (nothing to send to:
recorded as handled and never reminded about), `markSendFailed` (a retry, then `gave_up` at the limit, also never
reminded about), `listWaiting` (not the rows of the `request_adopted:` episode, which wait on nobody), `listTouchSweep(now, limit, firstLookAfterMs)` (untouched `draft_ready` and `needs_you` rows about a pull request that are already `reminded`, not dry, whose touch check is due, or, never checked, that were sent at least `firstLookAfterMs` ago; never-checked first, then the oldest check, then id; no new column or index), `markTouched`, `raiseReminder` (marks the item reminded, only while it is still untouched since it was sent, and writes its
`reminder` row in one transaction, so a reminder is never raised twice), `deferTouchCheck`, `listRecent`, `listInboxCandidates(limit)` (the inbox's waiting rows by SQL, the newest `limit`, whatever the touch-retry or reminder state) and `listSupersedingNotifications(candidates)` (for each candidate's pull request, the non-dry, non-reminder rows newer than its oldest candidate, by SQL over the notifications table, with no new index). The ports
the sender needs are `Ports.notifier(settings)` (the real one is `createNotifier`; `start` calls it with the `[notify]` settings in force at each send, so a change in config.toml applies without a restart) and `Ports.deadlines` (the real one is
`systemSleeper`, a separate sleeper so a send's time limit never moves the loop's clock in a test).

## claudeSessions.ts

`psSessionDetector({ processes, selfPid, own? })` answers one question for the scheduler: is a Claude Code session of the
owner's open? It runs `ps ax -o pid=,ppid=,pgid=,comm=` (first `/bin/ps`, then `/usr/bin/ps`, a fixed environment, a
five-second timeout) through the process port and hands the table to the pure core
([../core/README.md](../core/README.md#the-scheduler)). It asks for process, parent and group numbers and each program's
name only: never `args` or `command` (another program's arguments can hold a secret), never the environment, and it
does not look in `~/.claude`. On macOS `comm` prints the process's argv[0], not the path of its executable; argv[0] is
the one part of another process's command line that is read. It stays in memory for the length of one check and is never
stored, logged or printed. Because a process chooses its own argv[0], any program can appear as `claude` by naming itself
so (it would then hold reviews); that is accepted, since the check only decides whether to wait.

```text
 ps ax -o pid=,ppid=,pgid=,comm=         100  10 100 node                    PRowlet
        │                                 200 100 200 claude                 its review (own group: not counted)
        ▼                                 300  10 300 /opt/bin/claude        the owner's: counted
 parseProcessTable ─► interactiveState ─► 'open'
```

| Answer | When |
| --- | --- |
| `open` | a `claude` that is not PRowlet's own (not PRowlet's process, a recorded process id or group, or a descendant of those) |
| `closed` | the table was read and holds none |
| `unknown` | `ps` is missing at both paths, exits non-zero, times out, is cut off, or prints something that is not a table (a minimal container image, BusyBox) |

The caller decides what `unknown` means (the setting `interactive_unknown`, default: not open). Limits: only the name is
seen, so a `claude` that runs as `node` (an npm install on some systems) is invisible; on the owner's Mac, `comm` (argv[0]) of the VS Code extension's Claude processes ends in `/claude`, so they match (15 or
more were running when this was measured); a native install's versioned binary under `claude/versions/` is matched too; a `claude` started by the owner with `-p` for something else counts as open, and so does a
session sitting idle in a terminal or an editor panel, because the table cannot tell busy from idle. The check is off by default
(`wait_for_interactive = false`); `true` turns it on. On macOS `comm` prints argv[0], so the VS Code extension's
native `claude` binaries match and an open editor panel holds reviews; on Linux (procps) `comm` is the kernel's
15-character name, so a native install may show as a version string or as `node` and be missed; and when PRowlet runs
inside the owner's Claude terminal, that terminal's `claude` is its ancestor, not its own, so the state is open for ever.
Recorded process ids and groups are pruned against each table: one that is gone, or whose process is not a `claude`, is
not treated as PRowlet's own.

## lookupServer.ts, lookupProgram.ts: the lookup tool server

`prowlet lookup-server <run folder>` is a hidden command (in no help) that `claude` starts for one pass when
`[review] lookups` is on. It opens neither PRowlet's state nor GitHub. It reads `facts.json` in the folder
(`WorkspacePort.shareWithLookups` writes it, mode 0600, with where the clone's objects are; it is removed with the run
folder), answers line-delimited JSON-RPC on standard input and output one request at a time, and writes nothing else to
standard output. A line over 256 KiB is dropped. It ends when its input closes, on SIGINT or SIGTERM, or when the
process that started it is gone: the running git is ended and the tool calls still waiting are dropped. git is not started in a group of its own, so it ends with the pass. `PROWLET_LOOKUP_TOOLS` names the pass's tools; it
lists and answers no others. `PROWLET_LOOKUP_HISTORY` is `marked` or, for anything else, bare: how the history tools
show the pull request's own commits (see `core/README.md`, "Lookups"). `lookupProgram.ts` says how it is started: the running Node on `bin/prowlet.mjs`. What the
tools answer is in `core/lookupServer.ts`.

```text
printf '{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n' | PROWLET_LOOKUP_TOOLS=git_log prowlet lookup-server <run folder>
```

## Tests

`tests/ports/` runs these against fakes and real SQLite; `tests/lint/github-read-only.test.ts` reads the source and
fails if a write method or write endpoint appears anywhere in `src` outside the review writer's four routes (and the
notifier's one webhook POST).
