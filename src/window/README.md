# The window

The page `prowlet open` opens: a local page served by the running service, with no build step. It reads the local API
(`/api/inbox`, `/api/pull/...`, `/api/activity`, `/api/usage`, `/api/settings`, `/api/memory`) and asks the service to do twelve things
(Pause, Resume, Review again, Dismiss, Post as a Comment review, Dismiss finding, Remember this (a dismissal that also keeps the reason as a note), Undo dismissal, Keep a note, Remove a note, ask a question and cancel one) by running the terminal's own commands, except Post, which is the window's own and the only one that writes to GitHub. How the API, the session and the
guards work is in `src/core/README.md`, "The local API"; this file is about what the page shows and does.

```
 address (home, a pull request, activity, usage or settings)
        |
  parseRoute ──► api path ──► fetch ──► JSON ──► view function (render.js, home.js, lists.js, pull.js, screens.js) ──► nodes ──► DOM (app.js)
        |                                           ^
        |                                           └─ pure: tests build the nodes and read their text
        └─ read again when GET /api/pulse says the store changed (asked every 2 s while visible; 10 s at the latest), on Refresh, and after each action
```

- `render.js` holds the shared helpers, the frame (tabs, sidebar, status bar) and the other screens (the pull request
  page's frame, the messages) as pure functions; Activity, Usage, Settings and the palette's data side are in
  `screens.js`, so a test calls them from node; `home.js` holds Home and `lists.js` the list screens, and both
  import the helpers from `render.js` (never the other way; `lists.js` also takes the row menu and the age words from
  `home.js`). `ask.js` holds the Ask tab (below) and `pull.js` draws it. All are page files the service serves, and all ship in the package.
- `app.js` only connects them to the page: fetch, focus, the dialog, the timer. It has no behavioural test of its own.
  What it decides is in `render.js` and tested there: `fetchJson` (only a `fetch` that rejects is `Unreachable`; a 403 is
  `NeedsOpen`; any other status, unreadable JSON, or a reply the view cannot draw means the service answered, so the banner
  says "answered with an error") and the refresh and action functions. A few source-reading tests remain for wiring that
  no function can show (the notice timer, the dialog, `answeredBadly` being what `app.js` calls). Not covered by a test:
  the timer itself (its decisions are `pulseSucceeded`, `pulseFailed` and `readFailed`, which are tested), the dialog's `close` event and the real 403 flow in a browser.
- Anything visual (layout, colour) is outside this file; the screens below are described by what they say.

The styles are one sheet for what every screen shares and one per area, linked by `index.html` in this order. A new
sheet or script is added to `index.html` and to `PAGE_FILES` and `PAGE_ROUTES` in `src/core/localApi.ts`.

```
window.css   tokens, reset, frame, shared parts, the reduced-motion rule
owl.css      the owl and what moves with its state
home.css     Home
lists.css    needs you, a group's page, finished lists, backlog
pull.css     one pull request and its Ask tab
screens.css  activity, usage, memory, settings, the palette, the dialogs
```

Three scripts hold what screens are built from, as plain functions returning node trees:

```
parts.js   card, strip of numbers, two-line rows, chip, findings mark, tabs in a track,
           filter pills, banner, foot message, buttons, value bar, empty list with the owl
icons.js   every icon, as SVG paths; decoration, so a button with only an icon is named
owl.js     the owl's ten states, their words, and its drawing with the ring of sixty marks
```

Their looks are the "Shared parts" rules of `window.css` and `owl.css`. A drawing's elements are made in the SVG
namespace of the page's own owl, and take only the drawing attributes `toDom` lists.

`owlState` of `owl.js` follows the order of the menu bar's icon (`iconFor` in `src/core/menubar-model.ts`); a test holds
the two together for every combination of facts. A failed GitHub check carries its kind in `health.lastFailure`, so a
sign-in that expired is a problem and a lost network is "Trying again". These parts are not on a screen yet: the header's
owl and every screen are still drawn by `render.js`, `home.js` and the other view files.

## The frame

![The owl in each of its ten states with its word under it: Watching, Needs you, Reviewing, Needs you and reviewing, Waits for Claude, Trying again, Quiet hours, Just approved, Paused and Problem](../../docs/images/owl.jpg)

Every screen sits in the same frame, drawn from one `/api/inbox` reply (the screen's own data comes from its own
request; on Home they are the same reply). The frame is dark only (`color-scheme: dark`): its colour, type, spacing and
radius tokens are CSS custom properties at the top of `window.css`. Every control has a 2 px accent focus ring (inside
the edge in the side menu, so nothing clips it), and focus moved by a script, to the page or its heading, shows it too.

Every colour a text is drawn in reads at 4.5:1 or more on every surface, and every mark that carries meaning at 3:1
or more on a panel. `tests/window/contrast.test.ts` measures both from the style sheets themselves; a colour that
fails is changed at its token, not at the place that uses it.

```text
+--------------+----------------------------------------------------------------------+
| (owl) PRowlet| #page-slot: the screen's title      [Jump to ... K] (refresh) [Pause]|  52 px
| state word   +----------------------------------------------------------------------+
| Home         | banner, only while PRowlet cannot be reached                         |
| Activity ... +----------------------------------------------------------------------+
| Open         |                                                                      |
|  api #412  x |   main#screen: the screen, the only part that scrolls                |
| Waiting      |                                                                      |
|              |                                          (an action's answer)        |
| Last 24 hours+----------------------------------------------------------------------+
| Repositories | status bar                                                           |  28 px
+--------------+----------------------------------------------------------------------+
  216 px. A 2 px line in the owl's colour lies along the top of the window.
```

```text
  below 900 px                                        below 720 px
+---------------------------------------------+     +-----------------------------+
| owl  Home Activity Usage ...      [Lists 3] |     | the screen's title          |
| api #412 x   web #7 x   (open pulls)        |     |          (K) (refresh) Pause|
| title                 (K) (refresh) [Pause] |     +-----------------------------+
+------------------------------+--------------+
|   the screen                 |  the lists,  |   open over the page from the
|                              |  when open   |   "Lists" button
+------------------------------+--------------+
| status bar                                  |
+---------------------------------------------+
```

A screen's first node is `pageHead(...)` (`parts.js`); `show` in `app.js` moves it into `#page-slot` in the top bar, where
the heading keeps `id="title"` and the focus rules. A screen without one keeps its own heading in the content. A screen
made of `columns(...)` reaches the foot of the window however little it holds, and grows past it with what it holds.

**One frame.** Home, Activity, Usage, Memory, Needs you, a group's page, Backlog and every list of the last 24 hours are
built the same way, so nothing jumps between them:

```text
 title and one sentence (the top bar)
+-------------------------------------------------------------+
| strip(...): one row of figures, at least 76 px high         |
+------------------------------------------+------------------+
| the main card: at least down to the foot | the side column, |
| of the window, however few its rows      | 286 px           |
+------------------------------------------+------------------+
  below 900 px the side column goes under the main card
```

The three parts start at the same place and are as wide on every one of these screens, with a day's rows and with none,
and a main card with little in it ends at the same height. Home's figures may take two rows at 1000 px, and its banner stands over the columns,
either of which lowers what stands under them. Where the main column is narrow (beside the side column in a smaller window) a card arranges itself inside: a
history row and a run of Usage stack, and a group's preview goes under its rows. Settings and a pull request's page have
frames of their own. The flow `the frame stands still` measures all of this.

### One scroll

`main` is the only part of the window that scrolls up and down. The side menu, the top bar and the status bar stand
still; cards, lists, columns, a pull request's tabs, Activity, Usage, Memory, Settings and the conversation grow with
what they hold and are part of that one page. A scroller inside a scroller makes the reader guess which one a wheel or
a key will move, and each screen moved differently, so there is one rule for all of them.

```text
 main (scrolls; keeps its scrollbar's room, so nothing moves sideways between screens)
  | sticks to the top:    table headings, a pull request's tabs, a side column that fits, a group's preview
  | sticks to the foot:   the Ask tab's writing field
  | everything else:      part of the page
```

- **What may scroll by itself:** the side menu as a whole when the window is too short for it, an open dialog, menu,
  the owl's panel or the narrow window's lists, a text field, and code, drawings and wide tables sideways.
- **Side column.** Where it stands beside the main column and, with its folds closed, is no higher than what is left of
  the page, it stays in view (`fitSide` in `app.js`, again when its height or the window changes); a higher one goes
  with the page. A list opened in it (such as "List the files") does not send it away: what was clicked stays where it
  is, and the list's end comes into view as the page is scrolled to its end. Near the end of the page the row is made
  long enough for the opened column (`held`), so the page grows below instead of pushing the column up.
- **Preview** of a group's page: it stays in view and is never higher than the page. What does not fit is cut, faded,
  with "The rest is on the pull request page." over its buttons (`fitPreview`).
- **Where the page is.** A screen opens at its top, Back and Forward return to where it was left, and a live update
  never moves it: focus given back after a redraw never scrolls (`giveBack`). A tab switched to begins at its start, and
  Back to a pull request left on Ask opens its Review tab at the top. The Ask tab opens at its newest answer, and a new
  answer brings the end into view only when the reader was at the end.
- **What is being read.** A row that comes in above the view would push everything down, so a redraw remembers the first
  rows and cards in view by their `data-key` (other keyed things only where there are none) and puts the topmost that is
  still there back where it stood (`readingPlace` and `holdReading` in `app.js`, `heldMove` in `render.js`). One that
  moved to another place in its list, with none of the others, is not followed: the page stays with the others. A row's
  key names its pull request, never its place in the list: once a waiting pull request is under review, a place would
  point to the next one. At the very top of a page nothing is held: news shows there. The Ask tab keeps its own place.
- **Focus is never under what sticks.** `fitStuck` measures the table heads or the tabs and the writing field; `main`
  keeps the top clear with `scroll-padding`, and what the field covers keeps clear of it with `scroll-margin`. The
  conversation is not a tab stop of its own.
- **Keys.** With focus on the screen's title, nowhere, or on a control around the page (Refresh, the owl, the side
  menu), the arrows, Page Up and Down, Space, Home and End move the page (`scrollKey`). A field, a dialog and an open
  menu keep their keys, and Space on a button presses it.
- **Scrollbar room.** `app.js` measures it into `--gutter`, so the top bar, banner and status bar end where the
  content does.
- **The check.** The flow `one scroll for the whole page` (`tests/window/flows/scrollFlows.ts`) opens every screen and
  state over a day with more than fits, at 1440x900, 1280x800, 1024x700, 840x600 and 420x800, and fails for any other
  element that scrolls up and down, a scroller in a scroller, content cut off with no way to reach it, or a side column
  that fits and scrolled away. Its other steps check that a redraw after a click moves nothing, that a list opened in the
  side column stays put, that no tab stop lands under what sticks, the page keys, the side menu, a very low window with
  the banner up, and Back to the Ask tab.
- **The side menu** keeps its scrollbar's room, taken from the gap beside it, and scrolls to the current screen's row
  when a screen opens. At 200% zoom of a small window with the banner up, the open pull requests' row, the title's
  sentence and the status bar give the page their room.

The page itself never scrolls. `main` and the side menu are positioned, so the text kept for screen readers inside them
(`.sr`, placed absolutely) moves with them instead of stretching the document.

**The lists on a narrow window** (below 900 px). The side menu is one row: the five screen links and a "Lists" button
carrying the number of pull requests that need you (amber, with "N need you" for a screen reader, "1 needs you" for one;
nothing when the number is zero). The button opens the rest of the side menu over the page and focus goes to its first
link. The open lists take at most the room under the side menu's row, down to the status bar, whatever banner or notice
is showing, and, as an open menu, scroll inside it. A choice, a click outside, tabbing out, Escape, a change of screen or widening the
window closes them. After Escape, a click on a part that takes no focus (the status bar), or a choice of the screen
already shown, focus is back on the button; a click in the content leaves focus on the content; after a choice of
another screen it is on that screen's heading. Narrowing the window while a list link has focus moves focus to the
button, since the link is then hidden. `setLists` and the listeners beside it are in `app.js`.

**What gives way when room is short**, each by the room the part really has:

| Part | When | What happens |
|---|---|---|
| Home's table | its card is 740 px or narrower, then 620 px, 540 px, 420 px | Took and Cost go; then Waited; then the reason goes under the title; then the label goes over it |
| A group page's rows | the column beside the preview is 880 px or narrower | the row stacks: reference with the age and menu at its end, then title, first finding, then the counts with the author after them |
| The other lists' rows | window below 1200 px | stacked the same way; a finished row's last line holds its counts, "Now" and the author |
| The list screens' repository column | window 1200 to 1365 px | 170 px, so the title keeps its room |
| The search button | the window is below 720 px | only its icon and shortcut show (its name for a screen reader stays "Jump to a pull request or run a command") |
| A setting's row | window 560 px or narrower | the value and its key go under the name, and a long key wraps |
| The open tab | still wider than the strip | it shrinks, cutting the repository's name, never the number |
| The open pull requests | they do not fit: down the side menu (a quarter of the window's height, at most 260 px), or across the row below 900 px | the rest are behind "N more" |
| The palette's pull requests | window 560 px or narrower | reference, then title, then tag, each on its own lines |
| The owl's state word | window below 900 px | shown only where the owl does not say that all is in order (paused, waiting, trying again, a problem, unknown), wrapping, never cut; the wordmark is then read, not shown |

**Top bar.** The screen's title and its one sentence on the left (above), then the search button ("Jump to a pull
request", ⌘K on macOS, Ctrl+K elsewhere), which opens the command palette (`openPalette()` in `app.js`), Refresh (an icon,
named), and Pause or Resume (from `health.paused`), with the same confirmation dialog and action as the one on Home.
`isPaletteKey` in `render.js` decides the shortcut: the platform's key with K, nothing else held (not Alt or Shift), no
confirmation dialog or palette open, and the key not typed into an input, a textarea, a select or editable text.

**Side menu.** Rows are 30 px (28 px in a window under 900 px high, 26 px under 850) with a gap between its groups,
so that every list, four repositories and three open pull requests fit at 800 px; where they do not, the menu scrolls
as one. From the top: the owl with the name and the state word; the five screens with their icons (the current one
is raised); **Open**, one row for each pull request opened (the repository's own name and `#number`, the full name in its
title, and a button to close it); then the lists. Open pull requests live in the page only (stored for the
moment of a reload after an upgrade, below) and are capped at 8: opening a ninth closes the one opened longest ago. Only
whole rows show: when they do not fit, `fitTabs` (in `render.js`, applied by `fitTabBar` in `app.js`, again on every
resize) keeps the one on screen and then the others in order while they fit, and an "N more" button after them opens the
palette with the open pull requests first. Closing the one on screen goes to its neighbour, or Home when none is left;
closing another changes nothing on screen.

