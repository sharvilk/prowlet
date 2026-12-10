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
- `app.js` only connects them to the page: fetch, focus, the dialog, the timer. It has no behavioural test of its own;
  the tests read its source for the wiring that matters (which error means "sign in again", which means "unreachable",
  which means "answered with an error") and test the pure functions it calls. Not covered by a test: the 10-second
  timer itself, the dialog's `close` event and the real 403 flow in a browser.
- Anything visual (layout, colour) is outside this file; the screens below are described by what they say.

## What each screen shows

| Screen and state                                                 | What it shows                                                                                                                                                                                                                | Test (`tests/window/render.test.ts` unless named)                       |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Home, nothing waiting, nothing finished                          | "Nothing needs you right now." and "Nothing finished in the last 24 hours."                                                                                                                                                | `homeView` tests (empty inbox)                                          |
| Home, an item waiting                                            | a card: title, repository and number, kind tag, why, "Waiting N", Open in GitHub, Review again, Dismiss                                                                                                                      | card and button tests                                                   |
| Home, a notice about PRowlet itself                              | the label "PRowlet", its title, no links and no buttons                                                                                                                                                                       | card and button tests                                                   |
| Home, a review queued or running for an item                     | a tag on the card: "Queued for review · place N" (with "(reviews are paused)" or "(waiting for the usage limit to reset)" while held) or "Reviewing now"                                                                     | `says a review is queued with its place...`                             |
| Home, more than 1000 waiting                                     | "Older items are not shown: only the newest 1000 are looked at."                                                                                                                                                             | `says the Home list is cut at 1000 waiting items`                       |
| Home, items replaced by a newer commit or result (**fixed**)     | one quiet line: "N older item(s) was/were replaced by a newer commit or result, so it is / they are no longer listed." Nothing when none were                                                                              | `says once that items were replaced by a newer commit...`               |
| Home, Recent cut at 10 (**fixed**)                               | "Older entries are not shown." under the list                                                                                                                                                                                | `says older entries are not shown when a cap cut...`                    |
| Strip, running / paused by the owner / paused by the usage limit | the state word and its note, last check, queue counts, today's reviews and cost, Pause or Resume                                                                                                                              | strip and state tests                                                   |
| Strip, holds                                                     | one line each: administrator switch-off, circuit breaker, usage-limit wait (with its time **and zone name**, fixed), rate limit, GitHub reserve, "The service stopped while a review was running.", "(some figures missing)" | `names every hold on the strip...`; `names the time zone...`            |
| Strip, Pause becomes Resume (**fixed**)                          | one shared key, so keyboard focus stays on the button                                                                                                                                                                        | `keeps Pause and Resume on one key...`                                  |
| Pull page, a record exists                                       | heading, Open in GitHub, Copy link, Review again, Dismiss only while something waits; Why it needs you, Reviews, What PRowlet did, Notices, History                                                                          | pull view tests                                                         |
| Pull page, no record                                             | "PRowlet has no record of this pull request."                                                                                                                                                                                | pull view tests                                                         |
| Pull page, job states                                            | "Waiting in the queue", "In the backlog", "Reviewing now", "Finished", "Failed", "Replaced by a newer commit", "Dropped"                                                                                                     | `words every job state on the pull request page`                        |
| Pull page, nothing waiting                                       | "Nothing is waiting on you here." and no Dismiss                                                                                                                                                                             | `says nothing waits on the owner here...`                               |
| Pull page, a reminder                                            | listed under Notices as "Reminder"; never a card on Home                                                                                                                                                                     | `shows a reminder only under Notices...`                                |
| Pull page, records cut (**fixed**)                               | "Older records are not shown." only when this pull request's own notifications, history or jobs were cut                                                                                                                     | `says "Older records are not shown."...`; `tests/core/localApi.test.ts` |
| Pull page, a waiting item older than 500 other rows (**fixed**)  | still waiting, so Dismiss shows, as on Home                                                                                                                                                                                  | `tests/core/localApi.test.ts` (`still shows an item that waits...`)     |
| Pull page, Ask tab                                               | "Asking about this pull request comes in the next version." (not built)                                                                                                                                                      | Ask tab tests                                                           |
| Activity, empty / cut at 200 (**fixed**)                         | "Nothing has happened yet." / "Older entries are not shown."                                                                                                                                                                | `says what an empty Usage and an empty Activity are`; cut test above    |
| Usage, empty / one attempt / cut at 100 (**fixed**)              | "No review has run in this period." / "1 attempt" / "Older entries are not shown. The totals above count all of them."                                                                                                       | `counts attempts in the singular and the plural`; cut test above        |
| Settings                                                         | read only                                                                                                                                                                                                                    | settings view tests                                                     |
| Cannot reach the service                                         | banner "Could not reach PRowlet since HH:MM" over the last figures; the live region says it once                                                                                                                             | banner tests                                                            |
| The service answered with an error (**fixed**)                   | banner "PRowlet answered with an error since HH:MM. The figures shown are the last it gave."                                                                                                                                 | `words a reply with an error apart...`                                  |
| Session missing, expired or used (403)                           | the whole screen becomes "Open PRowlet again", polling stops                                                                                                                                                                 | sign-out tests                                                          |

