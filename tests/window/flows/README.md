# The window's flows

Drives the real window page in headless Chrome against the real local API, over a seeded in-memory state database
with a fake GitHub. It is not part of `pnpm check` (it needs a local Chrome); run it with one command:

```
pnpm window:flows
```

It runs every flow and exits 0 only when every step passed. To run the flows whose name contains some text, or to choose
where the screenshots go (by default a folder in the system temp folder; each run makes its own `run-XXXXXX` folder inside it, keeps the four newest such folders from earlier runs and removes older ones, and touches nothing else there: no other name, no link, no file):

```
PROWLET_FLOWS_ONLY=palette pnpm window:flows
PROWLET_FLOWS_SHOTS=/some/folder pnpm window:flows
```

`PROWLET_WINDOW_FOLDER` names another copy of `src/window/` for the server to serve, to compare two versions of the page.


## The pictures in the documents

`README.md` and `src/window/README.md` show the window from `docs/images/`. They are made, never taken by hand:

```
pnpm window:pictures              writes them into docs/images/
pnpm window:pictures <folder>     writes them into another folder, to look at first
```

Run it after every change of the window's look, look at each picture, and commit them with the change.

```
  pictures.ts ──► server.ts, seeded by picturesSeed.ts (one invented good day) ──► chrome.ts / page.ts ──► *.jpg
```

`picturesSeed.ts` builds the day from the same store calls as the flows' seed (`seedSteps.ts`): three invented
repositories, pull requests that wait, one running, two in line, every kind of outcome, 20 days of usage with quiet
weekends, two answered questions and four notes. Times are relative to the start, in the zone that makes it about noon.
The pictures are JPEG at twice the size, 1280 by 800 except `home` (990 high, so its side column is whole), `usage` (815
high, so its last row is whole), `narrow` (420 wide) and `owl` (1280 by 220, the window's own `owl.js` and style sheets
in one row). The run fails, naming the picture, when a screen shows a banner, a notice, a dialog, a screen still loading
or a console warning or error, or when a picture is over 450 KB. It stops Chrome and the server when it ends or fails.
The package does not carry `docs/`, so the README that npm shows loads the pictures from GitHub by their full address.

## How the flows are built

```
  run.ts ──► server.ts ── nodeWindow listener (127.0.0.1, port 0) ── createLocalApi ── store (seed.ts)
     │              │                                                      └─ windowActions ── FakeGithub + fake review writer
     │              └─ serves src/window, the very files the build copies into the package
     └─► chrome.ts / page.ts ── headless Chrome over the DevTools protocol (Node's WebSocket, no library)
```

- `seed.ts` makes every kind of item with invented data: drafts whose worst finding is a blocker, a major, a minor, a nit
  or nothing; one waiting item for each group of reasons (sensitive files, too big, verdict disagreed, fork, other);
  approved, no-findings, Comment and held-approval outcomes; a failure; a running review, a queued job and a backlog
  entry; usage rows over 20 days, and for most reviews the start in the history and one pass, which a
  row's wait, length and cost are read from (none where the start would fall among the routine checks, so Activity still
  lists those as one run); history rows; what the head-move pass last read of four pull requests (merged, open at
  the same head, open at a newer head, closed: the "Now" column); and three pull requests only the dismiss flows use
  (a plain one, one with two findings of one title in one file for the same-title box, one a refusal is made on, and one
  whose review left out a finding the owner had dismissed, which the page counts once and draws as its own card),
  each with a finished review and a private draft the fake GitHub knows, in no list and no count. Times are relative to
  the start of the run. One server and store serve every flow in turn, so the dismiss flows work only on their own pull
  requests and leave every pull request the other flows read as they found it.
- The service runs in a fixed-offset zone chosen when the harness starts (`harnessZone` in `seed.ts`: an `Etc/GMT-N`
  or `Etc/GMT+N` zone, whose sign is inverted, that makes it about noon there), so the seeded "today" (reviews up to 45
  minutes old) never crosses the owner's midnight, whatever the hour the harness runs at.
- `asks.ts` answers chat questions with the service's own worker and answer engine over the same store, with `claude`
  replaced by a script chosen by words in the question ("slowly" sends the answer in parts, "break" fails, "wait forever"
  runs until it is cancelled, anything else answers at once); no program is started. The engine writes an answer once, at
  the end, so the parts are laid over the running question as the API reads it, to show how the page draws a growing one.
  `askFlows.ts` holds the Ask tab's flows, which run last: they add questions and change nothing else, and each signs
  in again, since the flow before them ends the session.