The lists are **Waiting** (Needs you, with Drafts ready, Blockers and Your call under it, and Backlog), **Last 24 hours**
(Commented, Approved, Changes asked, No findings, Failed) and **Repositories**. No row leads to an empty screen: Needs
you, Backlog, Commented and Approved always stand, in the same places; Drafts ready, Blockers, Your call, Changes asked,
No findings and Failed are there only while they hold something or are on show; a repository only while something of it
waits or finished, or it is the one on show ("Nothing in the last 24 hours." when none is). Wherever the results stand in
a row, the order is Commented, Approved, Changes asked, No findings, Failed. A top row has an icon and a nested one a small square, in the list's colour and hidden from screen
readers because the words carry the meaning. The counts all come from the one inbox reply (`sideCounts` in `render.js`)
and are tabular figures. When the inbox cut its waiting list (`truncated`) every waiting count and every repository count
shows a plus; the outcome counts are true counts and never do:

| Row | Count is | Opens |
| --- | --- | --- |
| Needs you | the items in `needsYou` | Needs you (`#/needs-you`) |
| Drafts ready | `needsYou` items of kind `draft_ready` | Needs you, with the Drafts ready chip chosen (`#/needs-you/drafts`) |
| Blockers | the drafts whose `counts.blocker` is above zero | the Blockers page (`#/needs-you/blockers`) |
| Your call | `needsYou` items of kind `needs_you` | Needs you, with the Your call chip chosen (`#/needs-you/your-call`) |
| Commented, Approved, No findings, Failed | `home.outcomes24h`: the true count of each outcome in the last 24 hours (a store count, not the length of `recent`) | `#/posted/comments`, `#/posted/approved`, `#/posted/no-findings`, `#/posted/failed` |
| Changes asked (a tab, a sidebar row and a "Finished today" row, each only when it is above zero) | `home.outcomes24h.requested`, `home.endedToday.requested`: the posted reviews that are requests for changes, counted apart from Commented, never in it and never as approvals | `#/posted/requested` |
| Backlog | `home.kpis.queue.backlog` | Backlog (`#/backlog`) |
| Each repository | "waiting · finished": its items waiting now and its reviews finished in the last 24 hours; a repository with only finished items shows 0 waiting; at most 12 are listed, the rest in one line | the repository's Needs you list (`#/needs-you/repo/<owner>/<name>`) |

Beside the "Repositories" heading stand the words "waiting · done"; the whole sentence ("Repositories show: waiting on
you now · finished in the last 24 hours") is its title and what a screen reader hears. A repository name is one name drawn
in two parts by `repoName` (the start with an ellipsis, the end of the repository's name and its slash kept), with the
full name in the row's title. A shortened start gets exactly the width of the letters that fit (`fitRepoNames` in
`app.js`), so no gap is left before the name's end. The row of the list on screen is the current page (`aria-current`). No count is ever made
up: when the inbox cannot be read the lists say "Could not read the lists."

The addresses of two lists the window no longer has, `#/people` and `#/bots` (and `#/next/people`, `#/next/bots`), open
Needs you and mark its row, so a saved link still leads somewhere.

**Status bar.** From `health` (the poll's, which is newer than the last full read), in this order: the state word (while something waits on you, the service runs and the last read worked, the owl's word, such as "Needs you, reviewing"), then
reviewing (with "since 3:05 PM" while one runs: the service keeps no per-pass progress, so nothing more is said) and how
many are "in line"; "Interrupted" when the service stopped while a review was running and "GitHub check failed:
<sentence>" when the last pass could not reach GitHub (a rate limit, a refused sign-in, no network); then, aligned to the
right, "GitHub checked 40 s ago" (from `health.lastCheckAt`). What is no news is not said: how old the page is appears
only while it is behind, as a segment of its own that never shrinks or drops, "Not up to date: last read 24 s ago" in
amber while the poll fails (the age of the last read of the documents that worked) or "Could not read this page, trying
again" in amber when the poll works and a read failed; "Times in <zone>" only when the service's zone is not the zone of
this machine; a usage limit only while one holds ("Claude usage limit until Dec 26, 12:02 AM zone", followed by "· next
check 10:37 AM zone" or "· checking now" from the health block's `nextCheckAt` and `checking`, with the date on the check
when it is another day than the end; with neither, "or sooner" while PRowlet keeps checking, so not while it is paused or
stopped). GitHub requests left stand only while PRowlet holds background checks back for them (it records the figure only
then). Last is today's cost at API prices, "$4.20 today", or "at least $4.20 today" when a figure is missing; its tooltip
says it is not a bill. The bar counts no failed jobs: the Failed list holds the reviews of the last 24 hours that did not
finish. When the bar is short of room "Times in <zone>" goes first, then the last GitHub check.
The state word is the first of: **Stopped** (no service holds the lock), **Failing in a row** (the breaker),
**Usage limit until Dec 26, 12:02 AM zone** (with its day: a weekly limit ends days from now), **Switched off by an administrator**, **Paused**, **Running**. Stopped, paused and the
holds are amber; Running is green; the dot of the others is a ring, so colour is never the only signal. Under 900 px the
counts and the requests left are hidden (`sb-seg q`) and the bar wraps; the state word, a usage limit that holds and the
cost stay. At 560 px and under the time zone is hidden too, so the bar takes two rows, not three.
Where dropping those is not enough (beside the side menu, or at 200% zoom), the bar takes a second row.

**The brand.** The lockup at the top of the side menu is the owl beside the name "PRowlet" in Inter 600, near white.
The palette is tokens at the top of `window.css`: black `#0B0E14` (the owl's ink and the favicon tile), phosphor green
`#5CF25C` (the face), mid `#2FB84A`, deep `#17702F` and pale `#D8FFD8` (the wordmark). The face is drawn by `owl.js` with
the same ears, beak and ringed eyes as `favicon.svg` and the menu bar's pictures (`src/menubar-tiles`).

**The owl.** `owlState` (`owl.js`) picks one of ten states from the inbox, in the menu bar's order, and `app.js` writes it
to `#owl[data-state]` and to `body[data-owl]` (which colours the line on top and the status dot; paused also drains the
colour from the side menu and content). `drawOwl` draws the face in its ring of sixty marks (`owl(...)`), the amber badge
with the number that needs you, and the word beside it; while a review runs the ring lights one mark for each minute so
far, out of an hour. The owl is a button (a `details`): it opens the list of the ten states with what each means, the one
shown marked, and closes on Escape (focus back on the owl), a click outside or a change of screen. It only explains; it
switches nothing. A usage limit is "Waits for Claude"; before the first answer and after a failed read the owl is grey and
the word is "Checking" or "PRowlet cannot be reached". Every state has its own eyes or pose, so none rests on colour or
movement alone, and the status bar says the service's state in words. The movement is CSS only (`owl.css`); under
`prefers-reduced-motion: reduce` a rule at the end of `window.css` stops all of it.

**The messages.** The banner (under the top bar) is shown only while PRowlet cannot be reached or answers with errors,
with the button that copies `prowlet status`. The answer to an action appears at the foot of the window, above the status
bar, with the read-only box for a link the clipboard refused right under it. The signed-out screen and a screen that
could not be read stand in the middle of the window under the owl.

**The owl where there is nothing.** A list with nothing in it shows the owl and its ring (`emptyList` in `parts.js`);
`owl()` draws the quiet owl for a name that is no state, so it is never drawn without its eyes.

**Fonts.** Inter (400, 500, 600, 700) and JetBrains Mono (400, 500, 700) are bundled in `fonts/` as woff2, both under the SIL
Open Font License 1.1: Inter, copyright The Inter Project Authors (`LICENSE-Inter.txt`), and JetBrains Mono, copyright
The JetBrains Mono Project Authors (`LICENSE-JetBrainsMono.txt`), each licence text beside its font and named in the
NOTICE, and served by the local API from fixed paths
(`/fonts/<name>`, see `PAGE_ROUTES` in `src/core/localApi.ts`). The Content-Security-Policy is `default-src 'self'`
with `font-src 'self'`: the page never asks another host for a font or anything else. A woff2 file is held in memory as a
latin1 string and sent as its bytes (`binary` in the response); the package gate does not read the font files as text but
still reads their licences.

**Also here.** A repository row in the sidebar opens that repository's Needs you list, and the command palette is in.

## When something cannot be said

The page says nothing it cannot back up, and no click leads nowhere.

| Situation | What the page does |
| --- | --- |
| An address cannot be read and the screen on the page is another address's (a first load, or a click on a side link, tab or pull request while the service is down or answering with errors) | draws "Cannot read <title>" with why, what to do and a **Retry** button (`cannotReadView`), with that address's title and current side link; it also retries by itself at the next full read |
| The same address cannot be read again | the screen stays, under the banner |
| The banner, when nothing was ever read | says nothing about figures shown |
| The service cannot be reached, or answers with errors, with a screen already drawn. This is what a real stop looks like: the window is served by the service's own process | the screen is drawn again from what was last read, in the past form (`setConnectionLost`): Home heads its panel "Reviewing when last read" with no running time, the status bar says "1 reviewing when last read", and the pull request page and list row tags say the same; the banner says since when, when the figures shown were read, what to run, and has a **Copy command** button |
| The service says it is stopped while it still answers (rare: the lock is free but something serves the page) | Home heads its panel "Interrupted" with no running time, the status bar says "0 reviewing, 1 interrupted", and the pull request page and list row tags say "Interrupted" for a review still recorded as running (`runningWords`) |
| What to do about a stopped service | every sentence says "If it does not come back, run prowlet status in a terminal." (`STATUS_COMMAND`, `START_SERVICE`), with a **Copy command** button in the banner, on Home's alert and on the pull request page. It does not name `prowlet service install`: that is not the answer on a machine with no background service, or for someone running `--no-service` or `--dry` |
| A hold on reviews: the service stopped, switched off by an administrator, failing in a row, the usage limit, a pause, a rate limit, the GitHub request reserve, the daily cap, quiet hours | "Next in line", the Backlog's intro and the heading of Home's alert are one sentence (`holdWords`); the first that holds, in that order, is named |
| The address changes, or the session ends, with the confirmation or the palette open | the dialog closes and nothing is sent |
| The session ended | the message gives `prowlet open` with a **Copy command** button, and the top bar says nothing about the service's state |
| Back or Forward to a screen | it is scrolled to where it was left (`newScrollMemory`, kept for the life of the page); a click on a link, tab, palette item or menu row opens it at the top, told apart by the mark the page leaves on each history entry it has shown. A pull request left on Ask comes back at the top of Review |
| Review again on a commit whose review ended for a cause a new one meets again (too big, a `REVIEW.md` hit, an unreadable tree, the safety scan, a path outside the checkout, the review budget) | the pull request page's header and confirmation say to expect the same stop, and what would have to differ (`story.sameStop`, made in `src/core/pullStory.ts`); it is not blocked. The row menus on Home and the lists do not carry the pull request's record, so their confirmation does not say it |
| A reason typed in **Dismiss** or **Remember this**, then the address changes, or the command refuses it | the dialog for that finding opens with it again, until it has been sent and accepted; an emptied field forgets it. Kept for the life of the page, and handed over when it reloads after an upgrade |

## Staying live

```
 every 2 s while the window is visible
   GET /api/pulse ──► { mark, app, health }               cheap: the store's change mark, the running version, the health block
        │                    │
        │                    └─► status bar (the figures of the health block) drawn at once
        └─ mark differs from the last one, or the last poll failed, or 10 s since the last read
              └─► the screen's own document and /api/inbox are read again (as before) and the screen is redrawn
 a poll that fails or takes over 4 s ──► "Not up to date: last read N s ago" in the status bar; after 10 s the read that follows
                                         raises the banner as it always did
```

- The timer chain ends only when the window is hidden or signed out; a poll that throws still schedules the next one,
  and no request can hang it: `fetchJson` gives up after 8 s (the poll after 4 s) and counts that as unreachable.
- A read that failed is not tried again for 10 s (`readFailed`), so a service that is down is asked once per tick, not
  three times.
- A poll that cannot be answered also changes the state word: "Running" is replaced by an amber "Not reachable" (the
  health block is the last one heard, so it would be a guess), and the age of the page stands next to it. That age is the
  age of the last read of the documents that worked (`fullReadAt`), not of the last poll. When the poll works but the
  documents could not be read, the state word stays and the bar says "Could not read this page, trying again" in amber.
- The age of the page ("Not up to date: last read N ago", or "Could not read this page, trying again") is a segment of
  its own that never shrinks or drops, and is there only while the page is behind. When the bar is too narrow for
  everything, `fitStatusBar` hides "Times in ..." first, then "GitHub checked", only as far as the room needs; the queue
  segments go below 900 px.
- The first read after the page loads and a manual Refresh each take the change mark just before they read, so a change
  made during the read is seen by the next poll and a Refresh is not followed by a read of the same thing.
- The change mark moves on any write to the state database, by the service or by a command in a terminal, so a review
  that finishes, an item handled in the terminal and a new request all show within about 2 seconds. What does not show
  that fast is upstream of PRowlet: GitHub is checked every 60 seconds, a moved head every 5 minutes, and a handled or
  merged pull request leaves Needs you at the next touch sweep (hourly for a day, then every 6 hours).
- **What the change mark does not see.** The mark moves on writes to the state database, so anything that changes with
  the clock or outside it is picked up only by the 10-second fallback read, and each has that bound: quiet hours
  starting or ending, a pause or a usage-limit hold expiring, "today" rolling over at the owner's midnight, a throttle
  ending and the reviews held back for a GitHub rate limit (each at most 10 seconds late, plus up to 5 seconds when the
  health block comes from the pulse cache), settings edited in the terminal (at most 10 seconds), and the service lock
  (the service starting or stopping; the status bar shows it within about 5 seconds because the pulse answer is kept
  that long while the mark is unchanged: reading the lock means a file read and a check of the process on every poll,
  which is not a cheap read, so the pulse cache is not keyed on it).
- Measured with the API test rig (a store read counted per method call, a pinned clock, one window idle for a minute:
  a poll every 2 seconds and the heavy documents every 10 seconds; `an idle minute` in `tests/core/localApi.test.ts`):

| Screen | Requests per minute, before | after | Store reads per minute, before | after |
| --- | --- | --- | --- | --- |
| Home | 6 (all `/api/inbox`) | 36 (30 `/api/pulse`, 6 `/api/inbox`) | 114 | 184 |
| A pull request | 12 (6 pull, 6 inbox) | 42 (30 pulse, 6 pull, 6 inbox) | 186 | 256 |

  So an idle window asks five times as often, but 20 of the 30 polls are answered from the pulse cache with one
  `changeMark` read and the other 10 read the health block (5 reads each): 70 reads a minute for the polls, measured. The
  heavy documents are read as often as before (every 10 seconds). The price of seeing a change in 2 seconds instead of
  10 is 70 more store reads a minute while nothing changes (61% more on Home, 38% on a pull request page). When
  something does change, the heavy read happens at once instead of up to 10 seconds later.

### When the session is refused

A `403` turns the whole window into "Open PRowlet again": the sleeping owl, that reviews go on without the window, and
a card with the two ways back, **From the menu bar** (click the owl, then Open PRowlet) and **From a terminal**
(`prowlet open`, with a button that copies it). The menu bar exists on macOS only, so elsewhere (`navigator.platform`) the
terminal is the one way shown. The poll stops. Either way opens a window that signs in, and a
window of the same browser shares its cookie, so the old one can recover:

```
 the signed-out window is shown or gets focus ──► one GET /api/pulse
        ├─ 200  ──► carries on at the same address, with what was typed
        └─ 403, or no answer ──► stays; the next try is after it was left (hidden or unfocused) and shown again
```

Nothing is asked while it stays out of sight or in front: asking again would be refused again, and a refusal is worth a line in the
service's log (at most one a minute).
The page the service sends for a used or expired code has the same words and no script, so it does not recover.

### Taking the new page after an upgrade

A window stays open for weeks, and an upgraded service serves a newer page than the one in it. So the page compares
the versions the pulses name and loads itself again, at the same address.

```
 first pulse that names a version ──► pageVersion (the PRowlet this page was read from)
 every pulse of the 2 s poll      ──► serviceVersion
        │
        ├─ the same, or a pulse without `app` (an older service)          ──► nothing
        └─ another ──► would it interrupt something? (`holdsReload`) ── yes ──► wait for a later tick
                              │ no
                              └─► `claimReload` ── already reloaded for it, or less than 60 s ago ──► nothing
                                        └─ recorded, with what the page hands over ──► location.reload()
                                                                                              │
                                             the new page takes it once (`takeLeft`) ◄────────┘
```

- **Held back** while any of these is true: words in the new note field or in the field that has the focus, a question
  being sent, an open dialog, palette, row menu or the narrow window's lists, a message on show (a failure can carry the
  only copy of what was typed) or the field of an address to copy, an action still running. Each of them ends with what
  the owner does on the screen in front of them, so nothing holds an old page for good.
- **Handed over:** the open tabs, the pull request's inner tab (Review or Ask), and what was typed and not sent on any
  screen: dismissal reasons kept for their dialog, and questions, with the word on one that got no answer (`leaveAsk` and
  `takeAsk` in `ask.js`), so a later read still finds out whether it was taken. `takeLeft` drops whatever is not of that shape. The
  opened groups, the chips and the scroll position start afresh.
- **When:** at a tick of the 2 s poll, and right after the first good read when a signed-in window is shown again.
- **No reload loop.** The tab's session storage keeps, under `prowlet-reloads`, the versions it reloaded for (the last
  16, `RELOADS_KEPT`) and when. A version gets one reload; a service that answered with a new one every time would get
  at most one a minute (`RELOAD_GAP_MS`). Storage that cannot be read or written means no reload.
