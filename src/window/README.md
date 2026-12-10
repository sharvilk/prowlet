# The window

The page `prowlet open` opens: a local page served by the running service, with no build step. It reads the local API
(`/api/inbox`, `/api/pull/...`, `/api/activity`, `/api/usage`, `/api/settings`) and asks the service to do four things
(Pause, Resume, Review again, Dismiss) by running the very commands the terminal runs. How the API, the session and the
guards work is in `src/core/README.md`, "The local API"; this file is about what the page shows and does.

```
 address (home, a pull request, activity, usage or settings)
        |
  parseRoute ──► api path ──► fetch ──► JSON ──► view function (render.js) ──► nodes ──► DOM (app.js)
        |                                           ^
        |                                           └─ pure: tests build the nodes and read their text
        └─ every 10 s while visible, on Refresh, and after each action
```

- `render.js` holds every view and every sentence as a pure function, so a test calls it from node.
- `app.js` only connects them to the page: fetch, focus, the dialog, the timer. It has no behavioural test of its own.
  What it decides is in `render.js` and tested there: `fetchJson` (only a `fetch` that rejects is `Unreachable`; a 403 is
  `NeedsOpen`; any other status, unreadable JSON, or a reply the view cannot draw means the service answered, so the banner
  says "answered with an error") and the refresh and action functions. A few source-reading tests remain for wiring that
  no function can show (the notice timer, the dialog, `answeredBadly` being what `app.js` calls). Not covered by a test:
  the 10-second timer itself, the dialog's `close` event and the real 403 flow in a browser.
- Anything visual (layout, colour) is outside this file; the screens below are described by what they say.

## The frame

Every screen sits in the same frame, drawn from one `/api/inbox` reply (the screen's own data comes from its own
request; on Home they are the same reply). The frame is OLED black only (`color-scheme: dark`): its colour, type,
spacing and radius tokens are CSS custom properties at the top of `window.css`, and the older names the screens use
are aliases of them. Every control has a 2 px accent focus ring offset by 2 px (inside the edge for a tab and its close
button, so the tab bar does not clip it), and focus moved by a script, to the page or its heading, shows it too; code and
references turn ligatures off.

```
+---------------------------------------------------------------------------------------------+
| owl PRowlet [word] | Home | acme/api#412 x | acme/web#7 x |  [Jump to ... ⌘K]  [Pause] [Refresh] |  42 px
+--------------+------------------------------------------------------------------------------+
| Home         |                                                                              |
| Activity     |                                                                              |
| Usage        |   the screen (main): scrolls on its own                                      |
| Settings     |                                                                              |
| Waiting on   |                                                                              |
|  you ...     |                                                                              |
| Posted ...   |                                                                              |
| By author    |                                                                              |
| Repositories |                                                                              |
+--------------+------------------------------------------------------------------------------+
| Running  1 reviewing  2 queued  0 backlog  0 failed  Usage limit: clear           $1.50 today |
+---------------------------------------------------------------------------------------------+
  232 px sidebar; below 900 px the sidebar sits above the content (at most 40% of the height)
  and tables scroll sideways
```

**Top bar.** The owl and "PRowlet" link to Home. Then the tabs: Home, and one closable tab for each pull request
opened (its reference in mono, a × to close, a 2 px accent line on top of the one on screen). The brand cell is as wide
as the sidebar, with a divider on its right, so the Home tab starts where the main column does. Tabs live in the page
only (nothing is stored) and are capped at 8: opening a ninth closes the one opened longest ago. Below 900 px the tab
bar scrolls sideways, and the browser brings a tab that takes focus into view. Closing the tab on screen goes to its neighbour, or Home when none is left; closing another tab changes nothing
on screen. The search button ("Jump to a pull request or run a command", ⌘K on macOS, Ctrl+K elsewhere) is the hook for
the command palette: `openPalette()` in `app.js` is the one place to build it, and until then it says that the feature
comes in a later version. `isPaletteKey` in `render.js` decides the shortcut: the platform's key with K, nothing else
held (not Alt or Shift), no confirmation dialog open, and the key not typed into an input, a textarea, a select or
editable text. Pause or Resume (from `health.paused`) uses the same confirmation dialog and action as the one on Home.
Refresh stays.