- `server.ts` signs the page in the way `prowlet open --print` does (a one-time code in the address, posted by the page).
  The actions are the service's own command handlers; the fake GitHub answers the reads and the fake review writer
  records every write, so the flows can show that Post the draft submits one Comment and nothing else. No request leaves
  the machine. `failWith`, `stopListening` and `signOut` let a flow break the connection, return an error or end the
  session on purpose.
- Each step asserts what the owner sees, then saves a screenshot named by flow and step. At the end of every flow the
  page's console must hold no error, warning or exception; a flow that causes some on purpose (a lost connection, a
  refused action's 422 reply) says which.
- A protocol call that Chrome does not answer in 30 seconds fails the run, naming the call, and every call still waiting
  is rejected when Chrome closes the connection, so a stopped browser ends the run instead of hanging it.
- Chrome is started through the process port in its own process group and is stopped, with the server and the profile
  folder, when the run ends or fails; the run does not leave a process behind. It is asked to close first
  (`Browser.close`) and is signalled only if it has not ended within 5 seconds.

## What a run may leave on the machine: nothing

```
  start ── remove screenshot runs past the newest 4 ── list Chrome's copy folder
    │
  run ──── profile folder (prowlet-flows-chrome-*) + state folder (prowlet-flows-state-*) in the temp folder
    │
  end ──── Browser.close, then a signal only if needed ── both folders removed, on failure and Ctrl-C too
    └───── list Chrome's copy folder again: a new copy no process holds open fails the run, naming it
```

The folders a run touches:

| Folder | What is there | What the run does |
| --- | --- | --- |
| `<temp>/prowlet-flows-chrome-*` | Chrome's throwaway profile | removed when Chrome ends |
| `<temp>/prowlet-flows-state-*` | the server's state folder (token, notes) | removed when the server closes, or when it fails to start |
| `<temp>/prowlet-window-flows/run-XXXXXX` (or under `PROWLET_FLOWS_SHOTS`) | the screenshots | kept for a person to look at; the 5 newest runs stay, and only folders named `run-` plus six letters or digits are ever removed |
| `$(getconf DARWIN_USER_TEMP_DIR)/../X/com.google.Chrome.code_sign_clone/` (macOS) | the copy of its app Chrome makes at start, about 1.5 GiB by `du` (an APFS clone) | none is made: Chrome starts with `--disable-features=MacAppCodeSignClone`; Chrome closed cleanly also removes its own |