- **Known limits.** Going back to an older version and then to the same newer one does not reload a second time. If the
  service stops between the poll and the reload, the browser shows its own error page (Chrome tried again by itself once
  the service was back; other browsers were not tried). A reload by hand mends both.

## Home

![The PRowlet window's Home: figures across the top, a table of pull requests that need you, are being reviewed, wait in line or finished today, and beside it the owl, the requests and reviews of each hour and how today's reviews ended](../../docs/images/home.jpg)

![Home in a window 420 pixels wide: the screens across the top, the figures in two rows and the table's rows stacked](../../docs/images/narrow.jpg)

Home is one table of pull requests in the middle, the numbers in a strip above it and, beside it, the owl, the hours and
how today ended. The screen reaches the foot of the window and grows with its rows; the header row of the table sticks
to the top of the page. Below 900 px the side column goes under the table.

```
Home  Seven pull requests need you. One review is running and two are in line.
+------------------------------------------------------------------------------------+
| Needs you | In line | Reviewed, last hour | Usual wait | Started today | Used today|  strip
| [ banner, only when something is off                          [action] [action] ]  |
+--------------------------------------------------------------+---------------------+
| Today . Needs you 7 . Commented 32 . Approved 2 . Failed 1   | owl, "Reviewing now"|
| Result | Pull request | Findings, or the reason | Waited Took Cost Ended | 6 m    |
| Draft  | title             | 1 blocker        |  ...              ... | Since 6 AM  |
|        | acme/api#101, sam |                  |                       |             |
| Review | ...               | since 4:21 PM    |                       | Finished    |
| In line| ...               | not started      |                       | today       |
+--------------------------------------------------------------+---------------------+
```

Everything comes from `inbox.home` and `inbox.health` of the one `/api/inbox` reply; the meaning of each field is in the
README's "The inbox and its JSON" and how it is computed in `src/core/README.md` ("Home's figures"). Nothing is sample
data: a figure the records cannot give is not drawn.

| Block | Shows | Computed from | Left out |
| --- | --- | --- | --- |
| Needs you | the waiting items (a plus when the list was cut at 1000) and "N drafts, M your call", or "nothing waits on you" | the waiting items | |
| In line | queued jobs, and under the number how long the oldest has waited ("longest waits 50 m"), else the backlog's size, else "nothing waits"; the cell opens Backlog while there is one. The age counts from when a job was found, or for a job you asked for or promoted from the backlog, from when it was last asked for (its last update), not from its original creation | the jobs table | the headline is the queued jobs and not queued plus backlog: backlog entries are pull requests found at the first start that never review on their own, so counting them would drown the real queue |
| Reviewed, last hour | jobs that ended `done` in the last 60 minutes (a review that left a draft or the call to you is one; it is not a "finished" review) (dry runs left out), the requests found in that time, "N new requests" (the pull requests the first start listed as backlog are never counted, even after one is promoted) | `listFinishedReviews`, `listArrivals` | |
| Usual wait | the median from a request being found to its review starting (the same wait as the Waited column), over the last 24 hours (rolling); the cell reads "before a review starts" and its tooltip says how many reviews it is over | the start of each review finished `done` less when the job was found, dry runs left out | the whole cell when no finished review has a wait: none finished, or each was asked for again or promoted from the backlog (those are left out of the median, because their creation is not the request) |
| Started today | the reviews started today against the daily limit ("of N a day"), with today's cost at API prices in its own cell, "Used today" (a plus, and a tooltip saying why, when partial); with no cost that cell is left out and this one says why: no pass has recorded a cost yet today, or Claude Code did not report a cost for the passes that ran | `health.today`, `schedule.daily_cap` | the time the cap will be reached (reviews do not start at a steady rate, so it would be a guess) |

With `[schedule] reviews_at_once` above 1 the health block carries `places`, and the window says more. The status bar
reads `2 of 3 reviewing`; each "Next in line" row and a
queued pull request's line add why it cannot start beside them (`waits for a free place`, `waits for its review now
running`, `waits for the big review now running`, `waits for a review a restart left behind`, `tries again when the
reviews beside it end`, `your own, leaving one place free`), and "your own, after your
colleagues' ones" is said only while a colleague's is queued. A stopped service drops the reasons. Settings shows the
number in a "Reviews at once" row under Schedule, 1 included.

**The banner.** `homeAlert` picks the first that applies: PRowlet not running, an administrator's switch-off, reviews
held after failing in a row, the Claude usage limit (with its end and zone), a pause (by you or by PRowlet), a rate
limit, reviews and background checks held for GitHub requests, the daily cap, quiet hours, then growth: over the last three hours at least 6 requests arrived,
at least twice as many as reviews run, and something is queued. Each says what and why in plain words and has at
most two actions that exist: Resume (only while paused), Check now (the same action, during a usage-limit wait: it asks
Claude at once whether it answers again), Copy command (only while stopped), Open Usage, Open Activity. With nothing off there is no banner.
Pause stays in the top bar.

**The table's tabs** (a toggle group, `aria-pressed`): Today, Needs you, Commented and Approved always; Changes asked,
No findings, Failed and Your own only while they hold something (the first three also while on show), in the order
Today, Needs you, Commented, Approved, Changes asked, No findings, Failed, Your own. The counts are those of the last 24
hours; Needs you is the number waiting now. The page keeps the chosen tab and the groups opened until it is closed
(`newHomeUi`, `chooseList`, `toggleGroup`).

- **Today**, the tab a new page opens on: what waits on you (drafts before your call, the most serious first, the one
  waiting longest first among equals), then what is being reviewed, what is in line, and the finished reviews of every
  kind, newest first. With more than ten waiting, the waiting ones fold into one row for each reason, under a heading
  with "All N", which opens the Needs you screen.
- **Needs you** shows the folded groups whatever their number.
- The other tabs list the reviews of that kind (`home.finished`, the newest 10, with "These are the newest 10. See all
  N" under them when more fell in the day, the link going to the list's screen).

| Column | Holds |
| --- | --- |
| Result | a label in words: Draft ready, Your call, Reminder, Reviewing, "In line, 2", Commented, Changes asked, Approved, No findings, Failed, Not posted |
| Pull request | the title, and under it the repository and number (the row's link), and the author for a waiting row when PRowlet has one |
| Findings, or the reason | a bar for each finding and "1 blocker, 2 minor", else the sentence PRowlet recorded; "since 4:21 PM" for a review under way; for one in line why it waits, or "not started" |
| Waited, Took, Cost | the row's `waitedMs`, `tookMs`, `costUsd` (a plus when `costPartial`). They are exact when the reply is made; for a review under way and one in line the page adds the time since. A review a stopped service left behind is not timed. A column with no figure in any row is not drawn |
| When (Today), Waiting (Needs you), Ended (the others) | how long ago: since it began waiting, or since it finished; "now" for a review under way |
| (menu) | Open in GitHub, Review again, and Dismiss for a waiting row. A notice about PRowlet itself has no link and no menu |

The card, not the window, decides what there is room for: Took and Cost go below 740 px of card, Waited below 620 px,
the reason moves under the title below 540 px, and below 420 px the label stands over the title. A "Queued again" tag has
a line of its own under its row.

**Groups.** Drafts by worst finding: Blockers, Majors, "Minor, nits and questions" (a draft
whose findings are all lighter), named the same on Home, in the sidebar and on the list, and "No severity recorded" (a draft whose counts carry no severity at all). Your call by the sentence PRowlet recorded: Sensitive or
workflow files (changes to workflows, dependencies, ownership and settings, review instructions, migrations, secrets or
infrastructure, or files outside ordinary source), Too big to review in full (too big for one review, or too large to send
whole), Verdict and findings disagreed (a gate verdict that contradicts its own findings, so the verdict was not trusted), Forks and hidden text (a fork, hidden
characters or steering text in the pull request or its review file, a tool call the pull request steered), and Other for
anything else (facts PRowlet could not read, an author or viewer it could not identify or trust, a head that moved, a gate that stopped the review, and notices about PRowlet itself); Other and No severity recorded say what they hold in one line under their header. The first group opens on its own; each header is a button
(`aria-expanded`) that opens it in place. A folded group shows "N waiting", its name, up to three repositories with their counts (the owner is left out of those
names when every repository on Home shares one), a few words on what it holds and the age of its oldest item. Open, it
says in a line what "Other" and "No severity recorded" hold, lists up to four rows, oldest first, then "N more in this
group", a link to the group's own page. The one group action is "Open first": the oldest item's pull request page. There
is no "Post all": bulk posting was not chosen.

**The owl's card.** The owl in its ring (`owl()` in `owl.js`, the ring filled by the minutes of the review out of an
hour), then "Reviewing now" with how long so far, the title, the pull request and since when. With nothing under review
it says the owl's state, the time left of a usage limit or how many are in line, and the hold that applies or "Nothing is
being reviewed right now." With two or more reviews at once each has a line with its own ring. Under it the next three in
claim order ("Next in line. <hold>" while reviews are held), "and N more in line", and that what a review finds
shows when it ends (PRowlet records its passes then). A stopped service says "Interrupted" and that the review
runs again; with the service out of reach it says "Reviewing when last read"; neither shows a running time.

**Asked and reviewed.** A bar for the requests of each hour on the owner's clock and a line for the reviews, under the
heading "Since 6 AM" (the first hour drawn), the last hour (in progress) in a light bar, its two numbers in words beside
the title ("3 asked", "2 reviewed"). It is an SVG drawn from attributes (the page's content policy forbids inline
styles); a count above zero is at least 2 units tall. The drawing is hidden from a screen reader, which gets one line for
each hour: "Asked 3, reviewed 2 at 2:00 PM", and ", hour still in progress" for the last. The service sends eleven hours;
every other one carries its label, and with nothing in them the card is headed "Asked and reviewed" and says so instead
of drawing.

**The Actions menu of a row.** A native `details` element. Its open state is kept by the summary's key in the page's
Home state (`setMenu`), so the redraw each minute draws it open again; Escape closes the open menu and puts focus back on
its Actions button, and a click anywhere outside it closes it. Home's title and its one
sentence come first (`pageHead`), for the frame's top bar. The tab link for Home is `tab start`, and the screen's own rule is `main > .home`, so the
two never share a class.

**Finished today.** A ring with the total in it and a list beside it, for every review that ended since the owner's day
began: Commented, Left to you, Approved, Changes asked, No findings and Failed (the four results, the ones called
"finished" everywhere, and Left to you: a private draft or the call left to the owner, `endedToday.draftsLeft` plus
`yourCall`). A row is listed only when something ended that way, so the rows add up to the number in the heading. The
numbers are of reviews, one each (`home.endedToday`: the notices a review's own end raised, not a held approval's or a
push's later notice about the same review), not of notices (`doneToday`, the inbox contract, still counts those). A
review counts in the day it ended even after its pull request was merged and it stopped waiting. What waits on the owner
now is a different number (it can include notices from earlier days) and is said on its own line under it, only while
something waits ("Waiting on you now: N drafts, N your call", from the live Needs you figures).

**One meaning per count.** A finished tab's rows (`home.finished`) are the newest ten notifications of that kind, the
very rows its count counts, so a tab that says 37 never lists "nothing here"; when more exist it says "These are the
newest 10. See all 37". A tab's tooltip says what it counts: Needs you counts the pull requests or notices waiting now, the others
count reviews finished in the last 24 hours (a pull request reviewed twice counts twice). The words are fixed:

| Words | Means | Window | Where |
| --- | --- | --- | --- |
| Started today | reviews begun, the number the daily cap limits | the owner's day | Home's fifth number, Settings |
| Finished today (the ring's total) | every review that ended, one each (`home.endedToday`): the four finished results and Left to you | the owner's day | Home's card |
| Commented, Approved, No findings, Failed (the panel's first four rows) | "finished" reviews: the four result kinds, dry runs left out | the owner's day | Home's card |
| reviews run today (terminal) | jobs that ended `done`, dry runs included (a draft left or a call left counts) | the owner's day | `prowlet queue` |
| Reviewed, last hour; Usual wait | jobs that ended `done`, dry runs left out (a draft left or a call left counts) | 60 minutes; 24 hours for the usual wait | Home's third and fourth numbers, the "requests arrive faster" alert |
| reviews started today (terminal) | the cap's counter | the owner's day | `prowlet next`, the scheduler's line |
| Commented, Approved, No findings, Failed | review results | the last 24 hours, rolling | tabs, sidebar, list screens |
| Needs you, Drafts ready, Your call | items waiting | now | Home, sidebar, list screens |
| N reviews, N tries | attempts that ended `done` (a draft or a call left counts), and every attempt with a recorded pass (one is written when a pass ends, so a review still running is not in it) | today, the last 7 × 24 hours, today plus 29 days | Usage |
| Reviews per day: N of M | reviews started (claimed), the number the cap limits, so a review in progress is in it | the owner's day | Usage's Limits, Home's Started today |
| Left to you | reviews that ended leaving a draft or the call | the owner's day | Home's card |
| Activity chips | rows among the newest 200 | the newest 200 rows | Activity |
| Still open (over Approved and Commented), To fix first | pull requests of the rows listed, each once by its newest review, that PRowlet has not seen merged, closed, taken back or (on Commented) approved since; and of those, the ones with a blocker or a major | the list's rows (a plus when the list was cut) | Approved, Commented |
| Why not approved, Not approved | pull requests whose newest Comment of the day says why it was not an approval and that were not approved since | the newest 200 Comment reviews of the last 24 hours | Approved |
| repository row "a · b" | items waiting there now, reviews finished there in the last 24 hours | now, 24 hours | sidebar |

A repository row in the sidebar opens `#/needs-you/repo/<owner>/<name>`: Needs you with that repository chosen (it stays
chosen when nothing waits there). The sidebar lists a repository while something of it waits or finished in the last day,
or while it is the one on show. The finished lists have no repository filter yet. A list row whose pull
request is queued again or being reviewed again carries a small tag ("Queued again · place 3", "Reviewing again").

