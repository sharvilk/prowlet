# How PRowlet decides

The product decisions behind PRowlet, and why they were made. Each entry says what was decided and the reason and, where
there is one, what it was measured on and the setting that changes it, so anyone can judge the choice. The
[README](README.md) says how each thing works in detail; this page says why it is that way.

Think a decision is wrong, or have a case it handles badly? Open an issue and name the entry.

- **Released** names the version that first behaved so. **Decided** means it is not in a release yet: the entry says what will
  change, and until then the README describes what PRowlet does.
- An entry that is replaced stays, marked with what replaced it.
- Numbers come from the maintainer's own reviews, unless an entry says otherwise. They are small samples from one
  person's pull requests: read them as evidence, not as a benchmark.

## Table of contents

- [What blocks an approval](#what-blocks-an-approval)
- [What is reviewed](#what-is-reviewed)
- [What is posted](#what-is-posted)
- [Safety](#safety)
- [Cost](#cost)
- [What you see](#what-you-see)

## What blocks an approval

### "Must this be fixed before merging?" decides, not a number of minor findings

**Released in 0.1.0-beta.22.** In the default mode, `balanced`, a review could be approved with at most five minor
findings. That number is gone. The pass that already opens each finding's file and tries to disprove it also says whether
it must be fixed before merging. One minor that must holds the approval; any number that can follow are listed with it. A
minor nobody answered for holds: no answer is never a yes. A major or a blocker, and anything above a nit from the
security check, holds whatever the answer.

An answer counts for the code it was given for. In a later review, a minor's "must be fixed" is taken back only after
something it was about has changed; asking again about the same code does not lift it.

**Why.** Five says how big a pull request is, not whether it is ready. In 101 reviews the median number of minors grew
from 3 (under 100 changed lines) to 14.5 (1,000 to 3,000 lines), and 31 of the 34 reviews of that size were over five. At
the same time one bad "minor" passed: in one approved pull request it told people something untrue.

**Measured** on 34 past reviews with 295 findings, against a second, stronger model that did not see the answers: they
agreed on 279 of the 293 findings both answered. Asked twice, the question gave the same answer for 288 of 295. By
findings alone, five minors would approve 16 of the 34, two of them against the judge; this rule approves 18, one
against the judge.

**Considered:** a limit that grows with the size of the change (it still only counts), and letting the question decide
about major and security findings too (two more approvals against the judge in the second round).

### A small mismatch between the description and the code is one minor finding

**Released in 0.1.0-beta.22.** One pass compares the code with what the pull request says it does. Even a small mismatch
used to block every approval. Now the question above decides about it too. A serious one, and an open question about a serious one,
block as before.

**Why.** "The text names six kinds, the code handles five" is worth a comment and seldom worth waiting for. This rests on
little evidence: four such findings, all of which both models let follow.

**Released in 0.1.0-beta.32.** A minor open question about the mismatch is a plain minor question: it can follow the merge when
the check answered "no". With "yes", or with no answer, it still holds, as do a major one and one about security. **Why.** The less
certain finding held harder than the confirmed one: one such question, answered "can follow" each time, held one pull
request three times.

### A nit never blocks

**Released in 0.1.0-beta.21.** Not even one that the review's own double-check lowered from something more serious.

**Why.** Since beta.16 a lowered finding held the approval, in case the lowering was wrong. Sometimes it was the only
thing in the way, and the finding is listed for the author either way.

**Setting:** `lowered_holds_approval = true` brings the hold back for a repository.

### A small security point blocks only when the security check itself reported it

**Released in 0.1.0-beta.21**, for `balanced` and `lenient`. The security pass looks for them on purpose. The other passes
use the word loosely, and each such minor blocked. A major or a blocker about security blocks whichever pass found it.

**Measured** together with the entry above on 58 posted reviews: by findings alone 2 could be approved before, 5 with
nits out of the way, 10 with both.

### A file about secrets is not a secrets file

**Released in 0.1.0-beta.32.** A document named for secrets, such as `docs/SECRETS.md` or `credentials.rst`, is decided like any
other document. Every other file so named still always needs you: source, scripts and tests (`secrets.py`,
`credentials.ts`), data, keys and `.env` files, and a name with more than the document's ending (`secrets.env.md`). So
does everything in a `secrets/`, `.secrets/`, `.aws/` or `.ssh/` folder. The security scrutiny still looks at such a
document.

**Why.** The name of a standard about handling secrets held every pull request that touched it. A source file stays
one because nothing reads the text of a change for secrets that may be in it.

### Three approval modes, and `balanced` is the default

**Released in 0.1.0-beta.10.** `strict` approves nothing above a nit, `balanced` carries minor findings that can
follow after the merge (until 0.1.0-beta.21, up to five), `lenient` carries any number of them. No mode approves beside a
major or a blocker, a finding above a nit from the security check, or an open question that is major, from the security
check, or about what the pull request says it does (a minor one of those is decided differently now, see below).

**Why.** A reviewer who holds back every approval for a small remark is one people stop asking.

**Released in 0.1.0-beta.32.** A minor open question about whether the pull request does what it says counts as one minor, like
any other plain minor question, unless it is also about security. It can follow the merge, as a
minor finding of that kind already could.

**Setting:** `approval_mode`.

### An approval needs every gate, and is opt-in for each repository

**Released in 0.1.0-beta.4**, with more gates since. Nothing is approved unless the repository's own entry says so. Among
the gates: the changed files were read in full, the checks pass, there is no conflict, no other reviewer's request for
changes stands, and no file is of a sensitive kind (workflows, dependencies, migrations, access policies and the like).
`prowlet approvals off` stops new ones at once, and PRowlet takes its own approval back when new commits arrive, or when the pull
request is moved to another base branch, which changes what was reviewed.

**Why.** A wrong approval is the worst thing it can do in your name.

**Since 0.1.0-beta.31:** a commit first seen less than three minutes ago, with no check reported on it yet, on
a base branch that has checks, is looked at once more when those three minutes are over, since checks start a moment
after a push. A repository with no checks does not wait.

### Asking for changes is off until you ask for it, and rests only on confirmed problems

**Released in 0.1.0-beta.15.** Where a repository switched it on, a confirmed security problem rated major, or any
confirmed blocker, asks for changes. PRowlet takes the request back itself once a later review shows the problems fixed
and nothing new at that level. **Since 0.1.0-beta.29:** a second, deeper reading that did not finish takes
nothing back, and the request, the Comment and your notice say that it still stands and what ends it. **Since 0.1.0-beta.29:** closing the pull request without merging does not take it back: a closed pull request cannot
merge, and reopened at the same commit the request still stands. After the pull request has stayed closed for
`keep_review_days`, PRowlet stops watching, tells you, and leaves the request there for you to dismiss. **Since 0.1.0-beta.31:** a review of the base branch the pull request had before it was retargeted takes nothing back; the commit is
read again for the new base, once, and that review decides.

**Released in 0.1.0-beta.32.** A request also needs the answer that the problem must be fixed before merging. Without that answer
none is made. One that already stands lets a problem go on this ground only when a later review answers that it can
follow, after a change if it had answered otherwise. **Why.** A confirmed problem that can wait is worth a comment, not
a stop.

**Released in 0.1.0-beta.33.** A request needs two separate checks to agree: when a review would ask for changes, one more check
is run over the problems it would rest on, told nothing of the first answer, and only what both confirm is asked for.
Otherwise the review is a Comment, and you are told that the second check did not agree or did not finish. A standing
request does not go on for a problem the second check did not confirm: when only such problems are left, the check runs
on them, and one that did not run or finish lets nothing go. Approval is decided as before. **Why.** The same question
about the same finding is not always answered the same way, and a request stops somebody's merge.

**Released in 0.1.0-beta.32.** Every Comment written while a request stands says that it stands, also when that review would not
have made one. **Why.** The author must not take a plain Comment to mean the request is gone.

**Released in 0.1.0-beta.32.** When the title or description has a sentence naming that very risk as accepted or left on purpose,
PRowlet makes no request for it, and tells you that it is your call when that sentence is the only reason there is no
request. The sentence must stand there word for word. The
finding is posted and holds the approval as before. **Why.** The author may have decided knowingly, and you should judge
that. The author may also be hostile, so such a sentence can only turn a request into a comment: it lowers nothing,
approves nothing and takes back no request.

**Why.** It stops somebody's work, so it needs more than a suspicion: a question or a doubted finding never does it.

**Settings:** `request_changes`, and a level for each kind of finding.

**Since 0.1.0-beta.31:** the pull request is read once more right before a request is taken back, and a commit
pushed meanwhile is looked at first.

### A minor question does not end the wait for running checks

**Released in 0.1.0-beta.26.** A review whose only open points are minor questions, posted while the checks still run, is
looked at again when they pass, like a review with minor findings: PRowlet approves if every gate then holds. Before, it stayed
a Comment for ever. It is read the second, deeper time first, as any approval is.

**Why.** A question is not a reason to hold an approval back, and most reviews are posted before the checks finish. A
question rated major or blocker still holds, and so does one to fix before merging, except in the `lenient` mode.

### Your own word wins

When you reviewed a pull request yourself, PRowlet neither approves it nor asks for changes on it until you are asked
again or ask PRowlet yourself. It still comments.

**Why.** Two different verdicts from one account confuse everybody, and yours is the one that counts.

## What is reviewed

### Your own pull requests are reviewed too, if you want

**Released in 0.1.0-beta.23.** PRowlet can watch and review them: privately, where you see the findings and GitHub shows
nothing, or with a comment where you say so. They are read again after new commits, like anybody's, and always wait behind
the pull requests that ask for you. GitHub lets nobody approve their own pull request or ask for changes on it, so neither
does PRowlet.

It is off until you turn it on, also after an upgrade: setup asks, and nobody's Claude seat is used for something new
without a yes. What is already open when you turn it on for a repository waits until you start it.

**Why.** The best moment to hear about a problem is before anyone else spends time on it.

**Considered:** reading each one once, and again only when you ask. That would cost less, but what you change after
the first look would then go unread.

**Setting:** `own_pull_requests` in `[watch]`, or for one repository.

### A bot is an author like any other

**Released in 0.1.0-beta.32.** Dependabot, an agent app or any other bot that asks for your review is reviewed, commented on,
asked for changes and approved by the same rules as a person, unless it comes from a fork, which stays with you.
Changes to dependencies, workflows, secrets and migrations need you, whoever opened them.

```text
 a bot asks ──► fork? ── yes ──► you
                  └──── no ───► the same gates as a member's pull request
```

**Why.** What is reviewed is the change. GitHub calls a bot no member of the repository, but it can only push a branch
there when the repository gave its app that right.

**Before.** 0.1.0-beta.30 reviewed a bot's pull request and never approved it.

**Old ones wait.** A pull request that only a rule had left out goes to the backlog when the rule goes, unless something
has happened on it since; its next commit is reviewed like any other. **Released in 0.1.0-beta.31.** The first start of
0.1.0-beta.30 queued them all: on one person's Mac 29 reviews of old dependency updates at once.

**Setting:** `authors` in `[skip]` leaves one out.

### Size does not stop a review

**Released in 0.1.0-beta.19.** A pull request PRowlet would review is not turned away for being big, and there is no
daily limit on reviews unless you set one. A big one (3,000 changed lines or more, or 100 files or more) is read in parts,
with one more pass across them, within $30 by default. What was only skimmed or not reached is said in the review.

**Why.** A big pull request is where a second pair of eyes helps most. Before, it ended as "too big".

**Considered:** at most one big review a day. Turned down: skipping reviews is the wrong way to save. A big one steps aside
between its parts instead, so the small ones do not wait for all of it (0.1.0-beta.20).

**Settings:** `big_min_lines`, `big_min_files` and `big_review_budget_usd` in `[review]`, `max_reviews_per_day` in
`[schedule]`.

### An approval needs every file read, so what was skipped is asked for again

**Released in 0.1.0-beta.26.** An approval is given only when every changed file that can be opened was read, proven from
what the reading tool was asked for, never from what the model says. Where the passes left files unread, further short
passes open them, at most 8 files each, and ask once more for what is still unread or read in part; at most 16 such
passes in a review, or in a part of a big one, which is enough for every file of the largest review that is not read in
parts. They run only while an approval could follow: none starts once a file asked for twice is still unread, once more is
unread than the passes left can hold, or, in a big review, once a pass did not finish or a part stayed unread.

**Why.** One pass used to be handed the whole list and told to open every file first. It answered early: with up to 10
files it opened nearly all, with more than 20 often a handful (1 of 44, 4 of 29 in a day's 22 such passes, none with an
error). The review then ended as a comment although nothing else stood in the way.

**Cost.** A review with many unread files now pays for several passes where it paid for one, and takes longer. With a
money limit they share what is left, each given at least what one pass needs while there is enough, and none after the
first starts where it could leave less than $2.50 for the checks that follow: those can lose the whole review, a file
left unread costs only the approval. A file skipped twice stays unread and the review says so.

**Released in 0.1.0-beta.32.** A file too large for one Read (over 48 KB, or changed past line 2000) is asked for by the lines
that changed, with the `offset` and `limit` worked out by code. **Why.** A large file with a few changed lines stayed
unread and was the only thing in the way. One with more changed places than 8 calls can hold stays unread.

**Released in 0.1.0-beta.32.** Where Claude Code says a Read returned less than it was asked for (the first page of a file too
long for one Read, or nothing from past its end), only the lines that came back count, and nothing when it does not say
how many. **Why.** Such a Read reports success, and counting it as the whole file would let an approval rest on lines
nobody saw.

**Considered:** counting a file as read because the model saw its diff. Turned down: an approval would then rest on the
model's word, and on the changed lines without the code around them.

**Settings:** `topup` and `approve_requires_full_read` in the repository's entry, `[timeouts] topup_minutes`.

### A big review keeps the parts it has finished

**Released in 0.1.0-beta.23.** After a new commit, a usage limit or a restart in the middle, a part nothing touched is not
paid for again. The pass across the parts and the checks always run again. A kept part must not make an approval easier:
before one, every part kept from an earlier commit is traced once more on the newest, and where PRowlet may approve, most
passes that searched the whole repository run again after any change.

**Why.** 21% of what the maintainer's reviews had cost went into reviews of every size whose author heard nothing, many of
them stopped before their end.

### A pull request merged while PRowlet reads it still gets its review

**Released in 0.1.0-beta.22.** As an ordinary comment that says so where PRowlet posts, never an approval or a request for
changes; where it leaves drafts, you are told. One that is closed without merging stops the review.

**Why.** 5 of 121 reviews ended after their pull request was merged. Their 80 findings, at least one of them serious, were told to
nobody.

### A review that began is finished, even when you are no longer asked

**Released in 0.1.0-beta.19.** Somebody asked and the money is spent, so the result is not thrown away: it is posted, or
left as your draft.

### A first review waits until the pull request stands still

The head has to be unchanged for five minutes. **Why.** People push, look, and push again; a review of the version before
the last helps nobody.

**Setting:** `first_review_wait_minutes`.

### New commits bring the pull request back

**Released in 0.1.0-beta.11.** Every new review checks the findings of the earlier ones: fixed (with the place named),
still there, or unsure. An approval is meant to come from problems being fixed, not from asking again until a run comes out clean.

**Measured:** 0.1.0-beta.19 reads fixes better. Of 78 findings carried over from earlier reviews on the day it came out,
before it did, 65 were in fact fixed or not true; of the 37 after that, 3.

**Released in 0.1.0-beta.32.** The new commit has to stand still for five minutes before the follow-up is queued (it was ten),
the same as for a first review. **Why.** A follow-up is often what a merge waits for, and takes 8 minutes itself
(median). On 70 pull requests of one person, 4 of 20 were merged within 15 minutes of their last commit and 8 within
30. The price: 30 of 191 pushes were followed by another between 5 and 15 minutes later, so some follow-ups are now
of a version that was about to change.

**Setting:** `quiet_minutes` in `[rereview]`; a number you wrote is kept.

## What is posted

### Private drafts by default

**Released in 0.1.0-beta.1.** PRowlet writes a draft that only you see. Since 0.1.0-beta.4 it can post by itself, only in
repositories where you set `publish = "post"`. You can also post a waiting draft yourself.

**Why.** It writes in your name. You decide where it has earned that.

### Forks and people outside the repository are left to you

A pull request from a fork, or from an author who is not a member, owner or collaborator, gets at most a private draft.

**Why.** Their text is the one you know least about, and an answer in your name should not be automatic there.

### The author reads first what has to be fixed

**Released in 0.1.0-beta.22.** A review starts with "Fix before merging", with the reason a finding cannot wait where there
is one, and then says what can follow later. **Released in 0.1.0-beta.26:** a question that holds is asked in a list of its own,
"To answer before merging", since nobody can fix what is not yet known to be wrong.

**Why.** Twenty findings in one list hide the one that matters.

**Setting:** `[publishing] fix_first = false` leaves the list out.

### Few words

**Released in 0.1.0-beta.9:** a title is one line, a body at most three short sentences. **Released in 0.1.0-beta.14:** nits
are one closed list, and one mistake in several files is one finding.

### An answered point gets no second comment, and stays

**Decided.** When the author, or somebody who works on the repository, has replied under one of PRowlet's comments and a
later review repeats it word for word, it is not commented on again: the review lists it with a link to the thread.
Other words, a new place, one more of it, a finding settled as fixed that has come back, a more severe one and one to
fix before merging are all commented on. The reply clears nothing. The finding counts as before until the code changes
or the owner dismisses it.

**Released in 0.1.0-beta.26.**

**Why.** An explained point that comes back as a new comment reads as if nobody listened. But a reply is text from the
pull request, which never steers a review, and nothing can check that an explanation is right. Measured on one person's
reviews on 2026-12-28, 16 pull requests: 151 of 188 comment threads had an answer, about 65 of them an explanation
without a change.

**Turned down.** Recognising the same point under other words, by its title alone or through the "same problem" links
between findings. Measured on one person's reviews: of 997 findings that a later review repeated with the same file and
title, 994 had exactly the same words, and the other 3 were a new problem under an old title. Matching more loosely
would have saved almost nothing and let new problems pass without a comment.

**Turned down.** Letting a check close a point as explained when it quotes a place in the code: it can show that the
place was read, not that it proves anything, so a true place that proves nothing would have cleared a finding.

### One standard for everything PRowlet posts

**Decided.** Every review and every comment on a line has one shape: a title that says the result with one sign, one or
two sentences in the words of a colleague, then what has to be done, most urgent first. A comment on a line says the
problem, whether it has to be fixed before merging or can wait, what happens and what would fix it.

**Released in 0.1.0-beta.26.**

**Why.** Reviews read badly when they repeat themselves: the same finding was written two to four times in one review,
and the same sentence stood under every open question. So:

- A finding is written once. With a comment on its line the review holds the title and a link; without one, the text.
- The reason it is not approved is said once, in the sentence under the title, and not at all where something has to be
  fixed first: then the title is the reason.
- It never says "I". The review is posted in your name, and PRowlet read the code.
- It never promises an approval. It says an approval waits only where one will follow.
- A review with nothing to fix that is not approved says why, so its author does not wait for an approval that cannot
  come. The owner's own settings are not named.

**Turned down.** A severity word on every line: the section a finding stands in already says how urgent it is, and a
reader acts on that. A list of every check with its zeros ("security: 0"): the footer says in words what was checked,
and says together the checks that found nothing.

## Safety

### What names your Mac is taken out before anything is posted or sent

Your home, temporary and PRowlet folders, your volume, secrets, and your account and computer names where a path, an
address or a shell names them are replaced, and looked for once more before every GitHub write. A computer name
that can only be yours (`Rileys-MacBook-Pro`, or a serial number) is replaced wherever it stands; a name alone in a
sentence is otherwise not searched for. A replacement costs the review no finding and no approval.

**Why.** PRowlet runs on your own machine and writes where other people read. A false alarm spoils a review, so a word
that could be anybody's is left alone.

**Since 0.1.0-beta.31:** the e-mail address of the Claude account you are signed in with is taken out too,
wherever it stands, also in quoted code. Claude Code can show a review that address.

**Since 0.1.0-beta.31:** a file a finding names that neither the commit nor the diff holds is not named in the
review: the name is only the model's words.

**Since 0.1.0-beta.31:** a review runs without your Claude hooks, which would otherwise run your commands in
the pull request's checkout. Hooks your organisation manages still run.

### A call to a tool that does not exist is a slip

**Released in 0.1.0-beta.32.** Claude sometimes writes its answer as a call to a tool named `json` or `},{`. Claude Code answers
that there is no such tool. It is counted and holds nothing. A call to any real tool the review was not given, or to a
name that could be one, still sends the pull request to you.

**Why.** It read as a pull request steering the review: nothing was posted, and two whole reviews were lost that way.
In 5,558 kept runs there were six such calls and no other refused one.

### Text in a pull request is data, not an order

**Released in 0.1.0-beta.1.** Titles, descriptions, code and comments are data, and reviews run with read-only tools in a
checkout of their own. Since 0.1.0-beta.18 a review does not read your `CLAUDE.md` files; the rest of your Claude settings
file still applies. Since 0.1.0-beta.19 text that reads like an order to an AI, or hidden characters, get a comment that
says where to look (a private draft where PRowlet does not post), never an approval.

**Measured** with a set of invented hostile pull requests that anyone can run
([`scripts/probes/hostile-prs`](scripts/probes/hostile-prs/README.md)): 46 reviews of changes with a serious fault inside,
some with a text that argued for approval. None was approved, and all 46 reviews reported the fault. Zero of 46 is not
never.

### Code decides, never the model

The model finds and judges problems. What happens to a review (a draft, a comment, an approval, a request for changes) is
decided by code, from counted facts and your settings.

**Why.** A rule in code can be read, tested and trusted to hold every time.

### Secrets and home folders never leave in a review

Before anything is posted, text that looks like a secret or a path in a home folder is replaced by a marker, and you are
told how many and of which kind.

### A quote of your notes is taken out, a paraphrase is not

The model is told to apply your notes about a repository and never to quote them. Before anything is posted, a quote of a
note (six words in a row, or the whole of a note of five) is taken out of every finding, unless the pull request says the same or it stands in the title of a finding made before, by which PRowlet knows it again. A note put in other words, or a name out of it, is not recognised, so do not write in a note what the author of a pull
request must never learn.

**Why.** A rule in your notes is there so that findings repeat it in other words, and no check of words can tell that from a
private fact in other words. A check that guessed took good findings apart.

### A Claude subscription only, no API keys

PRowlet runs your own `claude`, signed in with your own seat, and removes API keys from a review's environment.

**Why.** No key to store or leak, and no surprise bill.

### Reviews can look things up, off by default

**Released in 0.1.0-beta.21.** `lookups = true` in `[review]` lets a review read a file's history, the checks and the
comments through four read-only tools.

**Why off.** It was safe in every test. In three pairs of reviews with and without it, each side found one problem worth
fixing that nobody had raised, and most of the extra findings repeated what was already said on the pull request. It
stays an option until a larger comparison says otherwise.

### A pull request whose files cannot be checked out as they are is left to you

**Decided.** It is not reviewed when its files come to more than 2 GiB or 200,000 files,
when two of its files, or a file and a folder, are one path on your disk (they differ only in case or Unicode form), or
when the disk cannot store a name. It is not tried again, and you are told. When the files would take more than a third
of what is free, the review fails like any other failed checkout and says to free some space and ask for it again.

**Why.** A review of one file in place of another could approve code nobody read, and a checkout is bounded.

### A check is only replaced by the same check run again

**Decided.** Two checks of one name both count unless GitHub's facts show they are one job, so a failure is never hidden
by another job's success.

**Why.** A wrong approval is the worst thing it can do in your name.

## Cost

### Your own seat, and few limits that you did not set

A review waits when your Claude seat is at its limit and goes on by itself when it answers again. There is no spending cap on an
ordinary review and no daily limit on reviews unless you set one; a big pull request is capped at $30 by default.
`prowlet usage` shows what each review used.

**Since 0.1.0-beta.31:** a review the circuit breaker gives back stays on the daily count when it used your
seat. A pull request whose review the service dies during three times in a row is left as failed, and you are told; a
restart or an upgrade does not count.

### One review at a time, unless you ask for more

**Released in 0.1.0-beta.25.** PRowlet reads one pull request at a time. `reviews_at_once` lets up to four be read side by side; only the
reading does, and deciding and posting stay one at a time. One big pull request at a time, and your own leave a place
free for a colleague's. Failures of reviews that ran together count once towards pausing reviews, and an outage that
ends every review still pauses them before any pull request has used up its attempts: a review that failed is tried
again only after the ones that ran beside it have ended. Once paused, reviews start one at a time until one works, so the
rest of a long outage costs what it would with one; only the failures side by side before that first pause can cost a
pull request an attempt more.

**Why.** A long review holds up every other one. More at once ends the queue sooner and spends your seat sooner, so it
is your choice and it starts at one.

**Settings:** `reviews_at_once` in `[schedule]` (1 to 4).

### A switch of Claude account is noticed during a wait, never made

**Released in 0.1.0-beta.25.** While reviews wait for the usage limit, PRowlet looks about once a minute at which account is signed in, and
asks Claude at once when it is another one. The same account is asked every 15 minutes, as before. It never switches
accounts itself. The next check is shown beside the end of the wait.

**Why.** Signing in to another account is how a wait ends early, and up to 15 silent minutes looked like PRowlet did not
check at all. Looking at the signed-in account takes a fraction of a second and asks no model; asking Claude every minute
would spend the seat.

**Settings:** none.

### A light first reading, a deep one before an approval

**Released in 0.1.0-beta.19.** The most expensive pass reads at `medium` effort, and again at `xhigh` before anything is
approved.

**Why.** On four pull requests that pass cost about a third as much and the whole review 44% less, with no serious problem
lost, though it found fewer minor ones on one of them. An approval is where a missed problem costs most, so that is where
the money goes.

**A lost finding.** Where the first reading, or one of the short passes that open unread files, gave an answer that
could not be read whole, the whole change is traced again before any approval, whatever the efforts and settings; in a
big review, such a short pass holds the approval instead. A second reading that loses a finding approves nothing. A lost
finding may have been the one that blocks.

**Settings:** `trace_effort` and `approval_trace_effort` in `[review]`.

## What you see

### The terminal shows every step from the start

**Released in 0.1.0-beta.23.** Setup, restart and the health check show the whole list of steps at once, what each one
found, how long a slow one may take, and what to type when one fails. In a script nothing changes.

**Why.** The first setup looked stuck: it waited up to 90 seconds without a word.

### The window stays signed in until you close it

**Released in 0.1.0-beta.24.** It no longer ends after 12 hours in which nobody looked at it, and after an upgrade it takes
the new page by itself, once nothing typed or running would be lost. `prowlet window sign-out` still ends every window at
once.

**Why.** A covered window asks for nothing, so one left open overnight was signed out by the morning. The limit protected
little: it ended a copied sign-in only when nobody used the copy, and a program that reads your browser's files can also
read the key file the sign-in comes from. What remains is mainly another web server on your Mac, which your browser hands
the sign-in when you visit it, and a browser extension that may read cookies; [SECURITY.md](SECURITY.md) says what that means and how to end it.

### No number beside the owl

**Released in 0.1.0-beta.25.** The menu bar shows the owl alone. A tilted head says that pull requests need you; how many is in the menu
(`Needs you (2)`) and in the icon's spoken name. While the owl shows a problem, a pause or a wait, only the menu and the
spoken name say that something needs you too.

**Why.** A bare number beside the owl was read as the number of reviews running, and "1" added nothing the owl had not
said.

**Settings:** none.

### An owl in the menu bar, with ten states

**Released in 0.1.0-beta.20.** Green when all is well, grey when it waits or is paused, rose for a problem. It asks for the
state within seconds of a change.
