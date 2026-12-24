# The notifier

Tells the owner that something needs them: a desktop notification on a Mac, and one POST to a webhook address on any
machine (a server, a phone push service, a chat channel). It decides what to say and when to remind; it does not
decide when something needs the owner (that is the queue's job) and it stores nothing itself (the outbox that feeds it is described under "How it is wired").

The module is two halves: the pure decisions in `src/core/` and the two channels in `src/ports/`.

## How the pieces connect

```text
 caller (watcher / queue)                        what it keeps itself: when each item was notified,
   │  NotifyEvent { kind, repo, number,          when the owner last touched it, whether it was reminded
   │                title, url, summary, counts }
   ▼
 ports/notifier.ts  createNotifier({ macos, webhook }, deps).send(event) ──► NotifyResult[] (never throws)
   │                                   │
   │ macos = true                      │ webhook != ""
   ▼                                   ▼
 ports/notifyMacos.ts               ports/notifyWebhook.ts
   │ unavailable off macOS             │ checkWebhookUrl ─► config error, nothing sent
   │                                   │ POST JSON, 10 s timeout, redirects refused,
   │ process port, shell:false         │ one retry after 2 s for network/timeout/429/5xx
   ▼                                   ▼
 /usr/bin/osascript -e '<fixed script>' -- body title subtitle      fetch (global, HTTP)

 ── pure, in src/core/ (no I/O, no clock) ───────────────────────────────────────────────
 notifyEvent.ts        types, cleanLine (strip controls, cap), notificationText, describeCounts
 macosNotification.ts  osascriptArguments: the fixed script + the text as arguments
 webhookPayload.ts     checkWebhookUrl, neutraliseForChat, webhookPayload (version 1)
 reminder.ts           shouldRemind / remindersDue: one reminder after 4 hours untouched
```

## Where it sits in the product

`prowlet start` calls the notifier (the wiring is below). The pull request publisher is built and merged (`src/core/publishStep.ts`); it builds its `draft_ready`,
`needs_you`, `posted` and `approved` rows with `publisherNotification` and shares the outcome's transaction; `approved`
("Approved") is raised when PRowlet posted an approval (the publish step, or the head-move pass once a held review's state allows it), which
happens only on a repository that opted in to approving. A failed or unconfirmed approval, and an approval that could not be dismissed, are
`needs_you` rows with fixed sentences. `posted` ("Review posted", or "Requested changes" when the summary begins `Requested changes: `: a request for changes is a posted review of its own words, with no new kind) is raised when a Comment review was posted on a repository that
says `publish = "post"`; a short Comment's row carries the summary `Not approved because: <exact reason>.` (the public Comment words owner-side reasons neutrally, so this is where the owner reads the exact one; a Comment found already posted has no summary); it is not reminded, because nothing waits on the owner.

A draft being ready, a Comment posted, a decision that needs the owner, and "no findings" on a clean pull request all end in a
notification (macOS on a laptop, the webhook on a server); a draft or a decision that nobody has touched four hours
after its notification gets exactly one reminder. This module takes an event in and gives results out; the outbox,
the sender and the touched check around it are described under "How it is wired".

## How it is wired

```text
 review ends ──┐
 breaker trips ┼─► a row in `notifications` (state database), in the transaction of the outcome that caused it
 limit persists┤        kind, pull request, title, summary, review id, dry, notifiedAt, lastTouchedAt, reminded
 publisher ────┘
                         loop turn ─► sender.kick()  (returns at once; one pass runs at a time, in the background)
                                          │
                       ▼ drain, first                         ▼ reminders, after it
         unsent rows, oldest first, not dry:      waiting items older than 4 h
         notifier.send(event), at most 30 s       ─► touched check (GitHub, only for
         ─► sent: notifiedAt recorded                due items, 5 per pass, stoppable)
            failed or timed out: tried again      ─► untouched: one `reminder` row
            after 5 min, three tries, then           (item marked reminded, same
            recorded as given up (one history        transaction); a pass that raised
            line)                                    one drains again at once
                                                                 │
                                                  ▼ the touch sweep, last (same 5 reads per pass)
                                                  reminded items still untouched (and items with
                                                  nothing to send to, an hour after they were recorded):
                                                  ─► touched: marked; untouched: again after 1 h in its
                                                     first day, then 6 h; unreadable: 30 min, then 6 h
                                                  GitHub reads go through the request reserve's guard
```

Where each part is: `src/core/notifications.ts` (the rows and how each is built), `src/core/notifySender.ts` (the
sender), `src/core/touched.ts` (the touched check), `src/core/command-turn.ts` (where a review's outcome raises its
rows), `src/core/command-start.ts` (builds the notifier from `[notify]` and starts the sender beside the loop) and the
table in `src/ports/watch-store.ts`.

### What raises a notification

| Kind | Raised by | Row written |
| --- | --- | --- |
| `failed` | a review whose job ended `failed` (its three attempts ran out, or the circuit breaker gave it up) | in the same transaction that ends the job; the summary is the fixed sentence for the failure, never the model's or git's text. A job given up while it was being prepared (the pull request or the repository's default branch could not be read, or the preparation failed for another reason, on the last of the three shared attempts) raises one too, with its own fixed sentence: `The review could not start: PRowlet could not prepare the pull request; the job is given up`, which never carries GitHub's text |
| `no_findings` | a review that kept zero findings | in the same transaction that marks the job `done` |
| `needs_you`, for a pull request | a review whose diff is too big for one review (the job ends `failed` at once, never retried, and the circuit breaker is not told) | in the same transaction that ends the job, by `tooBigNotification`; the summary is the fixed sentence "the pull request is too big for one review; review it yourself", and the row has no review id |
| `needs_you`, for a pull request | a review whose repository's `REVIEW.md` (read for a pull request into the default branch only) has steering or hidden text: the job ends `failed` at once, never retried, no claude run, and the circuit breaker is not told | in the same transaction that ends the job, by `reviewMdHitNotification`; the summary is the fixed `review-md-hit` sentence, holds none of the file's text, and the row has no review id |
| `needs_you`, for a pull request | a review whose files cannot be checked out (`unreadable-tree`: a file name of 256 bytes or more, or a file path that, with the checkout folder's own path in front, reaches the platform's limit, 1,024 bytes on macOS and 4,096 on Linux) or whose checkout still holds instruction files after cleaning (`sanitize-failed`): the job ends `failed` at once, never retried, and the circuit breaker is not told | in the same transaction that ends the job, by `unreadableTreeNotification`; the summary is the fixed sentence for the kind (`the pull request's files cannot be checked out here (for example a file name that is too long); review it yourself`, or `the checkout could not be made safe to read; review it yourself`), and the row has no review id |
| `needs_you`, for a pull request | a review in which a pass opened a path outside its checkout (a Read, Grep or Glob that worked on it; also a pass that failed after such a call): the job ends `failed` at once with the failure `outside-read`, never retried, and the circuit breaker is not told | in the same transaction that ends the job, by `outsideReadNotification`; the summary is the fixed `outside-read` sentence, holds no path or text the model named, and the row has no review id |
| `needs_you`, condition `breaker` | the circuit breaker first tripping in an episode | right after the state that tripped it is saved, in its own transaction (the state is patched inside the scheduler and the row is written by the turn; one transaction would need both moved into one store call, which this does not do. A crash between the two loses one notification and never sends a false one; a database error writing the row is swallowed and never reaches the failure path) |
| `needs_you`, condition `usage_limit` | the usage limit coming back five times in a row (the sixth limit), so PRowlet paused itself ("The Claude usage limit keeps coming back; reviews are paused until you run prowlet resume") | right after the state is saved, in its own transaction for the same reason, with the same swallowed error; once per pause (the row's `episode` is unique) |
| `needs_you`, condition `usage_limit`, episode `usage_limit:admin:...` | the first run of an episode whose output says an administrator switched Claude off for the account ("Claude reviews are switched off for this account") | written the same way; the state key `adminPause` marks the episode and a review that works clears it, so the next one raises again |
| `needs_you`, episode `account_mismatch:<time>` or `account_unavailable:<time>` (no pull request) | a watch pass that ends, for the first time in a row, as `account_mismatch` (`GET /user` answered as another login than the one PRowlet acts as: title "GitHub is answering as another account", summary the fixed mismatch sentence) or `account_unavailable` (no token for that account: title "PRowlet cannot use its GitHub account", summary the failure's own fixed sentence) | `raiseAccountFailure` in `command-turn.ts`, called by `start` and `run --once`; once per episode, and again after a pass that worked. It stays in the inbox, and may get its one reminder, while `lastFailure` has that kind |
| `approved` | the head-move pass, when a review held back by the pull request's state alone or by another reviewer's request is approved (`recordApproval` writes the row with the outcome change, in one transaction) | one row with the review id |
| `needs_you`, episode `withdraw_failed:<job id>` or `approval:<job id>` | the head-move pass: PRowlet could not dismiss its own approval; or could not post, or could not confirm, a held approval | one row per job, once, with a fixed sentence |
| `draft_ready`, `needs_you`, `posted`, `approved` | the publisher step (`src/core/publishStep.ts`), which builds the row with `publisherNotification` and hands it to `finish`, so it shares the outcome's transaction (`raisePublisherEvent` writes the same row on its own) | one row, with the review id |
| `reminder` | the sender, four hours after a `draft_ready` or `needs_you` nobody touched | one row linked to the item, written with the item marked reminded |

A review with findings raises nothing by itself: the draft it leads to is the publisher's event. `--dry` writes each row
marked `dry`; a dry row is never sent, not counted as unsent and never reminded. `run --once` writes rows and sends none:
the next `prowlet start` sends them.

What the publisher raises: after it creates the pending review, the publish step builds the row with
`publisherNotification(event, now)` and `finish` stores it in the outcome's transaction.
`raisePublisherEvent` writes the same row on its own and has no caller outside tests. The event is `{
kind: 'draft_ready', job: { jobId, repo, number, headSha, title }, reviewId, counts, summary, dry }` with the
review id GitHub returned (1 to 15 digits; anything else makes `publisherNotification` throw a fixed-sentence error and write no row, and the publish step checks the id first and sends a needs-you notice instead, because a row
without the id could never be seen as handled and would be reminded about for good; the summary is cut to 300
characters, and a "Not approved because:" list of clauses loses whole trailing clauses and ends "; and more." rather than stopping mid-clause); for a decision that needs the owner,
`kind: 'needs_you'` with a one-line `summary`; after it approves, `kind: 'approved'`. Pass `dry` from the review's own flag.

### Touched

An item waiting on the owner counts as touched when GitHub shows any of these (read through the read-only port, only
by the reminder step for items that are four hours old and not yet reminded, and by the touch sweep below for items already
past their reminder; five pull requests per pass at most between the two):

| What GitHub shows | Read |
| --- | --- |
| the pull request is closed or merged | `GET /repos/<repo>/pulls/<n>`: `state` is `closed` or `merged` is true |
| the head moved | the same read: `head.sha` is not the head the notification was about |
| the pending review was submitted | `GET /repos/<repo>/pulls/<n>/reviews/<id>`: `state` is no longer `PENDING` |
| the pending review was deleted | the same read answers 404 |

Both reads go out with the sender's stop signal, and the pass stops waiting for one as soon as a stop request arrives.

A 404 on the review read counts as "deleted", which is only true while the read signs in as the account that wrote the
review (GitHub shows a pending review to its author alone). Today the read uses the app's one token source
(`app.tokens()` in `src/ports/app.ts`, the owner's `gh` login), and `app.github()` is built on that same instance; a test
proves the two share it (one `gh auth token` call serves both) and that `src/` builds `ghTokenSource` in one place. The
review writer is not wired to any caller yet. When it is, it must be given `app.tokens()`, and its wiring must be tested
to receive it; nothing enforces that before then. `gh auth switch` while `prowlet start` runs changes the account, for
the read and the writer alike, once the 10-minute token cache expires.

While the last watch pass failed as `account_mismatch` or `account_unavailable` the sender makes no read of GitHub: a due
reminder or sweep look at a pull request is held back (not counted as a read, not deferred, tried at the next pass that is
not blocked), because a read then could go out as the wrong account. Sending what is already recorded is not a read, so it
continues, and so do the reminders and looks for a condition below, which only the state database answers.

A condition (`breaker`, `usage_limit`, `account_mismatch`, `account_unavailable`) has no pull request: it is touched when the condition has cleared in the state
database, with no request (for the two `usage_limit` notices: when PRowlet's own pause ended with `prowlet resume`, or when
the administrator episode ended with a review that worked; for the two account notices: when a pass has worked, so `lastFailure` has another kind or none). A read that fails (a network error, 5xx, 403, a body of an unexpected shape) leaves the item
untouched and is tried again 30 minutes later (an item over a day old: 6 hours later, at the reminder step or in the sweep); a touched item is marked with the time PRowlet saw it (`lastTouchedAt`;
GitHub gives no better time) and is never read again.

#### The touch sweep

The reminder step looks at an item once, when its reminder is due, and the one-reminder rule stays as it was. An item that is
still untouched afterwards, or whose reminder never applied (nothing to send to, or a send given up: those rows are marked
reminded without one), would otherwise stay untouched for good, so after the reminders each pass sweeps them:

```text
 sender pass:  drain ─► reminders (due items, 5 reads at most) ─► sweep (the rest of the same 5)
 sweep rows:   draft_ready / needs_you about a pull request, not dry, reminded = 1, untouched,
               touch_retry_at empty or due; never-looked-at rows first, then the oldest look, then id
   touched   ─► markTouched
   untouched ─► looked at again after SWEEP_EARLY_MS (1 h) if sent under SWEEP_EARLY_WINDOW_MS (24 h) ago, else SWEEP_LATE_MS (6 h)
   unknown   ─► looked at again after TOUCH_RETRY_MS (30 min)
```

Condition rows are left out (the state database decides them), and dry rows are never read. The reads per hour are
bounded by the number of due rows, not by how often the pass runs: each row is read at most once an hour in its first
day (twice if its answers cannot be read) and once every 6 hours after, 5 rows a pass at most (each is one request for the pull request and, while it is open
and has a draft, a second for the review). The loop kicks the sender at the top of every turn (a turn is a watch pass, a
review, or an idle wait of a few seconds up to the 60-second poll), so a backlog of N untouched rows costs about N reads
an hour on the first day. The sender reads through the request reserve's guard, like the other background checks: its
reads count toward `reserve_requests`, and while the reserve holds a read is refused, which `readTouch` turns into an
unknown answer, looked at again `TOUCH_RETRY_MS` (30 minutes) later; reminders wait the same way, so a reminder can
wait for the hold plus up to 30 minutes. An unknown answer in the sweep backs off like an untouched one: after
`TOUCH_RETRY_MS` in the item's first day and `SWEEP_LATE_MS` (6 hours) after, so an item that can never be read
costs at most two reads an hour on its first day and one in six hours after. `readTouch` is not widened here: an item with no review id (`readTouch` then reads only the
pull request) that the owner answered with a review of their own is not seen while the pull request stays open on the same head.
An item with nothing to send to, or a send given up, is first looked at an hour after it was recorded
(`listTouchSweep`'s `firstLookAfterMs`), not seconds after PRowlet created its draft. `readTouch` reads a 404 for the
pending review as "deleted", and GitHub shows a pending review only to its author: if the owner switches `gh` to
another account, a sweep look in that window marks the draft touched for good while it is still pending. The sweep
reads more often than the one reminder read did, so that window matters more; the README tells the owner.

### Limits and failures

| What happens | What it does |
| --- | --- |
| a send takes longer than 30 s | counted as a failed try; the row is tried again after 5 minutes |
| the same send fails three times | recorded as handled with the history line `a <kind> notification could not be sent; gave up after 3 tries` |
| no channel is on (no webhook, not macOS) | the row is recorded as handled; it is not retried, and never reminded about. It was handled correctly under the settings of that moment, so a channel turned on later does not send it |
| `[notify]` changes in config.toml while `start` runs | the next send uses the new settings: a removed webhook gets nothing more, an added one gets the notifications raised from then on (a row already handled as nothing to send stays handled) |
| a row was given up on | never reminded about either, and no GitHub read is made for it; `prowlet status` shows `notify  N notifications could not be sent and were given up on` for every given-up row still stored (with `notifications_kept` set the table keeps only the newest rows, so the count falls as old rows are pruned) |
| one channel sends and the other fails | counted as sent, and the failing channel is counted in the state database (`notifyFailures`: how many, since when, the last time); the first failure of an episode writes one history line (`the webhook did not take a draft ready notification, though another channel did`), the rest are only counted, so a dead webhook cannot grow the history; a send on that channel clears the count, and so does any later send after the channel was switched off in config.toml (a count for a channel the results no longer list is dropped); the row is marked sent before the count is written, so a failing state write never sends it twice; `prowlet status` shows `notify  the webhook did not take 3 notifications since …` while it is failing |
| the 30 s limit passes, or a stop arrives, while a send is out | the sender stops waiting; it does not cancel the send, which may still deliver, and the row is tried again: a rare duplicate, consistent with at-least-once |
| a stop request arrives between a send's end and its record | nothing is lost; the row is sent again at the next start |
| a kick arrives as a pass ends | it can be dropped until the next loop turn (at most one poll interval); nothing is lost |
| a stop request during a send | the sender stops at once; the row stays unsent and the next start sends it (it may then arrive twice, never zero times) |
| the notifier throws (it should not) | a failed try |
| `prowlet start` is not running | rows wait in the database; `prowlet status` shows `notify  N notifications not sent yet` |

The alerts that watch it: `prowlet status` (the unsent count, the given-up count, and a channel that keeps failing) and `prowlet log` (the give-up line and the first failure of a channel).

## The events and the text

| Kind | Headline | Wants a reminder |
| --- | --- | --- |
| `draft_ready` | PRowlet: Draft ready | yes |
| `needs_you` | PRowlet: Needs you, or "Draft ready, your own review needed" (below) | yes |
| `no_findings` | PRowlet: No findings | no |
| `posted` | PRowlet: Review posted | no |
| `approved` | PRowlet: Approved | no |
| `failed` | PRowlet: Review failed | no |
| `reminder` | PRowlet: Still waiting | no (the reminder itself) |

The sender sends the reminder as an ordinary event of kind `reminder`, built from the original.

Worked example, `{ kind: 'draft_ready', repo: 'acme/api', number: 412, title: 'Add rate limiting', counts: { major: 1, nit: 1 } }`:

```text
 macOS    title     PRowlet: Draft ready
          subtitle  acme/api#412
          body      Add rate limiting · 1 major, 1 nit
```

The counts use the review format's severities, `blocker`, `major`, `minor` and `nit` (`countFindings` in `core/notifyEvent.ts` is the one place a list of findings becomes counts, each severity under its own name); `question` stays in the type for a source that has questions, and the review format has none, so a review never sets it.

A missing summary or a zero count is left out of the sentence, never printed as a placeholder. If nothing is left for
the body (an empty title and no detail), the body repeats the headline, because `display notification` may refuse an
empty text.

### The headline of a held pull request

A `needs_you` event about a pull request has its own words, chosen by `[notify] headline` (`heldHeadline` in
`core/notifyEvent.ts` is the one place). A notice about PRowlet itself, and every other kind, is not touched.

```text
 row ── eventOf ──► event { kind: needs_you, draft: true when the row has a review id }
                      │
        headline ─────┤
          reason_first│ "Draft ready, your own review needed", or "Needs you" (no draft)    body: reason · title · counts
          needs_you   │ "Needs you"                                                       body: title · counts · reason
          reason_only │ the reason, without its full stop                                 body: title · counts
                      │                              (reason · title · counts when the headline cut the reason)
```

The reason may use the whole 200-character body: the title is cut to what is left, and left out when under 12
characters remain; the counts are left out when even they do not fit. Without a draft the headline stays "Needs you":
some of those reasons ask for no review ("You reviewed the pull request yourself ..."). Without a reason, `reason_only`
says what `reason_first` says. The reminder's summary is the headline followed by ", untouched for 4 hours"; a long reason is cut so those words stay. The webhook's `text` and
`content` read `PRowlet: <headline>: owner/repo#N · <reason>` and then the title with the counts on the next line;
`event` is the same under every setting. The inbox, the terminal UI and the window get the words as the item's
`headline`, which is absent where the kind's own words apply.

## Text from a pull request is hostile

Titles and repository names are written by other people. Every line is run through `cleanLine`: tabs and line breaks
become one space, control characters, zero-width and direction-changing characters are dropped, whitespace collapses,
and the line is cut to its limit with an ellipsis (title 60, subtitle 80, body 200, repository 100, pull request title
150, summary 140 characters).

On macOS the text is never part of the script. The command is fixed:

```text
/usr/bin/osascript -e 'on run argv' \
  -e 'display notification (item 1 of argv) with title (item 2 of argv) subtitle (item 3 of argv)' \
  -e 'end run' -- <body> <title> <subtitle>
```

run with `shell: false` and a bare environment, so a title such as `" & do shell script "touch /tmp/x" & "` is only
the string that shows in the notification. A test asserts the argument vector for quotes, backslashes, newlines and that
exact attack.

## The webhook

Configuration is one address, `notify.webhook`. It must be `https://`; `http://` is accepted only for `127.0.0.1` and
`localhost` (not `[::1]`). An address with a user name or password is refused, and so is any GitHub address (`github.com` or `*.github.com`, with or without a trailing dot): the webhook's POST is the one write PRowlet makes, and it must never reach GitHub. The read-only source check allows that one line by name. The refusal is made twice: when the setting is checked, and again inside the function that calls `fetch`, so no other caller of that function can reach GitHub either. Known limit: a GitHub IP address, or a different domain that only looks like GitHub's, is not refused by name; no GitHub credential is ever attached to the webhook request. Error messages never repeat the address, because it
usually carries a secret.

The request is a `POST` with `content-type: application/json`, a 10-second timeout, and redirects are not followed
(a 3xx is a failure). A network error, a timeout, a 429 or a 5xx is retried once after 2 seconds; any other answer is
final. Version 1 of the body:

```json
{
  "version": 1,
  "text": "PRowlet: Draft ready: acme/api#412 · 1 major, 1 nit · touches auth\nAdd rate limiting\nhttps://github.com/acme/api/pull/412",
  "content": "PRowlet: Draft ready: acme/api#412 · 1 major, 1 nit · touches auth\nAdd rate limiting\nhttps://github.com/acme/api/pull/412",
  "allowed_mentions": { "parse": [] },
  "event": {
    "kind": "draft_ready",
    "repo": "acme/api",
    "number": 412,
    "title": "Add rate limiting",
    "url": "https://github.com/acme/api/pull/412",
    "summary": "touches auth",
    "counts": { "blocker": 0, "major": 1, "minor": 0, "nit": 1, "question": 0 }
  }
}
```

Why this shape: a Slack incoming webhook reads `text` and a Discord webhook reads `content`, so the same body is meant to
work for either with no adapter. UNVERIFIED: that Slack and Discord ignore the fields they do not know has not been
tried against either service. `allowed_mentions` tells Discord to mention nobody. The structured `event` object is the
stable part, and the version field changes if it ever breaks.

ntfy: its message templating can read this body directly, so a plain ntfy address with a template should work with no relay.
From ntfy's documentation (docs.ntfy.sh/publish, `tpl=yes` with Go templates in `m=`), not yet tried live, an address
like this should show the `text` field as the message:

```text
https://ntfy.sh/<topic>?tpl=yes&m={{.text}}
```

### What the webhook sends out

A request for changes is the same event as a posted review (`kind` is `posted`, no field or key is added); its `summary` begins `Requested changes: ` and the first line of `text` and `content` reads `PRowlet: Requested changes: owner/repo#N`, where a Comment reads `PRowlet: Review posted: owner/repo#N`.

Each event sends the repository name, the pull request title, the summary and the pull request's address, to whatever
service the address names. On an employer's repository that is employer data in a third-party service. The owner decides
by setting the address: with no address nothing leaves the machine.

### Known limits of the chat text

The pull request title in `text` and `content` and in the macOS notification body is shown in curly quotes, with a
zero-width space put after every `://` in it, so Slack, Discord and the notification centre do not turn a web address
in a title into a link or a preview; the pull request's own address on its line is left as it is. This is meant to stop
chat apps linking and unfurling, and was not tried against Slack or Discord; an address with no scheme
(`www.example.com`, `example.com`) and chat markup in a title (`*bold*`, backticks, `||spoiler||`) pass through
unchanged. A curly quotation mark inside the title becomes a straight one, so a title cannot close its own quotation. Untried further
mitigations, UNVERIFIED: `unfurl_links: false` and `unfurl_media: false` in the Slack body, and `flags: 4` (suppress
embeds) in the Discord body.

`text` and `content` are safe to show as chat: `<` and `>` become `‹` and `›` (so `<!channel>`, `<@U123>`, `<@&role>`
and `<https://x|label>` cannot form), an `@` gets a zero-width space after it (so `@here` and `@everyone` do nothing),
and square brackets become parentheses (no Discord link labels). The fields under `event` are cleaned (controls
removed, lengths capped) but otherwise the title as written, for programs; do not paste them into a chat as markup. The
pull request address is included only when it is an https address. The payload carries nothing but the event's own
fields: no token, no environment, no file contents, no diff.

## The reminder rule

```text
 notified at T                                              T + 4 h
 ────────●─────────────────────────────────────────────────────●──────────► time
         untouched, not yet reminded: no                        yes, once
         owner acts at any moment: never                        a second time: never
```

`shouldRemind(item, now)` is true only when the kind is `draft_ready` or `needs_you`, the item has not been reminded,
the owner has not touched it since it was notified (`lastTouchedAt` is null or earlier than `notifiedAt`), and
`now - notifiedAt >= 4 hours`. `remindersDue(items, clock)` reads the clock once and returns the items that are due. The
sender sends the reminder; the item is marked `reminded` in the same transaction that writes the reminder row.

## Errors and what a person sees

A `notify.headline` that is not one of its three words is a config error like the other `[notify]` keys
(`'notify.headline': must be "reason_first", "needs_you" or "reason_only"`): the command prints it and exits 1, and a
running `start` keeps the settings it read last.

Every outcome is a `NotifyResult`; nothing is thrown, even for a missing, null or non-text setting, so a failed notification cannot stop the watcher. The sender logs only a give-up and the first failure of a channel's episode; the "Limits and failures" table says what is recorded, and the notification text is never logged.

| Result | When | What it means for the owner |
| --- | --- | --- |
| `macos` unavailable | the platform is not macOS | nothing shown; not an error |
| `macos` failed `exit_code` | `osascript` exited non-zero (for example notifications are blocked for it) | nothing shown; the code is logged |
| `macos` failed `timeout` | `osascript` did not finish in 10 seconds | nothing shown |
| `macos` failed `spawn` | `/usr/bin/osascript` could not be started | nothing shown |
| `macos` or `webhook` failed `unexpected` | a channel threw something its own code did not expect, or the event could not be turned into text | nothing shown or sent; the message is only `unexpected error` or a short fixed phrase |
| `macos` failed `config` | `macos` is set to something other than true, false, missing or null (a string `"true"` is a mistake, not "on"; missing or null means off), or reading it threw | nothing shown; the message is `notify settings are invalid` |
| `webhook` failed `config` (settings) | the settings are not an object, the webhook is not text, or reading it threw | nothing sent; the message is `notify settings are invalid`. A missing, null, empty or blank webhook is not an error: no result at all |
| `webhook` failed `config` | (when the address is checked on its own, for example by `init`) empty, malformed, http to a remote host, an address with a login, or a GitHub address (`github.com` or any `*.github.com`) | nothing sent; the message names the setting, for example `notify.webhook must start with https://` |
| `webhook` failed `redirect` | the server answered 3xx | nothing delivered; the redirect is not followed |
| `webhook` failed `http_status` | a non-2xx answer (a 429 or a 5xx is retried once; another 4xx is not) | not delivered |
| `webhook` failed `timeout` / `network` | no answer in 10 seconds, or the connection failed, after the one retry | not delivered |

No alerts watch this module. The first macOS notification may need the owner to allow notifications for the program
that runs it (Script Editor or the terminal) in System Settings; until then `osascript` exits 0 but nothing shows, which
this module cannot see.

## The one live check

One real notification was sent on the owner's Mac during the build, with kind `reminder` (so the title read
"PRowlet: Still waiting"), from a build made before the first commit: its subtitle showed `PRowlet#-1`, which the
committed code would not render (the number guard is in the notifier's first commit). The fixed script and the argument
layout are unchanged since the notifier's first commits; the process port changed when the engine merged, but still runs with
`shell: false`. The check proves the macOS channel and the `osascript` path on that Mac, not the final text or the
changed process port; the text is proved by the unit tests. For any future live test, use `kind: 'draft_ready'`.

## Tests

`tests/core/notifyEvent.test.ts`, `reminder.test.ts` and `webhookPayload.test.ts` cover the pure parts, including the
hostile-title argument vectors and the reminder edges (3:59:59, 4:00:00, after acting, twice).
`tests/ports/notify.test.ts` runs the macOS channel against a fake process port and the webhook against a local HTTP
server on `127.0.0.1` (success, redirect, retry then success, retry then failure, 4xx, timeout, refused connection).