**Your own.** One more tab, last, only when `/api/inbox` carries `own`: your pull requests PRowlet reviewed and did not
post, each tagged "Not posted" with its count of findings (green only where there are none). It has no "View all" screen.
The "Jump to" palette finds them too. On the page of your own pull request nothing speaks of approving or of reviewing it
yourself: the finding notes, headings and confirmation dialogs say what can follow later and what a review of it does on
GitHub ("Nothing goes to GitHub" under `private`; a Comment under `post`). The reasons are labelled "Because" rather than
"Stopped by", and "Why it needs you" is shown only where there is something to do. A row carries `own` (`private` or
`post`), so "Review again" from the list asks the same; where the page cannot know, it says only that it costs one
review of the latest commit. In "Next in line" the title comes first and "your own, after your colleagues' ones" has the
line below. Under 900 px a row of Home's lists gives the title a line of its own.

## The pull request page

![A pull request in the window: why it needs you, the private draft review with a blocker and a major finding, each with what would fix it, and what each pass of the review took and cost](../../docs/images/pull-request.jpg)

![An approved pull request in the window: its status, the approval with one nit behind a fold, the timeline of the review, and the passes with their time and cost](../../docs/images/approved-pull-request.jpg)

```text
 List > owner/repo #n                      (the list it belongs to; "Needs you" when something waits; Home while it runs)
 The request's title
 chip  author  commit  how long ago                       [Post as a Comment review] [Open] [copy] [Review again] [Dismiss]
 [Review | Ask]  one summary line
 +-- main card -----------------------------------------+  +-- side -----------------------------+
 | one tinted line, or "Why it needs you"               |  | Waited | Took                       |
 | reading block, or the review: findings or "No        |  | Cost   | Output                     |
 |   findings"                                          |  | How it was read: passes, bars, gate |
 | Arrived ---- Review began ---- result (each a time)  |  | Files read: bar, counts, names      |
 | Everything recorded, N                               |  |                                     |
 +------------------------------------------------------+  +-------------------------------------+
```

`pullStatus.js` decides the situation (`situationOf`) and draws what says it.

| Situation | Chip | The top of the card | The side |
| --- | --- | --- | --- |
| approved, commented, changes asked | "Approved", "Commented", "Changes asked" | line, green, light or violet: what was posted, the gate's sentence, what happens next | figures, passes, files |
| no finding stood | "Commented" for a posted Comment, "Approved" for an approval, "No findings" when nothing was written | the line, then the owl in its ring with "No findings" (pleased only for an approval) | the same |
| under review | "Reviewing", with "under review for 6 m" | the owl, its ring filling as Home's does, "Reading it now"; interrupted or last read a while ago says so | "In line", "The last ten took", the figures so far |
| failed | "Failed"; "Review again" is the main button | pink line: why, and what helps | figures |
| in line, backlog | "In line", "Backlog" | line: where it stands and what happens next | figures |
| the owner's own | "Your own" | line, in the owner's words | figures, passes, files |

A private draft nobody is waiting on is an amber line. Waiting items (other than a failed review's) show the
"Why it needs you" card instead of the line, with the outcome, request and newer-commit sentences under the review.

- With an item waiting the chip says only what waits ("Draft ready", "Your call", "Commented" or the notice's own
  headline); what the review found is in the summary line. "Merged (seen ...)" stands beside the chip where known.
- The strip's times are `course` in the reply (`courseOf` in `core/rowFigures.ts`). "The last ten took" is
  `recentTookMs`: whole minutes of the newest finished attempts of the last 7 days, sent only while the job is being
  reviewed; the card needs three. Every record is behind "Everything recorded". Under 640 px the strip stacks.
- The reference in the top bar is the name every list draws: the owner is cut first, the number never.
- The figures come from the job that wrote the review (`jobs[].waitedMs`, `tookMs`, `costUsd`, `costPartial`), and the
  output tokens and attempt from the review record. "Took" is the clock time of the job; the passes' own sum stays in
  "How it was read". A figure that was not stored has no cell.
- When the review said of a finding that it must be fixed before merging, those lead under "Fix before merging", the
  ones that can follow under "Can follow later", and the rest by severity. With no such answer all are by severity.
- The word under the passes says what was posted ("Approved" green, "Commented" blue, "Changes asked" violet), else
  "Left to you" in amber.
- A finding's `fix`, when stored, is drawn after its explanation as "What would fix it: ...".
- The whole screen is one page: the side column goes with it (and stays in view when it fits), and below 900 px it
  goes under the main card.

## The list screens

![The Needs you list: pull requests grouped under Blockers, Majors and Sensitive or workflow files, each with its worst finding or the reason, how long it has waited and a button to read it](../../docs/images/needs-you.jpg)

Needs you, a group's page, Backlog and the lists of the last 24 hours, drawn by `lists.js` from `/api/lists/...` (the
documents are described in `src/core/README.md`, "The list screens"). Every figure is from PRowlet's own records; a
column the records cannot fill is not drawn. Each stands in the one frame:

```text
 title, one sentence
 strip of four figures
 columns ─┬─ card: tools (filters or tabs) ─ one table under its column headings ─ notes
          └─ side column: what explains the list, counted from the rows sent
 a group's page: the card holds the repository chips, then  cards of the group | preview of the selected one
```

One function, `listTable`, draws every table from a list of columns (`{ key, head, of(row) }`) and bodies of rows (a
group of Needs you is a body with a heading row). The pieces:

| Column | On | Holds |
| --- | --- | --- |
| Pull request | every list | the title, and under it the reference (a link to its page here) and the author |
| Worst finding, or the reason | Needs you | the worst kept finding of a draft (severity, title, file and line) or the reason |
| What PRowlet did | finished lists | a Comment's findings by severity, or the words; under them the first sentence of the reason, the whole on hover |
| Now | Commented, Approved, Changes asked | what happened since (below) |
| Took, Cost | finished lists | `tookMs` and `costUsd` of the row, when any row has one; a `+` and a title say Claude did not report the cost of every step (`costPartial`); hidden when the card is under 700 px |
| Waiting, When, Here for | every list | the age, with the whole time behind it |
| Why it is here | Backlog | the recorded reason |
| Actions | every list | Read the draft or See why, and the row menu; on the Backlog, Review now and a row menu that holds the link to GitHub |

The figures over each screen (`strip`):