**Sidebar.** The four screens (the one on screen is an inset rounded pill in the active-panel colour), then lists whose
counts all come from the one inbox reply (`sideCounts` in `render.js`). Each list row has a small coloured square before
its words, aria-hidden because the words carry the meaning: amber Needs you and Your call, green Drafts ready and
Approved, coral Blockers and Failed, blue Changes asked and People, grey No findings and Bots; a repository has none and
is written in mono. Counts are tabular figures. When the inbox cut its waiting list (`truncated`) every waiting count and
every repository count shows a plus, as the outcome counts do when `recentTruncated` is set:

| Row | Count is | Opens |
| --- | --- | --- |
| Needs you | the items in `needsYou` | Home |
| Drafts ready | `needsYou` items of kind `draft_ready` | Home |
| Blockers | the drafts whose `counts.blocker` is above zero | Home |
| Your call | `needsYou` items of kind `needs_you` | Home |
| Approved, Changes asked, No findings, Failed | `recent` items of kind `approved`, `posted`, `no_findings`, `failed`; `recent` is the newest 10 finished reviews of the last 24 hours, so when `recentTruncated` is set each count is a lower bound and shows a plus | Home |
| People, Bots (by author) | no count: the inbox does not say who wrote a pull request | a plain page that says it comes in a later version |
| Each repository | its `needsYou` items; a repository that has only finished items shows 0; at most 12 are listed, the rest in one line | Home |

A row for a list that has no screen yet opens Home, which draws the same waiting and finished items. No count is ever
made up: when the inbox cannot be read the lists say "Could not read the lists."

**Status bar.** From `health`, in this order: the state word (regular weight), then reviewing, queued, backlog and failed counts
(the failed count is the jobs now in the failed state, not a count for today); then, aligned to the right, GitHub
requests left (only while PRowlet holds background checks back for them: it records the figure only then, so it is left
out otherwise), the usage-limit state ("Usage limit: clear" or "until HH:MM zone"), and today's cost in mono at API
prices ("(partial)" when a figure is missing). The state word is the first of: **Stopped** (no service holds the lock), **Failing in a row** (the breaker),
**Usage limit until HH:MM zone**, **Switched off by an administrator**, **Paused**, **Running**. Stopped, paused and the
holds are amber; Running is green; the dot of the others is a ring, so colour is never the only signal. Under 900 px the
counts and the requests left are hidden (`sb-seg q`) and the bar wraps; the state word, the usage-limit state and the
cost stay.

**The owl.** The logo is the favicon's owl drawn inline so it can move. `owlState` picks its state from the inbox, and
`app.js` writes it to `data-state`; the stylesheet does the rest. Every state is also said in words: beside the owl for a
problem or a pause, and always in the status bar.

| State | When | Motion |
| --- | --- | --- |
| `idle` | running, nothing reviewing, nothing waiting | a blink every 6 seconds |
| `reviewing` | a review is running | the eyes scan side to side |
| `needs` | running and something waits on you | a gentle pulse of the body |
| `paused` | reviewing is paused | eyes closed, no motion |
| `problem` | stopped, breaker, usage limit or switched off by an administrator | still, grey, the state in words beside it |
| `unknown` | the inbox could not be read | still, grey |

Animations are CSS only. Under `prefers-reduced-motion: reduce` a rule at the end of `window.css` sets `animation: none`
for everything, so the owl does not move at all (closed eyes for a pause is a still pose, not an animation).