## What each action does

| Action                       | When pressed                                    | The answer the owner sees                                                                                                                | Test                                                                  |
| ---------------------------- | ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Review again                 | newest job finished at the same head            | queues another review; the card then shows "Queued for review"                                                                          | `tests/core/window-actions.test.ts`, `tests/core/commands-state.test.ts` |
| Review again                 | job queued / reviewing                          | "was already queued; it now goes ahead of..." / "is being reviewed now"                                                                  | same                                                                  |
| Review again                 | not allow-listed, never seen                    | "Could not do that: ..." with the command's sentence                                                                                     | same                                                                  |
| Dismiss                      | an item waits                                   | "dismissed X from your inbox on this Mac only; nothing changed on GitHub"; the card leaves at the re-read                               | `tests/core/dismiss-command.test.ts`                                  |
| Dismiss                      | nothing waits (stale card)                      | "nothing to dismiss for X: ..." (success styling)                                                                                        | same                                                                  |
| Pause / Resume               | running / paused / stale                        | "Paused. ..." / "Resumed. ..." / "Already paused. ..." / "Not paused."                                                                  | action outcome tests                                                  |
| Any action                   | the answer is slow (503) or the connection drops | "PRowlet may still be doing that; the screen will show it shortly."                                                                      | action outcome tests                                                  |
| Any action                   | the session is gone (403)                       | "Open PRowlet again"                                                                                                                     | action outcome tests                                                  |

## The terminal UI and the commands that feed the same states

The terminal UI (`prowlet tui`) reads the same `readInbox` the window does, so the counts agree.

| State                                                             | What it says                                                                                       | Test                                                                       |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Dismiss or Review again from the detail screen (**fixed**)        | the command's answer stays after the refresh, though the detail closes if its item left the list | `tests/core/tui-state.test.ts` (`keeps a command's answer...`); `tests/core/ui-command.test.ts` (`d then y from the detail screen...`) |
| Item gone while the detail is open and no command ran             | "that item is no longer on the list"                                                               | `tests/core/tui-state.test.ts`                                             |
| Inbox cut at 1000 / Activity cut at 200 (**fixed**) / empty      | "older items are not shown: only the newest 1000 are looked at" / "older entries are not shown" / "nothing has happened yet" | `tests/core/tui-render.test.ts`                                            |
| Detail of a pull request                                          | reads that pull request's own notification and history rows, so a busy store cannot hide them      | `tests/core/ui-command.test.ts`                                            |
| Health line, here and in `prowlet inbox` (**fixed**)              | adds "the service stopped while a review was running" when that is so                              | `tests/core/inbox-command.test.ts`                                         |
| `prowlet status`, today row (**fixed**)                           | "1 review, no daily cap" / "N reviews, no daily cap"                                               | `tests/core/commands-state.test.ts`                                        |
| History of a given-up review (**fixed**)                          | "given up after 1 attempt" / "N attempts"                                                          | `tests/core/commands-state.test.ts`                                        |

## Known gaps

- The window shows nothing about a pull request GitHub has closed or merged until the service's touch sweep marks the
  item (hourly for the first day, then every 6 hours); the store alone cannot know.
- Review again on an item whose review is refused for a fixed cause (too big, a `REVIEW.md` hit, an unreadable tree)
  queues a job that fails the same way; the only feedback is "queued" and then a new card with the same reason.
- Absolute times in the browser use the browser's zone; "Today" figures use the owner's configured zone. The usage-limit
  line names its zone so the two can be told apart; the banner's clock is 24-hour in the browser zone.
- Opening the page at `localhost` instead of `127.0.0.1` is refused with a bare JSON error, not a page.
- The terminal's health line does not show today's cost.