| Screen | Four figures |
| --- | --- |
| Needs you | Needs you, Drafts ready, Your call, Waiting longest (with a repository chosen, that repository's) |
| A group's page | In this group, Repositories, Authors, Waiting longest |
| Backlog | In the backlog, Repositories, Authors, Here longest |
| Commented | Still open, Merged, Approved since, To fix first (open with a blocker or a major) |
| Approved | Still open (not seen merged or closed), Merged, Taken back, Not approved |
| Changes asked | Still asked, Merged, Taken back, Serious findings (blockers and majors) |
| No findings, Failed | Reviews, Pull requests, Repositories, Used (a plus, with why in its tooltip, when it is at least that much; a dash when no cost was reported) |
| One repository's notes | Notes, Given to reviews, Findings set aside, Newest note |

A pull request listed twice (reviewed twice) counts once, by its newest row, in every figure that counts pull requests.

A row's menu is one quiet "..." button ("Actions" to a screen reader) in every table, Home's included. It opens beside its button, inside the row, so no card's edge cuts it off.

The side column: Needs you says what waits here (what Drafts ready and Your call are), who has waited longest and who
wrote what; a group's page says what waits here; the finished lists what happened since (a ring), what was found by
severity, on Approved why pull requests were not approved, and the counts by repository (an empty one also says what the
list is); Backlog what it is, how long they have been there and by repository. A count made over the rows sent says so
when the list was cut.

The rows are part of the page, under column headings that stick to the top of it. A card under 640 px stacks each row
and its cells name themselves; the card of a group's page keeps the preview beside the rows down to 470 px and has it
under them below that. Under 900 px the side column goes under the list.

| Screen | Shows | From | Keys | Empty |
| --- | --- | --- | --- | --- |
| Needs you | every waiting item under its group, drafts by their worst finding and the rest by the recorded reason, oldest first in a group; tabs All, Drafts ready and Your call, and a chip for each repository, all with true counts (a group has no button of its own: it is a heading in the table with "Open the group", the side menu has the main ones, and a link that names a group still filters to it); each group has a heading row (count, oldest age, Hide or Show, Open group); each row links to its pull request (Read the draft or See why) and has Actions (Open in GitHub, Review again, Dismiss) | `/api/lists/needs-you`; the group of an item is `groupOf` in core, the one Home uses | none (chips are buttons) | "Nothing needs you right now." |
| A group's page | inside the main card, a chip per repository, then the pull requests of one group as cards (reference, age, title, findings, worst finding or reason, author, the same row menu) beside a preview of the selected one (under them in a narrow card): its kind and finding count, title, author, the recorded reason, the kept findings of its newest review record (a severity square and word, `file:line`, title, the pass that found it), "N more findings not shown" past eight, and Open pull request, Open in GitHub, Review again and Dismiss. A way back to Needs you stands beside the title | `/api/lists/needs-you/<group>` | `j` or Down and `k` or Up move the selection, Enter opens the selected pull request's page here; a click on a row selects it; the movement keys are ignored while a field or the dialog has focus, and Enter while a link or a button has focus (it keeps its own meaning) | "Nothing in this group right now." |
| Backlog | the pull requests the first start held back, oldest first: title, reference (number always whole) and author, **Why it is here** ("Open at the first start" when the first search listed it, "Found later, but already open before the first start" when a notification brought it), how long it has been here, and a **Review now** button beside a square link to GitHub. A chip for each repository narrows the list to it (all come back when its last row leaves). Review now is the existing review-again action (`POST /api/review-again/...`, the same as `prowlet review`; its confirmation says the pull request was never reviewed, in the words of the row's own reason: held back at the first start, or found later when it was already open before it; the button carries which, as `data-from` `backlog` or `backlog-later`). While PRowlet cannot review, a banner over the list says why and that nothing starts until that changes. "These are the oldest N of M." when cut at 200. Linked from the sidebar and from Home's In line figure | `/api/lists/backlog` | none | "Nothing is in the backlog.", and what the backlog is |
| Commented, Approved, No findings, Failed | the last 24 hours, newest first, each row with the reference, title, what PRowlet posted (a Comment's findings by severity, or "Comment posted" with its reason; "Approved" or "Approved with comments"; "Nothing found, nothing posted"; "Review did not finish" with the reason), author when PRowlet has a job for it, when, and Actions (Open in GitHub, Review again); tabs between the lists with true counts, in the order Commented, Approved, Changes asked, No findings, Failed, where the last three have a tab only while they hold something or are on show. Commented and Approved add a **Now** column (below). Approved adds **Why not approved** when a pull request got comments and no approval: how many pull requests, each distinct reason by itself with how many it holds back and links to the first three of them, and how many more reasons there are | `/api/lists/<name>` | none | "Nothing was approved in the last 24 hours.", "No review was posted ...", "No review came back empty ...", "No review failed ..." |
| Changes asked | the posted reviews that are requests for changes, newest first, last 24 hours: reference, title, "Changes asked" with the findings by severity, the request's own words (`Requested changes: 1 blocker.`) and, from the request ledger, whether the request **stands** or was **taken back** and why; a Now cell as for Commented. It is a list of its own, so a request is never counted or listed as a Comment; its tab shows only when it has rows or is the list on show | `/api/lists/requested` (`outcomes24h.requested`, `request` on each row) | as the other lists | "No changes were asked for in the last 24 hours." |

- **Counts.** The number in a title, in a tab and in the sidebar are one number: the store's count of the last 24 hours
  (`countNotificationsSince`), and the list is read with the same predicate, so a list shorter than its count says
  "These are the newest N of M." (at most 200 rows). Needs you counts every waiting item (a plus when the inbox cut its
  waiting list) and carries at most the first 300 rows (group order, oldest first) and says "These are the first N of M."
  when it cut; a group's page carries 50. A chip filters the rows the page holds; its count is the
  true count.
- **Now: what happened since PRowlet spoke.** Each row of Commented, Approved and Changes asked has a Now cell with one
  word, and the figures over the list are counted from the same words. Approved's Still open is the approvals known to
  stand (nothing changed, or approved after the fix, as PRowlet last saw it), so one it has not looked at again is not in
  it; Commented's Still open counts every pull request not seen merged, closed or approved since. Nothing is
  read from GitHub when the list is drawn: the words come from what the head-move pass stored the last time it read the
  pull request, and the title of a cell says when that was ("When PRowlet last looked, ..."); a read made before
  PRowlet spoke on the row is ignored. A follow-up or a withdrawn approval is known from PRowlet's own jobs, so those
  words show without a stored read and their title says so. When neither a usable read nor the jobs say anything the
  cell has a dash. Commented rows are read only while `[rereview] on_new_commits` is on (otherwise the pass has no
  reason to read a pull request that only got a Comment), so with it off most show dashes.

  ```text
  row (job, head it spoke on) ─┐
  head_seen: head last seen,    ├─► merged | closed | approved since | taken back
    state read, when            │      | reviewed again | in line again | new commits | still open
  the pull request's newest jobs┘   (the first that holds, in that order; a dash when no usable read or job says anything)
  ```

  | Word | Comes from |
  | --- | --- |
  | merged, closed | `head_seen.pull_state`, written by the pass at every read of the pull request (kept after the outcome is forgotten); ignored when it was read before the row's time |
  | approved since | a later re-review job on another head whose outcome is approved and whose approval was not settled |
  | taken back | the row's own approval (or the follow-up's) has `approval_settled_at`: it was dismissed, or found dismissed |
  | reviewed again | a later re-review job on another head that finished (not a dry run) without an approval; a failed, backlog or dry follow-up is ignored |
  | in line again | a later re-review job on another head that is queued or reviewing (not a dry run) |
  | new commits | the head the pass last saw (`head_seen.head_sha`), in a read made after PRowlet spoke, is not the head PRowlet spoke on |
  | still open | a successful read stored the state open and the head is the same; a pull request with no stored state (never read, only failed attempts, or last read before the state was kept) never says it |

  The rules are in `src/core/sinceNow.ts`; the document carries `since: { word, asOf }` on each row, in the service's own
  words ("approved after the fix", "approval withdrawn", "follow-up reviewed", "follow-up queued", "new commits since",
  "no change"), which the window shows in the shorter ones above. `asOf` is null for a word that
  rests on the jobs alone.
- **Left out on purpose.** There is no bulk selection and no "Post all". "Most common
  findings" is not drawn: each kept finding has a category, so a count could be honest, but `review_records` has no index
  by time, so reading a window of records would scan the table and parse every record's findings on each refresh. It
  would need a migration and its own query plan; that is left until something needs it.
- **What the page remembers** while it is open: the chosen chips, the groups folded to their heading, the selected row and
  the open Actions menu (`newListsUi`); a new address starts again (Needs you opens with the chip its address names).
  A chosen repository or group that the next read no longer lists (its last item left) is dropped (`settleUi`), so the
  list is never stranded behind a chip that has gone; Needs you has an "All repositories" chip, as a group's page does. With a repository chosen, every kind chip (All, Drafts ready, Your call and each group) counts that repository's items, from the rows the page holds (a plus when it holds fewer rows than there are items); the "All repositories" chip and the repository chips keep their own counts.
  The state and the guards are pure functions in `lists.js` (`chooseChip`, `filterRows`, `toggleFold`, `settleUi`,
  `selectRow`, `pressKey`, `keyAction`, `clickedRowId`, `selectionWords`), each tested from node; `app.js` only wires them
  to the page's events.
- **Keys.** `keyAction` decides every key on a group's page: nothing happens while a field (input, textarea, select,
  editable element) has focus, while the confirmation dialog is open, with Control, Meta, Alt or Shift held, and for Enter
  while a link, button or summary has focus. When the selection moves, the page's polite live region says which pull
  request is now selected, its place in the list and that Enter opens it.
- **Whose findings.** A preview says "Findings from this review" when the newest review record is the one that wrote the
  draft, "Findings from the newest review" when it is another review's (or the draft names none), and "No record kept of a
  review of this pull request." when no record exists, which is different from a record that recorded no findings.
- **Not on the list screens.** Each would need a record or a control the store or the page does not have:
  - posting a draft from a row or from the preview: a draft is posted from its pull request's page, where it is read;
  - a finding's explanation in the preview: the preview document carries its severity, place, title and the pass;
  - tabs for the other groups on a group's page: its document holds one group, and the way back beside the title leads to
    all of them;
  - a group-by or sort control: the documents are made by group, oldest first;
  - "Show the other N": a list shows every row it was sent, and says how many there are when it was cut;
  - panels explaining why items land in a list or how approval works: those rules live in the settings, not in a list's
    document.
- **Errors.** A list that cannot be read shows the same banner as any screen ("PRowlet answered with an error since ...").
  An address that names a group or list that does not exist (`#/needs-you/nonsense`) is not a screen of this page: the
  client's route returns nothing for it, so it opens Home and nothing is fetched. Only a direct call to the API for a
  group or list that does not exist gets the `404`.

## Activity, Usage, Settings and the command palette

![The Usage screen: cost today, over 7 and 30 days and per review, a bar chart of cost per day, the share of output tokens by pass, the limits and the newest attempts](../../docs/images/usage.jpg)

All four are in `screens.js` as pure functions; `app.js` holds the palette's dialog, focus and keys. Each screen starts
with `pageHead` (title and one sentence); the styles are `screens.css`. A screen with a table is `columns`: the table is
part of the page with its header row sticking to the top of it, and the cards beside it explain it. Below 900 px every
one of these screens stacks in one column.

**Activity** (`/api/activity`). Every history row the store returned (the newest 200), newest first. Over it, four
figures: how long ago the newest entry is, how many reviews finished among the entries read, how many were held up and
how many failed. Each row shows its time in the owner's zone (`zone` in the reply), a label for its kind, the pull
request when there is one, and PRowlet's fixed sentence. A row shows the sentence's first clause, which says what
happened and what became of it, and keeps the rest behind "More", a `<details>` (opened by keyboard too, and left open
over a redraw), so rows are one height; `splitDetail` in `screens.js` cuts it at each `; ` outside brackets. Rows of
earlier versions keep their words and are cut the same way, with the clause that says what became of it left beside the
first (`review done: 2 findings; posted a Comment review as review 7`). "Everything recorded" on a pull request's page
shows the whole sentence too, up to 1,000 characters (`HISTORY_DETAIL_MAX`): what became of a review, its id and why come
first, and `prowlet log` prints a longer one to its end. The time cell reads the clock (with the date once the row is not
from today) and then how long ago; the full date and time is its title. Beside the table, Home's hours (asked and
reviewed) are drawn from the inbox reply the page already holds. Tabs and pills filter by kind and by repository and
combine; the counts on the chips count the rows the page holds (not the whole history). A row's `kind` falls into a chip:

| Chip | Kinds |
| --- | --- |
| Reviews | `review_started`, `review_done`, `review_requeued`, `review_usage`, `requested` |
| Posts | `posted_draft` |
| Approvals | `approvals` |
| Holds | `usage_limit`, `circuit_breaker`, `paused`, `request_reserve` |
| Failures | `review_failed`, `unannounced_failures` |
| Checks | a `pass` row that says what a check found (`checked GitHub: ...`; `found: ...` in older rows) |
| Notices | everything else (a pass that is not a check, a notification, a resume, a dismissal, a note kept or removed, a head move, an unreadable config, a kind this page does not know) |

A `dropped` row is written when a review the owner asked for is dropped (the pull request is no longer open, or the owner's
review is no longer requested, or any other refusal at claim or at a later read); the stored sentence is "Dropped: <reason>"
(`prowlet log` shows it so), and on the pull request's row the "Dropped" tag says the word once and the text is the reason
alone, with the amber bar of a hold, a link to its page, and a count under the Notices chip (it is not a review that
ran). Each drop is its own row. A job the owner did not ask for writes nothing.

A note row (`note_added`, `note_removed`) belongs to a repository and to no pull request: the page shows the repository's name
alone, never a number, and it is not a link. Its sentence has the note's id, never its text.