**Fonts.** Inter (400, 500, 600, 700) and JetBrains Mono (400, 500, 700) are bundled in `fonts/` as woff2, both under the SIL
Open Font License 1.1: Inter, copyright The Inter Project Authors (`LICENSE-Inter.txt`), and JetBrains Mono, copyright
The JetBrains Mono Project Authors (`LICENSE-JetBrainsMono.txt`), each licence text beside its font and named in the
NOTICE, and served by the local API from fixed paths
(`/fonts/<name>`, see `PAGE_ROUTES` in `src/core/localApi.ts`). The Content-Security-Policy is `default-src 'self'`
with `font-src 'self'`: the page never asks another host for a font or anything else. A woff2 file is held in memory as a
latin1 string and sent as its bytes (`binary` in the response); the package gate does not read the font files as text but
still reads their licences.

**Not here yet.** The lists behind Drafts ready, Blockers, Your call, the outcomes and the repositories (W3), the author
split, and the command palette. Home's own content is redrawn in a later step; until then Home and the other screens keep
their current content in the new frame.

## What each screen shows

| Screen and state                                                 | What it shows                                                                                                                                                                                                                | Test (`tests/window/render.test.ts` unless named)                       |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Home, nothing waiting, nothing finished                          | "Nothing needs you right now." and "Nothing finished in the last 24 hours."                                                                                                                                                | `Home: a status strip, the waiting cards and the recent list, with headings` |
| Home, an item waiting                                            | a card: title, repository and number, kind tag, why, "Waiting N", Open in GitHub, Review again, Dismiss                                                                                                                      | `puts the title, the repository and number, the tag, the waiting time and "Open in GitHub" in every Home row...` |
| Home, a notice about PRowlet itself                              | the label "PRowlet", its title, no links and no buttons                                                                                                                                                                       | `puts Review again and Dismiss on each Home card, each naming that card's own pull request, and none on a notice about PRowlet` |
| Home, a review queued or running for an item                     | a tag on the card: "Queued for review · place N" (with "(reviews are paused)" or "(waiting for the usage limit to reset)" while held) or "Reviewing now"                                                                     | `says a review is queued with its place...`                             |
| Home, more than 1000 waiting                                     | "Older items are not shown: only the newest 1000 are looked at."                                                                                                                                                             | `says the Home list is cut at 1000 waiting items`                       |
| Home, items replaced by a newer commit or review (**fixed**) | one quiet line from `counts.replaced`: "N older item(s) was/were replaced by a newer commit or a newer review, so it is / they are no longer listed." on every refresh while the count is above zero; nothing when none were. A condition raised twice is not counted | `says that items were replaced by a newer commit or review, and nothing when none were or only repeats were dropped`; `tests/core/views.test.ts` (`shows one notice per condition, the newest, and counts the repeat as superseded but not as replaced`) |
| Home, Recent cut at 10 (**fixed**)                               | "Older entries are not shown." under the list                                                                                                                                                                                | `says older entries are not shown when a cap cut...`                    |
| Strip, running / paused by the owner / paused by the usage limit | the state word and its note, last check, queue counts, today's reviews and cost, Pause or Resume                                                                                                                              | `Home: says plainly when PRowlet is stopped or paused, and what holds reviewing back` |
| Strip, holds                                                     | one line each: administrator switch-off, circuit breaker, usage-limit wait (with its time **and zone name**, fixed), rate limit, GitHub reserve, "The service stopped while a review was running.", "(some figures missing)" | `names every hold on the strip...`; `names the time zone...`            |
| Strip, Pause becomes Resume (**fixed**)                          | one shared key, so keyboard focus stays on the button                                                                                                                                                                        | `keeps Pause and Resume on one key...`                                  |
| Pull page, a record exists                                       | heading, Open in GitHub, Copy link, Review again, Dismiss only while something waits; Why it needs you, Reviews, What PRowlet did, Notices, History                                                                          | `Pull request: the reason, the reviews, what PRowlet did and the history` |
| Pull page, no record                                             | "PRowlet has no record of this pull request."                                                                                                                                                                                | `Pull request: says so when PRowlet has no record of it` |
| Pull page, job states                                            | "Waiting in the queue", "In the backlog", "Reviewing now", "Finished", "Failed", "Replaced by a newer commit", "Dropped"                                                                                                     | `words every job state on the pull request page`                        |
| Pull page, nothing waiting                                       | "Nothing is waiting on you here." and no Dismiss                                                                                                                                                                             | `says nothing waits on the owner here...`                               |
| Pull page, a reminder                                            | listed under Notices as "Reminder"; never a card on Home                                                                                                                                                                     | `shows a reminder only under Notices on the pull request page` |
| Pull page, records cut (**fixed**)                               | "Older records are not shown." only when this pull request's own notifications, history or jobs were cut                                                                                                                     | `says "Older records are not shown." on a pull request page only when its own records were cut`; `tests/core/localApi.test.ts` (`/api/pull says...`, three tests) |
| Pull page, a waiting item older than 500 other rows (**fixed**)  | still waiting, so Dismiss shows, as on Home                                                                                                                                                                                  | `tests/core/localApi.test.ts` (`/api/pull still shows an item that waits on the owner when more than 500 newer rows...`) |
| Pull page, Ask tab                                               | "Asking about this pull request comes in the next version." (not built)                                                                                                                                                      | `shows the Ask tab as one short line and nothing of the Detail tab` |
| Activity, empty / cut at 200 (**fixed**)                         | "Nothing has happened yet." / "Older entries are not shown."                                                                                                                                                                | `says what an empty Usage and an empty Activity are`; `says older entries are not shown when a cap cut Activity, Usage or Recent, and only then` |
| Usage, empty / one attempt / cut at 100 (**fixed**)              | "No review has run in this period." / "1 attempt" / "Older entries are not shown. The totals above count all of them."                                                                                                       | `counts attempts in the singular and the plural`; `says older entries are not shown when a cap cut Activity, Usage or Recent, and only then` |
| Settings                                                         | read only                                                                                                                                                                                                                    | `Settings: read only, says to change them in the terminal, and has no control` |
| Cannot reach the service                                         | banner "Could not reach PRowlet since HH:MM" over the last figures; the live region says it once                                                                                                                             | `shows "Could not reach PRowlet since HH:MM" from the first failure until a refresh works`; `counts only a fetch that rejects as unreachable` |
| The service answered with an error (**fixed**)                   | banner "PRowlet answered with an error since HH:MM. The figures shown are the last it gave."                                                                                                                                 | `words a reply with an error apart from a service that cannot be reached`; `counts a 200 that the page then cannot draw as an answer` |
| Session missing, expired or used (403)                           | the whole screen becomes "Open PRowlet again", polling stops                                                                                                                                                                 | `shows the command sentence on success and a lead in words on failure; a refused session signs out`; `stops the window only on a 403, and returns the JSON otherwise` |

