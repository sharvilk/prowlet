# Security policy

How to report a vulnerability in PRowlet, what is in scope, and which versions get fixes.

- [Reporting a vulnerability](#reporting-a-vulnerability)
- [What is in scope](#what-is-in-scope)
- [What is taken out of everything that leaves](#what-is-taken-out-of-everything-that-leaves)
- [The local API](#the-local-api)
- [Supported versions](#supported-versions)
- [What to expect](#what-to-expect)

## Reporting a vulnerability

Report a suspected vulnerability **privately**, through GitHub's private vulnerability reporting: on this repository's
Security tab, choose **Report a vulnerability**
([open a private report](https://github.com/sharvilk/prowlet/security/advisories/new)). That is the only way to report
one. No email address or other contact is published, and a report sent anywhere else may never be read.

Never open a public issue, pull request or discussion for a security report, and do not post a proof of concept
anywhere public before a fix is out.

Include what lets the report be reproduced:

- the PRowlet version (`prowlet --version`), the macOS version and the Node version;
- what an attacker needs to control (a pull request's text, its diff, a file in the repository under review, the
  repository's `REVIEW.md`, a webhook address) and what they gain;
- the smallest pull request, file or command sequence that shows it, and what you expected instead.

Do not put a real token, a private repository's code or anyone else's data in a report.

## What is in scope

PRowlet is a command line and a background service that reviews pull requests with the owner's own `claude` and leaves
a private pending draft review on GitHub, or, only on a repository the owner names with `publish = "post"`, posts a
Comment review. A report is in scope when it concerns:

- **The command line**, `prowlet` and its files in `~/.prowlet`: a way to make a command read or write outside the
  folders it owns, run a command it should not, or print a secret.
- **The background service**, the macOS launch agent: a way to leave a token, a credential or a secret in the service
  file or in a log, or to make the service run something other than PRowlet.
- **The pre-trust scan**: a pull request title, description, commit message, diff or `REVIEW.md` that steers the
  review, or hides text from it, and gets past the scan that sends such a pull request to its owner without a draft.
  One ordinary text is deliberately not stopped, and only in the title, the description and the commit messages: a
  zero-width space whose literal previous character is an `@`, followed by a name (how a bot writes a name without
  mentioning anyone). "say nothing" stops a review in every use, as it always did. A repository's own instruction file
  loses only the flagged paragraph; a hidden character in one drops that file, and the review goes on without it. A
  hidden character in a line a pull request adds to a changed file does not stop the review, with two exceptions
  (below): in the diff the model is shown it as a visible mark that names it (`<U+FEFF>`), the posted review says where
  it is, and that pull request is never approved. The two exceptions are the tag characters (U+E0000 to U+E007F, apart
  from the England, Scotland and Wales flag emoji, which are built from them) and the variation selectors 17 to 256
  (U+E0100 to U+E01EF), which can spell a whole hidden text: they stop the review wherever the scan reads them, which is
  the title, the description, commit messages, file names, `REVIEW.md` and added lines (a repository's own file that
  holds one is left out whole). The scan does not read context lines, removed
  lines, hunk headers or files git treats as binary. A hidden character in the title, the description, a commit
  message, a file name (read as the real name, not git's escaped spelling) or `REVIEW.md`, and one that is part of
  steering text, stops the review too. A review pass that opens a file with its read tool sees the raw character, not
  the mark; that is harmless, because every class that can spell text stops the review, an order split by any other
  class stops it too (the scan reads the line with the character removed and again as a space), and a pull request
  with a hidden character in an added line is never approved. A way past the scan
  using any of these, a way to make the allowance hide an order, or a hidden character in an added line that the model
  is shown unmarked in the diff or that does not keep the pull request from being approved, is in scope.
- **The review sandbox**: a way for a review pass to read a credential folder or any path outside its checkout, or to be
  given a file that a pull request's text only names.
- **The lookup tools** (`[review] lookups`, off unless set): a way to make one read anything but the history of a file
  of the commit under review and what PRowlet read for that review, run a program or reach the network (also through the
  repository's or the clone's configuration, attributes or hooks), see the GitHub token, write anywhere, or get a
  comment, a log, or the author, date or message of one of the pull request's own commits to the refuter, or show one of
  those commits to another pass unmarked. A comment, review, log or commit message that steers a review and gets past the
  scan, or a secret shown in part or whole, is in scope too. Names, dates and messages of commits already on the base are
  shown to every pass with tools, the refuter included. The tools are served by a process `claude` starts for one pass, which speaks only on its pipes.
- **The publisher**: any way PRowlet could approve a pull request while a gate does not
  hold (the switch in code, the repository's `approve` and `publish = "post"`, the owner's switch, the pull request's state, the last look),
  approve one it should not (a request that came through a team may be approved: that is intended), request changes where it should not (no opt-in, a finding that is not confirmed or below the configured level, a second request on one pull request, while a gate does not hold), post a
  review on a repository whose `publish` is not `post` on its own (or while PRowlet is paused), or write to GitHub beyond
  its review calls, the dismissal of its own approval and the owner's own Post of a draft as a Comment. The owner's own
  click on Post, or the `P` key of `prowlet tui` and the `y` that answers its question, is allowed on a repository left on `publish = "draft"`, because it is the owner choosing to send their
  own waiting draft; it is refused when the repository is switched off, PRowlet is paused or switched off by an
  administrator, or the signed-in account is not the pinned one.
- **The approval and its withdrawal**: any way to make PRowlet dismiss a review that is not its own approval or its own
  recorded request for changes, to make it approve a head twice, to leave an approval standing after the head moved, the
  owner told it to stop, or the pull request closed, or to leave a request standing after it should have been taken back
  (a fix, the owner's dismissal, the repository's setting, a close).
- **The local API**: any way for a web page, another user or another program on the network to read what the API serves
  without the token, to write through it, to reach it from outside 127.0.0.1, to make it send the GitHub token, or to hold
  the service's review loop up (see [The local API](#the-local-api)).
- **What leaves your Mac**: a way to make anything PRowlet posts or sends carry a secret or one of the facts listed in
  [What is taken out of everything that leaves](#what-is-taken-out-of-everything-that-leaves).
- **The published package**: a file in the npm tarball that holds a secret or a private path, or a release that does not
  match its source.

Out of scope: a flaw in `claude`, `gh`, GitHub or npm themselves (report it to them); an attack that needs control of
the owner's machine or account already; the quality of a review's findings; denial of service by a very large pull
request that PRowlet refuses with a clear message.

## What is taken out of everything that leaves

A review is written by a model that reads files on your Mac, so what it writes can name your Mac. PRowlet replaces the
following with `REDACTED-<kind>` in every finding, again in what it is about to write to GitHub, and in webhooks,
notifications, kept failure output, `prowlet log`, `prowlet status` and `prowlet doctor --share`:

- secrets in the shapes it knows (keys and tokens of common services, private keys, passwords in `name = value` form);
- your home folder, your temporary folder and PRowlet's state and config folders, wherever one of two parts or more
  stands, and the folder names Claude Code makes from them;
- home-folder paths of any computer (`/Users/<name>`, `/home/<name>`, `~/...`), macOS temporary folders,
  `-Users-<name>-...` folder names and a name such as `<Name>s-MacBook-Pro`;
- a volume one of those folders of yours lies on;
- your computer's name, when it can only be yours (a possessive before a Mac's model, as macOS names a new Mac, or what
  looks like a serial number); any other name only as `user@name`, `name.local`, `HOSTNAME=name` or
  `"hostname":"name"`;
- your account name in `USER=`, `LOGNAME=`, `uid=501(name)` and before `@` of your computer.

Your account name alone in a sentence is not searched for, and neither is any other name of your computer, such as
`riley-mbp`: accounts and computers are called `dev`, `mac` or `max`, and a review must be able to use those words.

A file of a review's checkout is named by its path in the repository. The path a finding is on, when the change or its
commit holds that file, and PRowlet's own links to files, stay as GitHub already shows them; the same words written in a
sentence are replaced. Such a replacement rejects no review and holds no approval back.

The limit: these are your Mac's own facts and known shapes, not a proof. A fact or a secret in a shape that is not
listed passes, and so can text that is encoded in an unusual way or written with look-alike characters. Posting a draft
you edited on GitHub checks its body for secrets, not its line comments. A way to get any of the listed things out of
PRowlet is in scope.

## The local API

`prowlet start` serves the PRowlet window (a static page) and JSON on `127.0.0.1`, read-only apart from twelve actions (pause, resume, ask for a fresh review, dismiss, dismiss a finding, undo that, post a waiting draft as a Comment, keep a note, remove a note, dismiss a finding while keeping its reason as a note, ask a question about a reviewed pull request, and cancel one), for the window and the menu bar
that comes next. Its threat model:

- **Who may call it:** this Mac, and only a caller that holds a session. The install's token is 32 random bytes in
  `~/.prowlet/window-token` (mode 0600), kept across restarts (it signs the window's session cookie), replaced by `prowlet window sign-out`, and replaced by the service itself when the file goes missing or stops being the owner's private regular file (the service refuses a symlink and reads the file without following links, and keeps no window session while `~/.prowlet` does not belong to the owner with no access for others (`chmod 700 ~/.prowlet`)). It never goes to a browser. `prowlet open`
  reads it and gets a **one-time code** from the service (32 random bytes, valid 60 seconds, usable once, at most 4 waiting,
  kept in memory). It writes a **launcher file** (`window-open-<id>.html`, mode 0600, the id an HMAC of the code keyed by the token, so the file name, which another account can see on the browser's command line, reveals nothing about the code) into the state folder, which it
  first checks belongs to the user with no group or other permission bit (if the state folder is a symlink it follows it and checks the folder the
  link leads to; it reads the token with the service's own reader, which opens the file once without following links or waiting on a pipe, and refuses with
  a sentence otherwise), and starts the browser at that file. The file holds a form that posts the code to `POST /open`;
  the service spends the code and answers `303` to `/` with a signed session (`v1.<issue time>.<HMAC-SHA256 of the time keyed by the token>`; a renewed one also carries, signed, when its window signed in; kept
  nowhere, valid 400 days, the longest a browser keeps a cookie, and renewed while the window is in use) in an `HttpOnly; SameSite=Strict; Max-Age=34560000` cookie.
  Every `/api` request needs a session whose MAC matches, compared in constant time. A restart ends every code but no
  session. The old swap of the token itself for a session was removed: nothing needs it any more.
- **What a copied session cookie can do, and for how long.** It opens every `/api` route from a program that can send
  the headers a browser would, until `prowlet window sign-out` runs, or the token file goes missing or loses its privacy
  (any of which issues a new token and refuses every earlier cookie), or 400 days pass without anyone using it. Using a
  copy renews it, as it does the original. It survives a restart, an upgrade and a reboot. **Run
  `prowlet window sign-out` if you think one was taken.**
  - _Who can take one._ A program that reads your browser's own files runs as you, and can read the token file too, which
    never expires: whoever has that file can mint codes and sign cookies (backups of it count). Two others may be unable to
    read your files and still get a cookie. A browser extension that you allowed to read cookies on every site, or at
    `127.0.0.1`. And another web server on this machine: a browser sends a `127.0.0.1` cookie to every local port, so a server your browser visits
    at `127.0.0.1`, also one in a container or of another account that cannot read your files, is handed the cookie. This
    is why the cookie is `HttpOnly` and `SameSite=Strict` and every API route also checks `Sec-Fetch-Site`, `Origin` and
    `Host`; those checks stop web pages, not such a program.
  - _What the limit of 12 hours without use did_ (up to 0.1.0-beta.23). It ended a copy nobody used for that long, for
    example one in a log file. It never stopped a program that kept using its copy. A cookie which that limit had ended
    works again after the upgrade while the token is the same, so sign out once after upgrading if a copy may lie around.
- **`POST /open` is a top-level form navigation only.** It accepts a request only when `Sec-Fetch-Mode` is `navigate`,
  `Sec-Fetch-Dest` is `document`, `Sec-Fetch-Site` is `cross-site` (the launcher file) or `same-origin` (the page's own
  form for a pasted address), `Origin` is `null` or the page's own origin, the content type is a form and the body is one
  `code` field. A script's `fetch` always carries `Sec-Fetch-Mode: cors` or `no-cors`, so a script cannot redeem a code
  by `fetch`. **This does not stop another site from submitting such a form:** measured in headless Chrome, a form
  inside a sandboxed iframe on another site (`sandbox="allow-forms allow-scripts allow-top-navigation"`, target the top
  window) sent exactly the launcher file's headers (`Origin: null`, `Sec-Fetch-Site: cross-site`, mode `navigate`,
  destination `document`) and passed every header check. What protects the endpoint is the code: a code exists only for
  the holder of the token (it is minted by `POST /api/code`, which needs the token, and only the owner can read the token
  file), works once and lasts 60 seconds, so another site has no code to put in the form and cannot sign anyone in with
  its own. The values the real requests carry were measured in headless Chrome: the launcher file's form sends `Origin:
  null` with `Sec-Fetch-Site: cross-site`; the page's own form for a pasted address sends `Origin: null` too (the page's
  `Referrer-Policy: no-referrer` makes the browser omit its origin) with `Sec-Fetch-Site: same-origin`. Both are
  accepted, and so is the page's own origin as `Origin`. Two requests are deliberately reachable as top-level
  navigations, from any site: `POST /open` (above) and `GET /`, which is how the browser follows the redirect after a
  redeem (Chrome marks it cross-site because the chain began on a file); the page holds no data and cannot be framed.
- **What another account on the same Mac can and cannot see.** macOS lets any user read other users' process arguments
  (measured here: arguments were visible for 62 of 217 processes owned by other users). With `prowlet open` the browser's
  command line holds only the path of the launcher file, not the code. The other account can read that path, cannot read the
  file (the file is 0600 in a 0700 folder) and cannot read the token file. It can still see that a browser was started,
  and it can connect to the port, but it holds no code and no session, so every `/api` request and every redeem is refused.
  The service removes the file the moment it spends the code, and `prowlet open` returns as soon as the file is gone (it waits
  10 seconds at most, then removes the file itself); the next `prowlet open` and the service's start remove
  any that a Ctrl-C or a crash left. `prowlet open --print` prints an address with the code to the terminal; that is safe only
  where nobody else can see the terminal (or in your own terminal and browser, pasted at once), because anyone who sees the
  address first can use it for 60 seconds. When you paste it, the page removes the code from the address and posts it
  itself; the address stays in the browser's history until then.
- **The code endpoints are for the command line only:** `POST /api/code` needs the token in an `Authorization: Bearer`
  header, and it, like `POST /api/proof`, refuses any request that carries an `Origin` or any `Sec-Fetch-*` header, which a
  browser always adds to a request a page makes (a page cannot remove or forge them). So no page, this one included, can
  ask for a code, even with a token it somehow had.
- **The server proves itself before the token is sent:** `prowlet open` first sends a random nonce to `POST /api/proof`
  (no token) and expects the HMAC-SHA256 of it keyed by the token, which only a program that holds the token can compute. If
  the answer is wrong, because another program holds the port, it prints a sentence and sends nothing more: the token is never
  put in a request to an unproven server. A new nonce every run means a recorded proof cannot be replayed.
- **The page:** `/`, `/window.css`, `/app.js`, `/render.js` and `/favicon.svg` are a fixed list of five files read into
  memory when the service starts; no part of a request reaches the file system. They are served without a session (they hold
  no data) with `Content-Security-Policy: default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`
  (no inline script or style, nothing from another origin, no framing, forms only to this origin), `Referrer-Policy: no-referrer`,
  `X-Content-Type-Options: nosniff` and `Cache-Control: no-store`. The page builds everything from data with text nodes,
  never `innerHTML`, so a pull request title or a repository name is only ever text, and its links are only screens of the page
  or a GitHub pull request address made from a stored repository name and number.
- **`Sec-Fetch-Site`:** a request whose `Sec-Fetch-Site` is anything but absent, `same-origin` or `none` is refused, the page
  and the API alike (except the two cases above: the redeem at `/open`, and `GET /` as a top-level navigation). This is what stops a page on another port of this machine: browsers send a `127.0.0.1` cookie to every
  `127.0.0.1` port, and such a page is *same-site*, so `SameSite=Strict` does not hold it back; the header says what it is.
  Browsers send the header; a program that does not is allowed, and one that forges it is a same-user program (below).
- **What an attacker on another loopback port can and cannot do:** it cannot read a reply (no CORS header is ever set), cannot
  make the browser send a session-bearing request that is accepted (`Sec-Fetch-Site: same-site` is refused, and any write also
  needs the page's own Origin, or `null` from a file page at `/open` together with a live code it does not have), cannot ask for a code (no Origin and no `Sec-Fetch-*` is possible from a browser), and cannot read the
  token. It can overwrite the `prowlet_session` cookie of `127.0.0.1` with junk, because cookies ignore ports, which only makes
  the window say it needs a new link (`prowlet open` again), and it can race to listen on the port first, which `prowlet open`
  detects by the proof. A program that does not run in a browser and can read `~/.prowlet/window-token` is the owner's own.
- **The address with the code** exists only with `prowlet open --print`: it is printed to the terminal and, once pasted, is
  in the browser's history; it is worth nothing after one use or 60 seconds. The launcher file's address
  (`file://…/window-open-<id>.html`) is not a secret and is in the browser's history; the file is gone.
- **Host header:** exactly `127.0.0.1:<port>`, and only one Host header; a request with two is refused. `localhost` is not
  accepted: another program can listen on `[::1]` at the same port while PRowlet holds `127.0.0.1`, and a client that
  resolves `localhost` may reach it.
- **Web pages:** a page on another site is stopped by the Host check (DNS rebinding sends a foreign Host), by the
  `Sec-Fetch-Site` check, by the Origin check on every write, by `SameSite=Strict`, and by the absence of any CORS header, so
  it can neither write nor read a reply. The exceptions are the two top-level navigations above (`GET /` and `POST /open`):
  the first holds no data, and the second needs a live code that only the token holder has.
- **Blast radius of the token or a session:** read access to the inbox, health, usage, history, one pull request's records (titles,
  repository names, PRowlet's own sentences) and the settings (never a token, a path or a webhook address), and twelve writes:
  pause, resume, ask for a fresh review of a pull request PRowlet has a record of, dismiss one from "needs you" on this
  Mac, dismiss one finding of a pull request or undo that, post a waiting draft, keep a note for a repository on the
  allow-list that PRowlet knows, remove a note, dismiss a finding while keeping the reason as a note, ask a question and cancel one. A session can therefore stop
  reviewing until someone resumes, queue a review that spends one review of the owner's Claude allowance, hide an item
  from the owner's inbox on this Mac (a dismissal is one line in `prowlet log`, and the item is not deleted), mark a
  finding as dismissed so it no longer holds that pull request's approval at the next review (the dismissal is kept
  with its reason, nothing is deleted, and undoing it makes it hold again), or **post a draft PRowlet already left waiting as a Comment review from
  the owner's account**: that is the one write to GitHub, it submits only the owner's own pending PRowlet draft, on the
  commit it was written on, it is never an approval or a request for changes, and it still goes through every local
  refusal (allow-list, pause, administrator switch, pinned account) and a fresh look at the pull request first. A
  stolen session can therefore publish a draft the owner had not yet read, under the owner's name, once per waiting
  draft. On GitHub it cannot write new text of its own, but GitHub keeps one pending review per person per pull request, so comments the
  owner started on GitHub join PRowlet's pending draft and the post submits them too. **On this Mac it can write new
  text of its own: a note.** A session can keep a note (at most 500 characters, up to 50 per repository) that every later
  review of that repository is told as the owner's word, and the note may set aside findings that are not about security,
  so those no longer count against the pull request. The approval hold covers a review that records a note having set a
  finding aside: by default such a review never approves, until the owner turns that hold off for the repository
  (`note_aside_holds_approval`). It does not cover the other way a note acts. A note also shapes what the trace,
  correctness and intent passes count as a process or convention problem, so a finding a planted note keeps from being
  reported at all is recorded nowhere, and nothing holds the approval for it. A note never sets a security finding
  aside. Every note is on the Memory screen, in `prowlet memory`, in `prowlet log` (its id) and in the notes log, whose
  line keeps the text. A session can also remove a note: the removal is in `prowlet log` and the notes log, and the note
  is simply gone from the Memory screen and `prowlet memory`; what it set aside holds again from the next review. It
  cannot change a setting,
  the approvals switch or what a repository publishes or approves, approve anything on GitHub, or name a command or a
  path (it can name a repository only when PRowlet knows it, or, for a new note, when the repository already has a notes
  file; the handler's reads are read methods only, and the twelve actions are
  fixed functions that run the terminal's own commands or their storing half, with the account pin of the running service left alone), and
  it never serves the GitHub token or any credential.
  A session can also read a pull request's chat questions and answers, ask a question about a pull request PRowlet
  has reviewed (at most 4,000 characters) and cancel a pending one. Each question spends your Claude usage. What bounds
  that: one question runs at a time, at most one is pending for each pull request and for each window, each may take
  `ask_minutes` (10), and a local day takes 50 questions unless you set `[limits] asks_per_day` (0 removes that bound). A
  cancelled question may already have spent some. The question is treated as text only: it goes to Claude
  through your own `claude` with read-only tools, and is never read as a repository, a path, a command or a setting.
- **Why another page still cannot press those buttons:** an action is accepted only when every one of these holds, so a
  cross-site form, a script on another site or a page on another port of this machine fails at least four of them:
  the `prowlet_session` cookie (`SameSite=Strict`, so a browser does not send it with a request another site starts);
  `Sec-Fetch-Site: same-origin` exactly (a missing header is refused here, unlike the reads; `same-site`, which another
  port of this machine is, and `cross-site` are refused); an `Origin` equal to this page's own origin; and a content type
  of `application/json` with a body of exactly the fields that action takes (`{}` for pause, resume, a fresh review, a
  dismissal from "needs you" and posting a draft; a fixed list of keys for a finding, a note or a removal; a plain HTML
  form can only send a form, multipart or text type, and a cross-site script that sends JSON needs a CORS preflight that
  the service never answers). Where an action concerns a pull request, the store must know it; adding a note needs a
  repository the store knows or one that has a notes file. A program that is not a browser can set all of those headers, but it needs a live
  session cookie, which only the owner's own browser has.
- **Same-user programs** on the Mac can read the token file as the owner can; that is outside the model, as is a
  compromised account.
- **Availability:** at most 32 connections, each destroyed after 5 seconds without a byte (a connection that sends nothing is closed at 5 seconds; a
  header sent a byte at a time is closed within about 6 seconds, because the header limit is 5 seconds and is checked once a
  second), 5 seconds from a complete request to its answer, 1 KiB for a POST body (8 KiB for a finding's dismissal or undo and for adding a note),
  and bounded reads: up to about half a second at the largest inbox, run on the review loop's thread, with the inbox answer
  reused for 1.5 seconds so a poller costs one read. A flood can fill the 32 connections and slow the loop by those reads,
  but not stop it.

## Supported versions

PRowlet is a beta and has no long-term-support branch. Only **the latest beta** receives security fixes, together with
`main`; a fix lands on `main` and ships in the next beta.

| Version | Security fixes |
| --- | --- |
| The `main` branch | yes |
| The latest beta, `prowlet@beta` | yes |
| Any earlier beta | no: update with `npm i -g prowlet@beta`, then run `prowlet service install` once |

## What to expect

This is a quiet beta run by one person, with no support promised and no response time promised. A private report is
read, and a confirmed vulnerability is fixed as soon as it can be, with a GitHub security advisory published when the
fix ships.

Good-faith research is welcome: test against your own accounts and repositories, stay within what is needed to show the
issue, do not read or keep other people's data, and report privately.