The routine checks (one `checked GitHub: ...` row per pass) are the Checks chip. Under All with no repository chosen, the ones that
found nothing new (`checked GitHub: N skipped` only) are hidden, with one line saying how many and a "Show them" link (and "Hide
them" once shown). Rows that follow each other with the same kind, pull request and sentence collapse into one row with a
count and its time span ("checked GitHub: 1 skipped · 6 times, 14:02 to 14:08"); two different sentences never collapse. The chips
count the rows read, hidden ones included.

Holds get an amber bar and tag, failures a coral one. Empty: "Nothing has happened yet."; a filter that leaves nothing:
"Nothing here matches these filters."; cut at 200: "These are the newest 200 entries." The chips are kept in the page for
the life of the address and reset when it changes.

**Usage** (`/api/usage`, and the frame's inbox reply for the limits). The figures on top are Today, Last 7 days, Last 30
days and, when a cost and a review are known, "One review" (the 30 days' cost and output tokens divided by the reviews
run in them). Each period reads the cost at API prices, then reviews (attempts that ran to their end) and output tokens;
its tooltip says what the period covers and, when there were more tries than reviews, how many tries. A figure nobody
reported says "not reported", never zero; one that is only part of the whole has a plus, and the tooltip says Claude did
not report every step. The chart has one bar per owner-local day for the last 30 days (the figure Last 30 days covers the
same days, from the start of the oldest one, and counts an attempt by when it started, so one that straddles that
midnight is left out whole, never split), drawn against a scale of dollars at the left (zero, a third, two thirds and a
round top that holds the tallest day) with a date each week below, and in steps of 5 percent, a nonzero share never empty
(the page allows no inline style, so a bar's height is a class), today's in a light colour; each bar has a spoken label
("Mon, Nov 9: $2.00 at API prices, 1 review, 2 tries"), also its tooltip. A paler bar is a day whose whole cost is not known ("at
least $2.00"), which the line under the chart says only when there is one, and today is not over ("today so far"; the cost so far stands beside the heading only once an attempt is recorded
today). "Where the tokens go" sums output tokens by pass name over the 30 days from the stored pass rows (each row
records its pass) and shows each pass's share; passes that reported nothing are left out, and when none did the panel says
so. Limits, in plain sentences: the daily cap on reviews (from the inbox's Today figures) with how many are left today,
the spend limit per review and the usage-limit state (until a time, or clear); when the inbox could not be read these say
"not reported". Then "Every run" (the newest 100 attempts), with the pull request's title when its job is still kept,
where the result says which try it was when it was not the first ("Finished, try 2"), "Took" (`tookMs`: "7 m", "under
1 m"; the column is left out when no attempt was timed), the output tokens and the cost, and "These are the newest 100.
The figures above count all of them." when cut. In a card under 700 px each run is its pull request with its figures
under it.

**Settings** (`/api/settings`). Read only. Grouped as `config.toml` is: "When it reviews" (`[schedule]`), "What it
watches" (`[watch]` and `[skip]`), "Repositories" (`[repos]`, a table of what each sets for itself, "Default" for what it
leaves alone), "Notifications", "Account" (`[github]`), "Other" (`[clones]` and `[window]`), then the other tables that are
set, in two columns of about the same length (`twoColumns`: the longest group goes to the shorter column; each column
keeps that order). Each listed key shows its label, its value, its dotted key and a one-line meaning; a green dot before
the value marks one that was changed (from `changed` in the reply: it differs from an empty file; a screen reader hears
"Changed" or "Default"), and no key is listed twice. A key without a meaning in the page shows none. A webhook is "Set" or
"Not set", never its address. Nothing on the
page changes a setting: "Change settings in the terminal." and "This window only shows them; it never changes a setting."

**The command palette.** The search button or ⌘K (Ctrl+K off macOS) opens a dialog with a search box. Results come in
sections, built from what the page already holds (no request): *Pull requests* (what waits on you, what finished recently,
then the open tabs, each once, up to 8; matched on repository, number and title), *For <ref>* (the actions on the
target), and *Go to* (Home, Needs you, Drafts ready, Blockers, Your call, Approved, Commented, No findings, Failed,
Backlog, Activity, Usage, Memory, Settings, and Changes asked among the lists). The target is the pull request on screen, else the selected row of a group's page, else
(when something is typed) the first matching pull request: what is typed never moves the target off the page or row you are
on, it only narrows the list and the actions (so the heading "For <ref>" always names the pull request the actions act on).
Per-action key hints and a "Copy link" action are not in the palette. The search box is borderless with a search icon and
an "esc" chip; the list scrolls and the selected option is kept in view, so "Go to" is reachable with the arrows.
Dismiss is offered for a selected row only when the inbox lists that pull request as waiting on you. The actions that exist: Open in GitHub, Review again, Dismiss
from my inbox (only while it waits on you) and Post the draft (only on its own page while a draft waits). Matching is
plain: every typed word must appear, in any order, case ignored, with no fuzzy matching; a word at the start of a word
scores above one in the middle. Keys: up and down move (wrapping), Home and End jump, Enter runs, Esc closes; clicking an
item runs it. Opening a pull request or a screen changes the address; Open in GitHub opens the pull request in a new tab;
Review again, Dismiss and Post the draft close the palette and open the same confirmation dialog their buttons open, with
the same facts, and nothing happens until it is confirmed. On a pull request's page the palette also offers **Dismiss
finding F2** (or **Undo dismissal of F2**) while keyboard focus is inside a finding's card (its button, for instance);
with no finding focused it offers neither. Focus returns to where it was when the palette closes.

## Memory

![The Memory page of a repository: a field to keep a new note, four notes with how many reviews were told each, and what a note does](../../docs/images/memory.jpg)

`memory.js` (pure functions: data in, nodes out), reading `/api/memory` and `/api/memory/<owner>/<repo>` (see "The Memory
screen" in `src/core/README.md`). It shows the notes and has two ways to change them, the same two things the terminal
does: **Keep this note** (`prowlet remember`) and **Remove note** (`prowlet memory remove`); the page says the terminal
commands are the other way. The list of repositories has no control (a note belongs to one repository's page): each row
has the repository, its number of notes, the findings its notes have set aside (`setAside`; the column is left out when
none is known) and a link, "Open the notes" or "Add the first". Beside it are what a note does and a bar per repository of
the findings set aside. One repository's page has the field and the notes in one card (each note with its id, origin,
time written, last given to a review and what it may set aside under its text), and beside it the repository's own files,
the entries PRowlet does not use and what a note does.

```
 repository page                          app.js                         local API                       the terminal's command
 ┌───────────────────────────┐   click    ┌───────────────────┐  POST    ┌─────────────────────────┐    ┌───────────────────┐
 │ [ field, N of 500 ] [Keep]│ ─────────► │ perform(add-note) │ ───────► │ /api/memory/remember    │ ─► │ prowlet remember  │
 │ row: note text  [Remove]  │ ─► dialog ►│ perform(remove)   │ ───────► │ /api/memory/remove      │ ─► │ prowlet memory    │
 └───────────────────────────┘  (confirm) └───────────────────┘          └─────────────────────────┘    │   remove          │
                                                                                                        └───────────────────┘
 pull request page: [Dismiss finding] [Remember this] ─► dialog (reason, N of 300) ─► /api/findings/dismiss { remember: true }
                                                                                    ─► prowlet dismiss-finding --remember
```

- **Keep this note** sits under a field on a repository's page. The field shows its limit ("up to 500 characters", and
  "N of 500 characters" under it, counted as the command counts: one for each character) and starts empty. The button
  sends what is in the field; there is no further dialog, because typing the note and pressing the button is the
  decision. The text the owner typed is held by the page (`noteDraft` in `app.js`), so the ten-second read and a refusal
  leave it in the field; it is cleared when the note is kept (text typed while the request was still on its way stays) or the
  owner goes to another screen. A redraw rebuilds the field, so `show` and `redraw` in `app.js` save the caret or
  selection (start, end and direction) and the field's scroll of the focused text field and put them back: the page
  redraws at every minute and whenever the data changes, and typing across one must not scramble. The Memory page's note
  field is the only text field inside the redrawn screen; the reason field of the dialog and the palette's field are
  outside it and are never rebuilt. When the answer to a kept note arrives while the owner is already typing the next one
  in the field, focus, caret and text are left alone (otherwise focus goes back to the button that was pressed). Over 500 characters the count turns amber and says it in words ("501 of 500 characters: 1
  too many"), the button is off (it is also off while the field is empty or only spaces, so a second click of a double
  click, which finds the field emptied, sends nothing and cannot end in "a note cannot be empty" after the note was
  kept), the field is tied to the count with `aria-describedby`, and a screen reader is told once
  when the limit is crossed, not on every key. The form sits inside the panel's padding and its button is the window's
  primary style. Every refusal is the
  command's own sentence (a line break, a hidden or look-alike character, an empty text, more than 500 characters, 50
  notes already, a repository that is not on the allow-list), shown whole after "Could not do that:"; where the command's
  sentence tells the owner to type a command (the 50-note limit, a note already gone) the window says what to press
  instead ("remove one first with Remove note on the repository's Memory page"; the terminal keeps its own words). The
  window sends at most 2,000 characters and the command decides the rest.
- **Remove note** sits in the note's row and asks first: the dialog shows the note's text and says that reviews are
  no longer told it and that any finding it set aside holds again from the next review (the answer says the same). Escape and Cancel keep it, and focus goes back to the
  button. A note that is already gone (removed in a terminal meanwhile) is the command's "no note" sentence.
- **Remember this** (pull request page, beside Dismiss finding, only on a finding that holds the approval and is not
  dismissed) opens the dialog of the dismissal with the note's words: "Dismisses this finding and keeps your reason as a
  note. Every later review of <repository> is told it, and it may set similar findings aside." The reason field starts
  empty (it is never filled from the finding), shows "N of 300 characters" (amber, "N of 300 characters: M too many",
  with the confirm button off over the limit) and is required. A reason over 300 characters is never cut: if the button is
  pressed anyway the page refuses with "The reason is N characters and the limit is 300. Shorten it by M and try again;
  nothing was dismissed." and the typed text stays; the plain Dismiss finding dialog works the same way (the field has no
  `maxlength`, because a browser would cut a pasted text without saying so). For a security finding the dialog says one
  thing: the dismissal works as usual, the reason is kept as a note that later reviews are told, and a note never sets a
  security finding aside. The page shows both results: "The finding is dismissed and your reason is kept as note m-...
  for <repository>", or, when the dismissal worked and the note could not be kept (50 notes, a notes file that cannot be
  used), "The finding is dismissed. Its note was not kept: <why> Your reason, to keep yourself: "<the reason>"", shown as
  a warning (the notice's amber style: not an error, not a success) that stays until the next action; the reason is in
  the message so it is not lost, and the owner can keep it from the repository's Memory page. When the dismissal could
  not queue a new review (for instance, nothing was waiting to review), the page says "No new review could be queued
  (<why>); ask for one with Review again on the pull request", as Dismiss does. When the service stopped before it
  answered, the page does not promise the note: it says the finding may be dismissed and that whether the note was kept
  shows on the repository's Memory page. Adding a note for a repository PRowlet has no record of says "PRowlet has no
  record of this repository." (a pull request is not what it does not know). When the command refuses
  before it dismisses anything (the findings changed since the page was drawn), nothing is dismissed and the reason the
  owner typed is put back in the dialog the next time the same button opens it for the same finding of the same pull
  request (kept in the page by the finding's fingerprint, `reasonKey`, so a newer review's finding with the same number does not
  get it; it goes once the dismissal is accepted, or when the field is emptied).

- `#/memory`: what a note does (told to every review of its repository; it may set a finding aside, but never one about
  security, which includes findings on security-sensitive files and in any file where the same review found a security
  problem; the same two sentences head each repository's page), how to add and remove one, and a table of the repositories that have notes with their counts. A file that cannot be read
  as notes is listed with that instead of a count. A repository PRowlet has held a job or a pin for, and the allow-list
  accepts, is listed with 0 when it has no notes yet, linked to its page and its add form; one with no review and no note
  yet is not listed, and the page says to keep its first note in a terminal (the write route's answer for such a
  repository stays 404). With no repository at all it says how to add the first note. When the folder
  itself cannot be listed, the screen says so in one sentence and nothing else (no empty state, no count).
- `#/memory/<owner>/<repo>`: four figures (the notes kept, those a new review is told, the findings they set aside, the
  newest note; "Unknown" where a figure cannot be read), then a table of the notes, newest first, so the notes a review is not given (only the newest 50 are)
  come last and say so. Columns: id; the text with how it was kept ("kept with prowlet remember", "kept when you
  dismissed a finding on acme/api#412", any other origin as written); written and last given to a review, each as the
  relative time with the date alone under it on one line (the date and time in full are the tooltip); reviews; findings
  set aside ("Unknown" in both when the state database could not be read, never 0); and what it may set aside ("Any
  finding not about security" for a note with no categories or paths, else its categories and paths). Then the entries
  PRowlet does not use, one line each with the reason in words ("it has no usable from: line", "it is not in the notes
  format", "its categories: line names security, which a note may never set aside"), then, when the newest review of the
  repository kept it, which of the repository's own files it used, left out or cut and why, under a heading that says they
  inform reviews only and never set a finding aside (names and reasons only, never a file's text). The answer carries at
  most the newest 200 notes and the screen says how many older ones are not shown. A notes file past the one-million
  character read limit is the unreadable-file sentence, not a partial list.
- A note's text is only ever a text node. The sidebar's Memory link is lit on both addresses (both are the `memory` screen;
  the one with a repository has `route.repo`). The note id on a pull request's set-aside finding links to
  `#/memory/<repository>`.
- Live: the notes are plain files, so the store's change mark does not move when one is added in the terminal; the page's
  ten-second full read, or the window coming back to the front, shows it.

Tests: `tests/window/memory.test.ts` (each state, text-only, the add field and the Remove buttons, the addresses),
`tests/window/memoryActions.test.ts` (what the three actions ask and say), `tests/window/pull.test.ts` (the note link and
the Remember this button), `tests/core/memoryWrite.test.ts` (every guard on each route, the parity with the terminal,
the edges) and the flows `memory` and `remember a finding, keep a note and remove one`, which take the screenshots.

## The Ask tab

![The Ask tab of a pull request: two questions, each answered with its sources, cost and time, beside the findings the review made](../../docs/images/ask.jpg)

```
+-- tabs: stick to the top of the page -------------------------------------------------+
|  beside it, in a wide window: What it is about (the findings), What questions cost     |
| This pull request is closed.  /  There are new commits since PRowlet's review: ...    |
| +-- transcript (role=log): part of the page ------------------------------------------+|
| |                         [Show earlier questions]                                    ||
| | ------------------------------------ Today ---------------------------------------- ||
| | | Why does this need me?                                                            ||
| | You are the code owner of src/upload/, and F1 says the retry never stops.           ||
| | Sources  [Finding F1 in src/retry.ts]  src/retry.ts:42  A comment                   ||
| | $0.12 · 6 s                                                                         ||
| | | What is the riskiest change?                                                      ||
| | Claude is reading · 8 s  [Cancel]                                                   ||
| +-------------------------------------------------------------------------------------+|
| [ Ask about this pull request   (stays at the foot of the page)             ] [Send]   |
| Uses your Claude seat and reads the review, ...; the last answer cost $0.12.          |
+----------------------------------------------------------------------------------------+
```

```
 GET  /api/ask/o/r/n ─► readAskReply ─► mergeTurns ─► state ─► askPanel ─► patched into the page
 Enter ─► canSend ─► POST {"question"} ─► 202: clear the box (only of what was sent) ─► read again
                                       └─ refused: a sentence under the input, the question stays
 pending? ─► read again every 500 ms while the tab is on screen and the window visible
 Cancel ─► POST .../cancel {"turn": <the turn shown>}
```

- `ask.js` holds the decisions and the words as pure functions (tested in `tests/window/ask.test.ts`); the block headed
  "The Ask tab" in `app.js` does the requests, the timer and the DOM.
- **What is remembered** is one state per pull request, for the life of the page: the turns read, where the reader was,
  and the question typed and not sent. It survives a redraw, a tab switch, Back and another pull request. A reload by
  hand forgets it, the reload after an upgrade keeps the question; a pending question is stored by the service, so it is picked up when the tab is opened again.
- **Never sent twice.** The state is marked as sending before the request starts, a pending turn blocks sending, and the
  service refuses a second question of a pull request or of a window (`409`). A question asked from the terminal or with
  `prowlet ask` says so beside it.
- **A send with no answer.** A send or a cancel is given up after 8 seconds (`FETCH_TIMEOUT_MS`). The service may have
  taken the question all the same, so the conversation is read before anything is said, with Send still off: a question
  newer than the ones shown that carries the typed words was taken, and the box is cleared. When the read fails too, the
  tab says the question may have been taken, and the next read that works settles it.

  ```
  POST ─► no answer ─► GET ─┬─ the question is there ─► clear the box, say nothing
                            ├─ it is not ─────────────► "was not sent", keep the text
                            └─ the read fails ────────► "may have been taken", settle on a later read
  ```

- **Drawing.** A poll patches the transcript, the notes and the lines under the input. A redraw of the whole screen (the
  minute, a change in the service) patches the tab in place too while it stays on the same pull request: nodes are
  matched by key, id or class, so the input is never rebuilt, and focus, a selection, the undo history, an input
  method's composition and a finished question stay. Changing tab or pull request draws it anew from the state. The
  page follows the newest answer only when the reader was at its end.
- **A refusal ends** when the owner types. "There is nothing to cancel" and "could not cancel" also go once a later read
  shows nothing pending, and "already being answered" once this pull request's question was seen pending and has ended.
  When it was about another pull request, only typing ends it. The other refusals are still true and stay.
- **Recovering.** A failed read stops the 500 ms poll, and every full read of the screen (at most 10 seconds apart)
  reads the conversation again, so the tab comes back by itself. Retry does it at once.
- **Read by a screen reader.** The transcript is a log with `aria-live` off, because a poll changes it twice a second;
  a finished answer (or why it failed) is announced once through the page's own live region. A failed read and a refusal
  are new lines in a polite live region under the input, so each is read once; the over-length line changes with every
  key, so the page announces it once, as the text crosses the limit. After Show earlier questions is pressed from the
  keyboard, focus is on the first question just loaded.
- **Fitting.** The conversation is part of the page; the writing field and the line about its cost stay at the foot of
  it at every size.
- **Beside the conversation** (`askSide`): the findings that stood, at most six, and a bar for each of the last five
  answered questions on the page with its cost. Not drawn before a review, or below 900 px.
- **Nothing outside is markup.** Questions, answers, notes and sources are text nodes. A file link is built in `ask.js`
  from the repository, the turn's commit, the encoded path and the line; a comment or review link is used only when it is
  an address on this pull request on `https://github.com/`; `render.js` drops any other `href`.
- **The answer arrives whole.** The service stores it once, when it is done; until then the tab shows the stage and a
  counter.

| What happens | What the tab shows |
| --- | --- |
| No review record | "PRowlet has not reviewed this pull request yet. A review must exist before you can ask about it.", Review again, no input |
| No questions | three starters that add their question to the input, under anything typed, and send nothing |
| Pending | the stage in words, a counter, Cancel; Send is off |
| Cancel pressed | the button says "Cancelling..." until the question ends or the cancel fails |
| Pending, PRowlet out of reach or the conversation unread | the stage "when last read", no counter; out of reach, no Cancel |
| Pending, PRowlet stopped | "Interrupted", no counter, no Cancel |
| Failed | the reply's `failure_sentence` (timed out, restarted and the rest), Ask again. For a usage limit the page words the time itself, from the turn's `limit_lifts` note: "3:05 PM", with the date when it is not today |
| Cancelled | "Cancelled.", Ask again |
| `409` on send | that a question is already being answered (this pull request's, or this window's about another), and the running question if it is this one's |
| `422` allow-list / no review | one sentence each; the question stays |
| `429` (the daily limit, `asks_per_day`) | that the limit is reached and where it is set; nothing is retried |
| `404`, `400`, `413`, `500` | one sentence each; the question stays |
| No answer to a send | see "A send with no answer" above |
| No answer to a cancel | "PRowlet could not cancel the question. Try again." |
| `404` on Cancel | "There is nothing to cancel: that question has already ended." |
| A read fails | "Could not read the conversation from PRowlet." and Retry; the 500 ms poll stops until a read works |
| `403` | the window's "needs a new link" message (below) |

No alert watches the tab: it runs in the owner's browser, and the service logs its own refusals.

## What each screen shows

| Screen and state                                                 | What it shows                                                                                                                                                                                                                | Test (`tests/window/render.test.ts` unless named)                       |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Home, nothing waiting | "Nothing needs you right now." under Needs you; another list with nothing says "Nothing here in the last 24 hours." | `tests/window/home.test.ts` (`says nothing needs you...`, `lists the finished reviews of the chosen kind...`) |
| Home, an item waiting | a row in its group: reference, title, author, age and an Actions menu (Open in GitHub, Review again, Dismiss) | `puts the reference, the title, the author, the age and a menu...`; `puts Review again and Dismiss in each Home row's menu...` |
| Home, a notice about PRowlet itself | in Other with its title, no link and no menu | `gives a notice about PRowlet itself no link to a pull request` |
| Home, a review queued or running | in "Reviewing now" and "Next in line"; the words "Queued for review" and "Reviewing now" stay on the pull request page | `tests/window/home.test.ts` (`what is being reviewed`); `says Queued for review...` |
| Home, more than 1000 waiting | "Only the newest 1,000 that wait on you are read, so older ones are not here." | `says the Home list is cut at 1000 waiting items` |
| Home, items replaced by a newer commit or review (**fixed**) | one quiet line from `counts.replaced`: "N older item(s) was/were replaced by a newer commit or a newer review, so it is / they are no longer listed." while the count is above zero; nothing when none were. A condition raised twice is not counted | `says that items were replaced by a newer commit or review...`; `tests/core/views.test.ts` |
| Needs you, a group's page, the Backlog and the lists of the last 24 hours | see "The list screens" | `tests/window/lists.test.ts`, `tests/window/backlog.test.ts`, `tests/core/listsApi.test.ts`, `tests/core/listsView.test.ts` |
| Home, a finished list cut at 10 (**fixed**) | "These are the newest 10. See all N" under the list | `says how many of a tab are listed when its count is larger than the rows Home keeps` (`tests/window/home.test.ts`) |
| Home, the one alert | the first hold that applies, else growth, else nothing; at most two actions | `tests/window/home.test.ts` (`the one alert`); `names one hold in the alert...` |
| Home, Pause and Resume | Pause only in the top bar; Resume (key `action-alert`) in the alert while paused | `puts no Pause on Home...`; `gives the alert one Resume button only while reviewing is paused` |
| Pull page, a review was kept | the finding cards (severity, `file:line`, title, explanation, "What would fix it: ..." when the finding has a fix, the lenses that found it, the verifier's verdict; refuted ones in a closed list), How it was read (a row per recorded pass: result, time, cost, a bar, where the second check's result is how many of the findings shown to it it agreed on; then GATE and the decision), the figures (Waited, Took, Cost, Output), Files read; for a pull request reviewed in parts, Files read also lists the files not reached, read in part and only skimmed, each file in one list (with how many groups of code ran), and the pass panel names the diagnosis, the tests and documents, the skimmed files and the pass across the groups; what is not stored is left out | `tests/window/pull.test.ts`; `tests/core/pullDetail.test.ts` |
| Pull page, findings hold the approval | "Findings holding the approval" ("Findings that can follow later" when all of them can, "Findings that do not hold the approval" when none holds it): a card for each finding of the newest review that holds it, or that can follow later and says so (severity, "Major question" for a held question, file, id such as F1, title), with **Dismiss finding** and **Remember this**; a dismissed one shows who and when and the reason and **Undo dismissal**; a dismissal the newest review no longer shows is listed with Undo too; none of it when the newest review has no such finding | `tests/window/findingActions.test.ts`; the flow `dismiss a finding` |
| Pull page, a draft waits | Post as a Comment review beside the draft; its dialog names the commit and the finding count; every refusal is one sentence | `tests/window/pull.test.ts`; `tests/core/postDraft.test.ts` |
| Pull page, a record exists                                       | heading, Open in GitHub, Copy link, Review again, Dismiss only while something waits; Why it needs you, Reviews, What PRowlet did, Notices, History                                                                          | `Pull request: the reason, the reviews, what PRowlet did and the history` |
| Pull page, no record                                             | "PRowlet has no record of this pull request."                                                                                                                                                                                | `Pull request: says so when PRowlet has no record of it` |
| Pull page, a head that moved during a review | Why it needs you keeps the item left at the earlier commit (a backlog job for the new commit replaces nothing; a queued or running one does) and names its commit, "(an earlier commit)" when it is not the newest; the review opens with its outcome line ("Not approved: 1 blocker", "Approved", "Posted a Comment with N findings", "Posted nothing: the author pushed a new commit while PRowlet was reviewing" (only when the stored reason is the head-moved one; any other reason is given as it is), "Kept as a private draft"), the commit read and "The pull request has a newer commit"; counts by severity, findings worst first, nits behind "N nits"; the header says what the state means and what to do. The sentences come from the server (`story` in `/api/pull`, built by `pullStory.ts` and `stateWords.ts`, the words `prowlet queue` shares); the page adds none of its own | `tests/window/pull.test.ts` (`a pull request whose head moved during the review`); `tests/core/pullStory.test.ts`; the flow `head moved during a review` |
| Pull page, a merged or closed pull request | the header says "Merged (seen 30 minutes ago)" or "Closed (seen ...)" in place of the newest job's state ("Finished", "Dropped") when the head-move pass read it that way (`story.ended`, `story.endedAt`); a review whose outcome row was forgotten says what it did and that the pull request was then merged or closed | `tests/window/pull.test.ts` (`a merged or closed pull request, and a status card`); `tests/core/pullStory.test.ts` (`a review whose outcome row is gone`) |
| Pull page, a review's numbers | the counts, the outcome line ("Posted a Comment with N findings") and the cards come from one write-up: linked findings are one card with "Also found at ...", an unsure finding is a question card, folded ones are not drawn; GitHub's escaping in a title or explanation is undone and shown as text | `tests/core/postedFindings.test.ts`; `tests/window/pull.test.ts` (`findings as the write-up counted them`); `tests/core/views.test.ts` |
| Pull page, an approval older than a day | no review record is kept: "Approved with 7 findings; the review itself is no longer kept." (the job row's count), and "The approval still stands" only when the pass last read it open at the same commit | `tests/core/pullStory.test.ts` (`an approval whose review is no longer kept`) |
| Pull page, the top of the card | "Why it needs you" while something waits, one tinted line otherwise | `tests/window/pull.test.ts` (`the page in each situation`) |
| Pull page, a review ran and left the pull request to its owner | the card for that commit is a definition list of up to four rows, a quiet label on the left (above the sentence at a narrow width): "Stopped by" (one line per place the scan hit, at most five, such as "An invisible character (U+FEFF, byte order mark) is in `path`, line 38." or "A phrase aimed at an AI reviewer is in the description.", then "The scan found N more places."; the notice's own sentence when the record kept no places; and, while a new review of the same commit is queued or running after a stop on the scan, that it reads the same commit so to expect the same stop unless PRowlet was updated since (Review again is not blocked)), "The author" ("This review was not posted, so the author has not seen it. It found 1 major, 11 minors, 1 nit.", with dismissals since and an earlier posted review of another commit when there is one, or that the review is in the private draft; no row after a posted Comment), "Approval" (only when a standing blocker or major exists: "The 1 major would have stopped an approval too."; none for minors alone) and "What to do" (for a hidden character in a source line, write it as an escape such as `\uFEFF`; in a title, description, commit message or file name, remove it; for a phrase, reword it; otherwise the usual step). A row with nothing true to say is not drawn. A path is drawn as text in a code element and wraps. All of it is `story.stop`, built by `stopCard.ts` and `pullStory.ts`; the page adds only the labels | `tests/window/pull.test.ts` (`the card of a review that left the pull request to its owner`); `tests/core/pullStory.test.ts`; `tests/core/stopCard.test.ts` |
| Pull page, Copy findings for the author | a button on that card, only when there are findings the author would be told and nothing was posted: it copies plain Markdown to the clipboard (each finding that stands as its comment on GitHub writes it: sign, title, `path:line`, how it stands, explanation, "What would fix it: ...", diagram, other places; unsure ones as questions; nits left out; cleaned the way a posted review is, at most 50,000 characters, the rest counted in a last line; a first line names the commit and how many findings; a finding's diagram arrives as a fenced block, or as "(A diagram is left out here.)") and says "Nothing was sent to GitHub"; when the clipboard refuses it says so. The text is `detail.forAuthor`, made by `authorText.ts` | `tests/window/render.test.ts` (`copies the findings for the author ...`); `tests/core/authorText.test.ts` |
| Pull page, a finding card under a file heading | the path stands once: when a heading names the file above a card, the card gives only the line ("line 38", "lines 9-12"), and nothing for a whole-file finding; with no heading the card gives `path:line`. A finding about a file the diff does not change, with no line, has a sentence under it, "The file it names is not among the changed files: <path>" (or "The file it names is not in this commit: <path>", or "It names a folder, not a file: <path>"), and no path where the line would stand; the file heading is the path alone, "Also found at" adds "(not in this commit)", the list rows and the preview say the same sentence, and the card and preview say how it goes away | `tests/window/pull.test.ts` (`shows the path once ...`) |
| Pull page, a backlog job | "In the backlog: open at the first start, ..." for a job the first-start search listed; "found after the first start, but the request was already open before it, ..." for one a notification found | `tests/core/pullStory.test.ts` (`a backlog job says how it entered the backlog`) |
| List rows, the reference | one name everywhere (`pullName`, `pullTag`), in the interface font with no underline until hover or focus: the owner quiet, the repository heavy, then "#number". When there is no room the owner is cut first by whole letters, and with room for fewer than three it goes, slash and all; the repository's own name is cut only after it, the number never, and an author at the end of the line gives way before the name (`repoName` draws the parts, `fitRepoNames` in `app.js` measures them after every change of the page); the full name is in the title and is what a screen reader hears. A name selected by hand is copied on one line, `acme/api#131`, whatever parts it is drawn in (`copiedText`). The Usage attempts table and the sidebar's repository rows follow the same rule. The sidebar's repositories, "By repository" and "Findings set aside" leave the owner out when every repository listed has the same one; the tooltip and the link keep the full name (`ownerless`). Monospace is for file names, commits and keys | `tests/window/counts.test.ts` (`a pull request reference in a list`); `tests/window/render.test.ts` (`a name copied by hand`); the flows `a name selected by hand` and `references` (at 1024, 1440 and 1920) |
| Needs you, one repository chosen | "Showing acme/api · Show all" under the heading; the tabs' counts, each group's count and the sentence beside the title ("a private draft for N and left M") are what the filter leaves, counted from the rows the page holds (with a plus when it holds fewer rows than items); the chips keep the whole list's counts; the chips wrap at a narrow window | `tests/window/lists.test.ts` |
| Pull page, a refused tool | under the passes of "How it was read", one sentence for each tool a pass was refused, with the passes that asked (`detail.refusedTools`, made by `refusedTools.ts`); nothing when none was, and on a review kept before the names were | `tests/core/refusedTools.test.ts` |
| Pull page, readability | one summary line beside the tabs (`summaryLine`); findings by severity (blocker and major open, minor, question and nit folded with their count, refuted folded; a finding the owner dismissed is left out of every count and drawn once, as a dismissed card, under "Dismissed by you"; a finding one of the owner's notes set aside is drawn once under "Set aside by one of your notes" with the note's id (never its text), and when it was the only one that held the page says a finding was set aside by a note instead of "No finding stood"), a file heading inside each; a card shows severity, place, title and the first sentence, the rest behind "Show explanation" (in the page, so find-in-page reaches it); the card of a finding that holds the approval carries Dismiss or Undo (matched through `holdId` on the finding) and only holding findings the cards do not carry, and dismissals no longer in the review, get a block of their own; one Timeline of reviews, what PRowlet did, notices (dry runs labelled) and history, newest 5 and "Show all N"; How it was read and Files read are open cards, the file names in a closed `details`; no review kept says why (`story.pending`): a failed review gives one reason, the sentence of its failed notice (the one the Failed list shows), else the one stored on the job; a commit left to the owner says "No review ran" when PRowlet stopped before reading it (a fork, a sensitive or too big change) and "The review ran, but PRowlet kept nothing from it" when it ended in a verdict it could not act on; a private draft with nothing in it says PRowlet found nothing, so post the empty review or dismiss it; a notice that only repeats what its job or outcome already says ("Approved on GitHub" and "Approved") is left out of the timeline; a waiting item and the review state are a chip and a sentence, not one line of three messages; below 900 px the page is one column | `tests/window/pull.test.ts` (`the page kept readable`); `tests/core/pullStory.test.ts` |
| Pull page, job states                                            | "Waiting in the queue", "In the backlog", "Reviewing now", "Finished", "Failed", "Replaced by a newer commit", "Dropped"                                                                                                     | `words every job state on the pull request page`                        |
| Pull page, nothing waiting                                       | "Nothing is waiting on you here." and no Dismiss                                                                                                                                                                             | `says nothing waits on the owner here...`                               |
| Pull page, a reminder                                            | listed under Notices as "Reminder"; never a card on Home                                                                                                                                                                     | `shows a reminder only under Notices on the pull request page` |
| Pull page, records cut (**fixed**)                               | "Older records are not shown." only when this pull request's own notifications, history or jobs were cut                                                                                                                     | `says "Older records are not shown." on a pull request page only when its own records were cut`; `tests/core/localApi.test.ts` (`/api/pull says...`, three tests) |
| Pull page, a waiting item older than 500 other rows (**fixed**)  | still waiting, so Dismiss shows, as on Home                                                                                                                                                                                  | `tests/core/localApi.test.ts` (`/api/pull still shows an item that waits on the owner when more than 500 newer rows...`) |
| Pull page, Ask tab | the conversation about the pull request, or why none can be had ("The Ask tab" above) | `tests/window/ask.test.ts`; the `ask` flows |
| Activity, empty / cut at 200 (**fixed**) | "Nothing has happened yet." / "These are the newest 200 entries." | `says what an empty Usage and an empty Activity are`; `says these are the newest when a cap cut Activity or Usage, and only then` |
| Usage, empty / one try / cut at 100 (**fixed**) | "No review has run in this period." / "1 try" in the period's tooltip / "These are the newest 100. The figures above count all of them." | `counts the tries of a period in the singular and the plural...`; `says these are the newest when a cap cut Activity or Usage, and only then` |
| Memory, list / one repository / empty / unreadable folder / unreadable file | the repositories with their note counts / the notes newest first with their figures, the entries not used and the files the last review read / "No notes yet" with how to add one / one sentence and no count / that repository's own sentence | `tests/window/memory.test.ts` |
| Settings                                                         | read only                                                                                                                                                                                                                    | `Settings: read only, says to change them in the terminal, and has no control` |
| Cannot reach the service                                         | banner "Could not reach PRowlet since H:MM PM. The figures shown are from before that, read at H:MM PM." and the `prowlet status` sentence; the live region says it once                                                                                                                             | `shows "Could not reach PRowlet since HH:MM" from the first failure until a refresh works`; `counts only a fetch that rejects as unreachable` |
| The service answered with an error (**fixed**)                   | banner "PRowlet answered with an error since H:MM PM.", with "The figures shown are from before that, read at H:MM PM." once something has been read                                                                                                                                 | `words a reply with an error apart from a service that cannot be reached`; `counts a 200 that the page then cannot draw as an answer` |
| Session missing, expired or used (403)                           | the whole screen becomes "Open PRowlet again", polling stops                                                                                                                                                                 | `shows the command sentence on success and a lead in words on failure; a refused session signs out`; `stops the window only on a 403, and returns the JSON otherwise` |

## What each action does

| Action                       | When pressed                                    | The answer the owner sees                                                                                                                | Test                                                                  |
| ---------------------------- | ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Review again                 | newest job finished at the same head            | queues another review; the card then shows "Queued for review"                                                                          | `tests/core/window-actions.test.ts` (`review again queues the job as...`) |
| Review again                 | job queued / reviewing                          | "was already queued; it now goes ahead of..." / "is being reviewed now"                                                                  | `tests/core/commands-state.test.ts` (`moves a queued job up, and says what it found for one running or reviewed`) |
| Review again                 | not allow-listed, never seen                    | "Could not do that: ..." with the command's sentence                                                                                     | `tests/core/window-actions.test.ts` (`review again for a pull request that never asked for a review is a refusal with the terminal sentence`) |
| Dismiss                      | an item waits                                   | "dismissed X from your inbox on this Mac only; nothing changed on GitHub"; the card leaves at the re-read                               | `tests/core/window-actions.test.ts` (`dismiss marks the item touched on this Mac, logs it, and never reads the GitHub token`); `tests/core/dismiss-command.test.ts` (`dismisses a pull request by name and says so in one fixed line`) |
| Dismiss                      | nothing waits (stale card)                      | "nothing to dismiss for X: ..." (success styling)                                                                                        | `tests/core/dismiss-command.test.ts` (`says so, and exits 0, when nothing is waiting`) |
| Dismiss finding              | a finding of the newest review holds the approval | the command's sentence ("dismissed F1 (...) of X on this Mac only: ... nothing changes on GitHub until the next review posts; ..."); the card shows the reason and Undo at the re-read | `tests/window/findingActions.test.ts`; `tests/core/localApi.test.ts` (`the finding actions`); the flow `dismiss a finding` |
| Dismiss finding              | the findings changed since the page was drawn (head or `ref` differs) | "Could not do that: The findings of this pull request changed since you looked. They are shown again; choose the finding again." Nothing is dismissed | `tests/window/findingActions.test.ts`; the flow `dismiss a finding` |
| Remember this               | a finding of the newest review holds the approval | the dismissal as above and the reason kept as a note: "The finding is dismissed and your reason is kept as note m-... for acme/api. Every later review of it is told the note." (for a security finding: "... A note can never set a security finding aside.") | `tests/window/memoryActions.test.ts`; `tests/core/memoryWrite.test.ts`; the flow `remember a finding, keep a note and remove one` |
| Remember this               | the dismissal worked and the note could not be kept | a warning: "The finding is dismissed. Its note was not kept: <the reason, in the page's words> Your reason, to keep yourself: "<the owner's reason>""; the dismissal stands | `tests/core/memoryWrite.test.ts`; the flow `remember a finding, keep a note and remove one` |
| Keep this note               | a repository page, text in the field | "Kept note m-.... The next review of a pull request in acme/api is told it."; the field empties | `tests/core/memoryWrite.test.ts`; the flow `remember a finding, keep a note and remove one` |
| Keep this note               | the command refuses | "Could not do that: " and its sentence whole; the text stays in the field | `tests/core/memoryWrite.test.ts`; the flow `remember a finding, keep a note and remove one` |
| Remove note                  | a note in its row, after the dialog | "Removed note m-.... Reviews are no longer told it, and what it set aside holds again." | `tests/core/memoryWrite.test.ts`; the flow `remember a finding, keep a note and remove one` |
| Dismiss finding              | another finding has the same title in the same file | the dialog names it and needs its box ticked; without it the command's own refusal is shown | `tests/window/findingActions.test.ts`; the flow `dismiss a finding` |
| Undo dismissal               | a dismissal exists (a holding finding, or `D1` for one the newest review no longer shows) | the command's sentence; the finding holds the approval again and a review is queued (none on your own pull request) | the flow `dismiss a finding` |
| Pause / Resume               | running / paused / stale                        | "Paused. ..." / "Resumed. ..." / "Already paused. ..." / "Not paused."; during a usage-limit wait, when Claude is asked ("Claude is being asked now. ...")                                                                  | `tests/core/window-actions.test.ts` (`pause and resume answer with the sentences of...`); `says the window's own sentence for the known results of pause and resume, and drops backticks from any other` |
| Any action                   | the answer is slow (503) or the connection drops | "PRowlet may still be doing that; the change shows once it is done."                                                                      | `treats a 503 and a dropped connection as an action that may still be running` |
| Any action                   | the next action starts | the message of the action before goes at once, not when the next answer arrives | `takes the last message away when the next action starts, before anything is sent`; the flow `messages` |
| Any action                   | the owner went to another screen while it ran | the answer shows there with the pull request or repository it is about in front ("acme/api#101: Could not do that: ..."), unless its sentence already names it; focus stays where it is | `names what an answer is about when the owner went to another screen while the action ran`; the flow `messages` |
| Any action                   | the session is gone (403)                       | "Open PRowlet again"                                                                                                                     | `shows the command sentence on success and a lead in words on failure; a refused session signs out` |

### Post as a Comment review

The button sits beside the draft only while PRowlet's private draft is the newest thing it did on the pull request. It
posts that draft as a Comment from the owner's account, on the commit the draft was written on (a pending review always
posts on the commit it was written on, and the writer refuses an answer that names another commit). The refusals are
quoted whole in the root `README.md`; `src/core/postDraft.ts` holds them and `src/core/README.md` explains the order.

Which switches stop it, because a reader will ask:

| Switch | Stops Post? | Why |
| --- | --- | --- |
| The repository is not on the allow-list ("PRowlet is switched off for this repository; add it under [repos] in config.toml first") | yes | PRowlet writes nothing to a repository the owner has not named |
| An administrator switched Claude off for the account | yes ("Claude is switched off for this account by an administrator, so PRowlet is held; ...") | PRowlet is held until a review works again |
| PRowlet is paused | yes ("PRowlet is paused; resume it first") | the pause switch means no write |
| `publish = "draft"` on the repository | no | the owner's own click is the choice to send their own draft |
| `prowlet approvals off`, the no-approve label, `approve = false` | no | a Comment is not an approval |

### What each confirmation dialog shows

Every action asks first, in one dialog: a title, a question in words, a few facts, Cancel and the action. A fact the page
cannot give is left out, not guessed.

| Action | Facts |
| --- | --- |
| Post as a Comment review | Commit, Findings (the kept ones), Posts as ("a Comment review, from your GitHub account"), Checked first ("the pull request is open at this commit and the draft is still there") |
| Review again | Latest commit (and when it was reviewed), Starts ("after the reviews ahead of it": one review runs at a time unless `reviews_at_once` is higher), Uses ("one review of today's N (M started so far)", only when a daily cap is set; read from Home's counts), Last review used (the cost, at API prices) |
| Dismiss | On this Mac, On GitHub |
| Remember this | Finding (id and file), Dismissal ("on this Mac, for this pull request only; you can undo it"), Note ("kept for <repository>; ..."); a reason field with its 300-character count; for a security finding the text says the dismissal works as usual, the note is told to later reviews and a note never sets a security finding aside |
| Remove note | Note (its text), On this Mac ("Its text stays in PRowlet's notes log on this Mac") |
| Dismiss finding | Finding (id and file), On this Mac ("kept with your reason; you can undo it"), Next ("PRowlet tries to queue a review of the latest commit"; the text adds that other findings may still hold the approval and that the answer says whether a review was queued; on your own pull request no review is queued, there is no Next row, and the text says that the next review leaves it out); a required reason (a text area capped at the 300 characters the command keeps) and, when findings with the same title in the same file would also be reached, a box naming them that must be ticked. A blank reason or an unticked box keeps the dialog open with one sentence |
| Undo dismissal | On this Mac ("the dismissal and its reason stay on record, marked undone") |
| Pause, Resume | none |

Keeping and removing a note send `POST /api/memory/remember { repository, text }` and `POST /api/memory/remove { id }`
(the exact keys, nothing else; the first takes up to 8 KiB, the second 1 KiB). A finding action sends `POST /api/findings/dismiss` (with `remember: true` for Remember this) or `/api/findings/undismiss` with the pull request, the finding's id,
the head of the review record the page was drawn from and the finding's `ref` (a short code of its fingerprint, severity
and security flag), so the command refuses when the findings changed since the owner looked. The body may be up to 8 KiB
(ordinary text of up to 2,000 characters, multibyte included, and the other fields; text full of control characters can exceed it and gets 413); the other actions' bodies are `{}` and stay at 1 KiB.

The Review again question reads "Review acme/api#412 again? It costs one review and posts a new review of the latest
commit. A head with a standing approval from PRowlet stays as it is. At an unchanged commit, asking again cannot clear a serious
finding; dismiss it if you disagree."

### Design pieces left out, and why

| Piece | Why it is not drawn |
| --- | --- |
| The "From a person" or "From a bot" tag on the pull request page | PRowlet stores the author's login only, not whether it is a bot |
| "wants to merge N files +x -y into main · requested N ago" | the store keeps no changed-line counts; the request time is on the Reviews list |
| "Copy as Markdown" on the draft | the draft's text lives on GitHub, not in the store |
| The group step of the crumb ("Home / Blockers / ...") | the pull request page opens from any list and carries no group; the way back is "Needs you" or "Home" |
| The tie-break row "not needed" | a pass that did not run for no recorded reason is not drawn, so no row says why |
| The Review again dialog's "On GitHub: a new private draft" row | what a repository publishes is a setting the pull request document does not carry |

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
| History of a given-up review (**fixed**)                          | "given up after 1 try" / "N tries"                                                          | `tests/core/commands-state.test.ts` (`gives the job up after the first failure when [retries] claim_attempts is 1`) |

## The flow harness

`pnpm window:flows` drives the real page in headless Chrome against the real local API over a seeded store and a fake
GitHub, through every flow (opening, Home, the lists, the pull request page with Review again, Dismiss and Post the
draft and their refusals, dismissing a finding and undoing it (with the reason, the same-title box, a refusal and the
palette item), what happened since on Commented and Approved, tabs, the palette, Activity, Usage, Settings, Pause and Resume, the message of an action while the next one runs or on another screen, a lost connection, an error
reply, the Backlog and Review now, the hidden and collapsed checks, a queued-again Home row and the sidebar at 1024, 1440 and 1920 px, a session that ended, a 700 px window, keyboard-only use, and every screen at ten widths from 420 to 1920 px and at 600 and 800 px high: no page scroll, no title column under 120 px, no tab cut, and the Ask tab), saves a screenshot per step and fails on any
console error. How it works, what it seeds and its limits are in `tests/window/flows/README.md`. It is not in `pnpm
check` because it needs Chrome.

What the window does and does not show, by choice:

- Repositories are written as `owner/name` in the tabs and the sidebar (`pullTag`, the sidebar rows); the list chips
  leave the owner out only when every listed repository shares one (`repoChips`). Two owners can share a repository
  name, so the full name is the safe default.
- The pull request page has no code excerpt, no changed-file counts or line totals and no "From a person" or "From a
  bot" tag, because the store keeps findings and counts, not the diff or who wrote a comment. It does show each pass's
  result, time and cost, from the stored pass rows.
- The command palette lists views, pull requests and the actions that exist for the selected pull request (Open in
  GitHub and the confirmed actions); it has no per-action key hints and no "Copy link" action. Copy link stays on the
  pull request page.
- Copy as Markdown is not offered.
- A keyboard focus ring (a 2 px accent outline) shows on the palette's search box.

## Known gaps

- The window shows nothing about a pull request GitHub has closed or merged until the service's touch sweep marks the
  item (hourly for the first day, then every 6 hours); the store alone cannot know.
- The owl says "Checking" until the window's first answer arrives; after a read that fails it says "PRowlet cannot be
  reached" (with the banner), and goes back to the real state at the next good read.
- Every time in the window (absolute times in lists, the timeline, Activity and Usage, the usage-limit end, the banner
  and the live region) is shown in the owner's configured zone (`schedule.time_zone`), the zone Home's hourly chart,
  Usage's days and "today" are counted in. The service names it in `health.zone`; the status bar says "Times in <zone>"
  once, and until the first answer arrives the computer's own zone is used. A time of day has one form, 12-hour
  ("3:05 PM", `clockTime`), the one the dates in the lists have. When the computer's zone differs, "5 minutes
  ago" is still right but a clock reading is the owner's, not the computer's.
- Home's Started today figure shows the cost under it; the terminal's health line does not show today's cost.
- The unit tests do not run `app.js` or `render.js` against a DOM (the views are tested as node trees); focus, the
  dialog and real fetches are covered by the flow harness above, not by `pnpm check`.

## Small rules for a full day

- A table's figure under a minute is "<1 m", read out as "under 1 minute"; sentences keep "under 1 m".
- "Not approved because: ..." is shown in a column as the reason alone; the tooltip keeps the sentence.
- An approval that stands over small findings says "What was found can follow later." instead of the gate's sentence, on the
  status line, the summary line and "How it was read".
- An approval that was taken back stays "Approval withdrawn" after the pull request is merged or closed, with the reason.
- On a merged or closed pull request with a kept review, a newer review that was dropped does not turn the chip to
  "Dropped", and the top of the card does not say why it was dropped ("Everything recorded" does).
- A finding's title is shown without the escaping GitHub's Markdown needs; the stored text, and every key made from
  it, keep it.