## What each action does

| Action                       | When pressed                                    | The answer the owner sees                                                                                                                | Test                                                                  |
| ---------------------------- | ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Review again                 | newest job finished at the same head            | queues another review; the card then shows "Queued for review"                                                                          | `tests/core/window-actions.test.ts` (`review again queues the job as...`) |
| Review again                 | job queued / reviewing                          | "was already queued; it now goes ahead of..." / "is being reviewed now"                                                                  | `tests/core/commands-state.test.ts` (`moves a queued job up, and says what it found for one running or reviewed`) |
| Review again                 | not allow-listed, never seen                    | "Could not do that: ..." with the command's sentence                                                                                     | `tests/core/window-actions.test.ts` (`review again for a pull request that never asked for a review is a refusal with the terminal sentence`) |
| Dismiss                      | an item waits                                   | "dismissed X from your inbox on this Mac only; nothing changed on GitHub"; the card leaves at the re-read                               | `tests/core/window-actions.test.ts` (`dismiss marks the item touched on this Mac, logs it, and never reads the GitHub token`); `tests/core/dismiss-command.test.ts` (`dismisses a pull request by name and says so in one fixed line`) |
| Dismiss                      | nothing waits (stale card)                      | "nothing to dismiss for X: ..." (success styling)                                                                                        | `tests/core/dismiss-command.test.ts` (`says so, and exits 0, when nothing is waiting`) |
| Pause / Resume               | running / paused / stale                        | "Paused. ..." / "Resumed. ..." / "Already paused. ..." / "Not paused."                                                                  | `tests/core/window-actions.test.ts` (`pause and resume answer with the sentences of...`); `says the window's own sentence for the known results of pause and resume, and drops backticks from any other` |
| Any action                   | the answer is slow (503) or the connection drops | "PRowlet may still be doing that; the screen will show it shortly."                                                                      | `treats a 503 and a dropped connection as an action that may still be running` |
| Any action                   | the session is gone (403)                       | "Open PRowlet again"                                                                                                                     | `shows the command sentence on success and a lead in words on failure; a refused session signs out` |