Chrome on macOS copies its app into that last folder when it starts and removes the copy only when it closes cleanly,
so a Chrome ended by a signal used to leave one behind on every run. Measured on 2026-12-20 with Chrome 159: a run stopped
by a signal left a copy; a run closed with `Browser.close` left none; a run started with the switch made none even when
signalled. The check at the end lists the folder before and after and fails the run for a new copy that no process holds
open (`lsof -t +D`; a copy the owner's own Chrome holds, if it started during the run, is not counted). On Linux, and
where the folder does not exist, there is nothing to check. A check that cannot answer (the folder cannot be listed,
`lsof` gives something other than process ids) is reported as a failure of its own, and the run's summary still prints.
`tests/window/flowLeftovers.test.ts` covers the check, with the real `lsof` on macOS, and the screenshot limit.

Limits of the check: a copy that goes away while it is looked at is not counted; a copy the owner's own Chrome is still
making when the run ends (nothing holds it open yet), or one an owner's Chrome left by crashing during the run, would be
named although this run did not leave it; the failure names the folder, so a person can tell. Run one flows run at a
time: a second run removes screenshot folders only past the newest four, but the copy check cannot tell two runs' Chromes
apart.

A Ctrl-C (or SIGTERM) at any point, while Chrome or the server is still starting included, stops what was started and
removes both folders before the run exits; a second Ctrl-C waits for the same stop.

Waiting for a notice (`notices.ts`): the window keeps an action's notice until the next answer, a navigation, or 15
seconds, so two actions in a row that both say "your reason is kept as note" look alike. A wait that
looked only at the text could pass on the first action's sentence while the second was still in flight, and then fail
its assertion on the sentence that should have followed (the security sentence of a remembered security finding): it
failed one run in an unknown number and passed the next. Every new document therefore gets a small script that counts
changes to the `#notice` element under a token for that document; `waitNotice` in `run.ts` waits for a notice that
matches and has changed since the last one it took. A new document (another token), or a first wait, takes any matching
notice. A document where the counter script is not installed never satisfies the wait, so the wait times out instead
of falling back to the text alone. The text and the counter are read in one evaluation. A notice change made by a step that does not
use `waitNotice` (a direct `waitFor('…')`, a manual hide) still advances the counter, so a later `waitNotice` for the same phrase in
the same document could take that step's lingering notice; no current sequence does this. `tests/window/flowNotices.test.ts`
covers it without a browser.

The owner's own Chrome, its profile and its copy are never read or touched; the run reads only the names in the copy
folder and asks `lsof` which processes hold a new one.

Seed rows added for the Backlog and Activity work: one repository with a long invented name
(`acme-payments-platform/settlement-api`) that has a waiting item, a finished review and a backlog job (so the middle cut
of a long name is on screen in the sidebar, the lists and Home); two backlog jobs, one the first start's search listed and one a
notification found later; a routine-check history (six, one that queued, three, each a `found:` row) and a "Dropped" row for a review
the owner asked for.

The last flows before the session ends add rows of their own: `bots` (the empty list, then three skipped pull requests,
at 700, 1024, 1440 and 1920) and `people` (groups, a chip, Dismiss from a row, then 100 pull requests of one author, 100
authors and a 39-character name at the four widths, the list cut at 1000, and the empty list).

Flows for them: `backlog` (Home's Queue figure opens the list, the sidebar marks it, Review now asks first and moves
the job to the queue); `activity checks` (the hidden checks and how many, the dropped row's reason, Show them with a
count and times, Hide them, the Checks chip, each step ending with the row it names scrolled into view for its
picture); `window sizes` (Backlog, Activity, Home and the sidebar at 1024, 1440 and 1920); `the Backlog list and a long
repository name` (every heading over its cells and the reason whole at 1280, 1440 and 1920; the sidebar's legend in view
unscrolled at 1280 by 800; the row menu's button reading only "Actions" at 1024; the long name cut in the middle, with its end
kept and the full name in the title, in the sidebar, the Backlog, Needs you and Home at 1024, 1440 and 1920).

`remember a finding, keep a note and remove one` (the Remember this button beside Dismiss on a pull request with an ordinary
and a security finding: the dialog's words, an empty reason with its 300-character count, Escape and Cancel keeping nothing
with focus back on the button, the security rule said before the click, a refusal in the command's words with the typed
reason back on reopening, the kept note, a dismissal whose note could not be kept because the repository holds 50 notes; then
a reason over 300 characters (the count in words, the button off, announced once, refused with the length and the limit when
pressed anyway, the plain dismissal the same), another pull request's finding with the same number opening with an empty
reason, the half-done dismissal as a warning with the reason in it; then a repository's Memory page: the add field empty, at
its limit and over it (the count in words, the button off, announced once, the text kept after a refresh), a line break
refused, a double click keeping one note, text typed while a note is sent staying, the remove dialog, Escape, the removal with
focus on the next note's button or on the heading, a note already gone, and a repository with no notes yet listed with 0 and
given its first note from its page; then typing across a redraw, with the field rebuilt on the minute and on a read that
changed the page, keeping the text in order with the caret at the end and in the middle and a backward selection and the
scroll unchanged; two real clicks 150 ms apart keeping one note and ending on the success; the button off for an empty
field or only spaces; and a slow answer arriving while the next note is being typed leaving focus, caret and text alone). The
commands write into the harness's own temporary notes folder.

Measured flows: `references` draws reference rows through the page's own render code and measures what is cut at 1024,
1440 and 1920 (the number whole, two long names under one owner told apart, a short name never cut, the Usage attempts
and the sidebar the same); `tabs at 1024` checks a tab that does not fit is counted in a visible button; `screens at
three widths` takes the Home, repository, Usage, dismissed-finding and stale status bar screens at each width. The
seed's started counter is set from the reviews that ended today, so the counts on a screen agree.

Limits: it needs Chrome at the usual macOS or Linux path; flows run at 1280 by 800 unless one sets a size (`window layout`
takes every screen at ten widths from 420 to 1920 and at 600 and 800 high, then at 200% zoom and in a short narrow window with
what `layout.ts` looks for: spills, cuts, overlaps, text off the window and text under 4.5:1);
the clock is real, so a flow that waits for the page's 10-second timer is not written (the flows trigger a read by the
same event the page uses when it comes back to the front); screenshots are for a person to look at, nothing compares
pixels; headless Chrome does not show the operating system's own focus or notification surfaces.