## The terminal UI and the commands that feed the same states

The terminal UI (`prowlet tui`) reads the same `readInbox` the window does, so the counts agree.

| State                                                             | What it says                                                                                       | Test                                                                       |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Dismiss or Review again from the detail screen (**fixed**)        | the command's answer stays after the refresh, though the detail closes if its item left the list | `tests/core/tui-state.test.ts` (`keeps a command's answer when its item left the list while the detail was open`); `tests/core/ui-command.test.ts` (`d then y from the detail screen keeps the answer of the command after the refresh`) |
| Item gone while the detail is open and no command ran             | "that item is no longer on the list"                                                               | `tests/core/tui-state.test.ts` (`clamps the selection when the list shrinks, and closes a detail whose item is gone`) |
| Inbox cut at 1000 / Recent cut at 10 / Activity cut at 200 (**fixed**) / empty      | "older items are not shown: only the newest 1000 are looked at" / "older entries are not shown" under Recent / "older entries are not shown" / "nothing has happened yet" | `tests/core/tui-render.test.ts` (`says the older items are not shown when the inbox was cut`; `says older history is not shown on the activity screen only when it was cut`; `says older entries are not shown under Recent only when the last 24 hours held more`; `says there is no history yet on an empty activity screen`); `tests/core/ui-command.test.ts` (`says older entries are not shown on the activity screen only when more than the cap exist`) |
| Detail of a pull request                                          | reads that pull request's own notification and history rows (500 each), so a busy store cannot hide them, and says "older records are not shown" when either was cut      | `tests/core/ui-command.test.ts` (`shows the detail of a pull request from its own records, however much newer there is about the others`); `tests/core/tui-render.test.ts` (`says older records are not shown on a pull request's detail only when its records were cut`) |
| Health line, here and in `prowlet inbox` (**fixed**)              | adds "the service stopped while a review was running" when that is so                              | `tests/core/inbox-command.test.ts` (`names a review that was cut off in the health line...`) |
| `prowlet status`, today row (**fixed**)                           | "1 review, no daily cap" / "N reviews, no daily cap"                                               | `tests/core/commands-state.test.ts` (`says "1 review" for one review today and "reviews" for none or many`) |
| History of a given-up review (**fixed**)                          | "given up after 1 attempt" / "N attempts"                                                          | `tests/core/commands-state.test.ts` (`gives the job up after the first failure when [retries] claim_attempts is 1`) |

## Known gaps

- The window shows nothing about a pull request GitHub has closed or merged until the service's touch sweep marks the
  item (hourly for the first day, then every 6 hours); the store alone cannot know.
- Review again on an item whose review is refused for a fixed cause (too big, a `REVIEW.md` hit, an unreadable tree)
  queues a job that fails the same way; the only feedback is "queued" and then a new card with the same reason.
- Today's figures (the strip, Usage) use the owner's configured zone, while absolute times in the browser use the
  browser's zone. Only the usage-limit line names its zone, so the two can be told apart there; the hold line in the
  strip and the zone shown on Settings can still differ from the browser's.
- Clocks are mixed: the banner and the live region use 24-hour time, absolute times in lists use 12-hour time.
- The strip's today figures show the cost; the terminal's health line does not show today's cost.
- Nothing runs `app.js` or `render.js` against a DOM: the views are tested as node trees, and focus, the dialog and
  real fetches are checked by hand only.
- Opening the page at `localhost` instead of `127.0.0.1` is refused with a bare JSON error, not a page.
