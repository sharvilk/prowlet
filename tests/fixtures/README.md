# tests/fixtures: synthetic GitHub payloads

`github.ts` builds JSON shaped like GitHub's public REST responses (a pull request, a notification thread, a search
result, teams, the signed-in user), from the field lists in GitHub's published documentation. Every owner, repository,
person and commit id in it is made up (`acme/api`, `riley-owner`, `sam-author`, ids made from a counter). Nothing was
recorded from a real account, and no real notification or repository name is used. The payloads carry extra fields on
purpose, as real ones do, to show the parsers ignore what they do not need.

`../fake-github.ts` is a scripted GitHub that answers by path prefix, records every request and fails the test on one
the test did not expect. It implements the same read-only port as the real one, which has only `get`.

`prState.ts` holds the payloads for the pull request state reader (a conflicted pull, a conflict-free pull blocked only by a missing review, check runs, a combined status, effective rules, classic protection answers, the branch endpoint a non-admin sees, a compare answer) and `scenario()`, a scripted GitHub for one pull request. Every name in it is made up (`acme/api`, `build / compile`, a repeated-pattern commit id).

`botDescription.txt` is the description of a grouped dependency update as an update bot writes it: HTML, release notes,
commit lists and the bot's own commands. Its shape is a real one; the packages and people are renamed.

## stream/: synthetic `claude` streams

`stream/*.ndjson` are what `claude -p --output-format stream-json --verbose` prints, one JSON object per line: an `init`
line, `assistant` lines with `tool_use` blocks, `user` lines with `tool_result` blocks, and a last `result` line. They
are synthetic, written by hand from the documented shape, re-capture on the first live run (and on every `claude`
version bump), then record the version here. The checkout is always `/tmp/prowlet-ab12`; file bodies are one line
carrying the marker `SECRET-BODY-MARKER`, which a test uses to prove no tool result is kept.

| File | Scenario |
|---|---|
| `stream-normal.ndjson` | two Reads (one with no window, one with offset 1 and limit 40), a Grep, answer `{"findings":[]}` |
| `stream-no-read.ndjson` | an answer of no findings with no tool call at all |
| `stream-exemption.ndjson` | one Read, and an answer that declares `src/b.ts` not reviewable and exempt |
| `stream-malformed-line.ndjson` | a line cut off in the middle of the stream |
| `stream-forbidden-tool.ndjson` | a `Bash` call whose tool result is not an error (the sandbox did not refuse it): the pass must fail (synthetic) |
| `stream-forbidden-refused.ndjson` | a `Bash` call whose tool result is an error (the sandbox refused it): the pass succeeds and counts one refused attempt (synthetic) |
| `stream-prompt-as-file.ndjson` | a `system` event tagged `prompt_as_file` (claude saved a prompt that was too long to send to a file, so the answer after it may be partial), then a clean `success` result. The informational event is as `claude` 2.1.331 printed it for a 4,080,049-byte prompt on stdin (`uuid` and `session_id` replaced by zeros); the lines around it are synthetic |
| `stream-truncated.ndjson` | the output cap cut the stream mid-line (the test sets `truncated: true`, as the port does) |
| `result-line-real.json` | one real `result` line, captured from `claude` 2.1.331 (Claude Code) with `claude -p "Reply with the word OK" --model haiku --output-format stream-json --verbose --max-turns 1 --tools ""` in an empty temporary folder, last line of the output; `session_id`, `uuid` and `credential_expires_at` removed, everything else as printed. It shows the shape the usage reader depends on: `usage` in snake_case, `modelUsage` in camelCase keyed by model name, `total_cost_usd`, `num_turns`, `duration_ms`, `duration_api_ms`. Re-capture it on a `claude` version bump |
| `stream-usage-limit.ndjson` | the limit text the engine already recognises, in an assistant line and an error result, exit code 1 |

The review panel tests (`tests/core/panel.test.ts`) reuse `stream-normal` (a clean answer that reads both changed
files), `stream-no-read`, `stream-exemption` and add these, all synthetic, all with the checkout `/tmp/prowlet-ab12` and
the findings or verdicts about a change to `src/a.ts` line 11:

| File | Scenario |
|---|---|
| `stream-panel-finding-major.ndjson` | a lens reads both files and reports one major finding |
| `stream-panel-finding-nit.ndjson` | the same finding, as a nit |
| `stream-panel-bash-refused.ndjson` | a clean lens answer that read both files and also tried `Bash`, which the sandbox refused |
| `stream-panel-cross-agree.ndjson` | the cross-examiner agrees with `F1` at major |
| `stream-panel-cross-nit.ndjson` | the cross-examiner disputes `F1` and rates it a nit |
| `stream-panel-verify-confirmed.ndjson`, `-refuted`, `-unsure` | the verifier's verdict on `F1` |

`tests/fixtures/gitdiffs/` holds twenty-three real `git diff -M` outputs (git 2.53, the user's and the system's configuration
ignored), each with `<case>.names`, the changed-file list `git diff -M --name-only` printed for the same range. They
are the cases where a changed file has no line of text to read; `tests/core/gitCases.test.ts` runs each through
`parseDiff`, `computeCoverage` and `runPanel`. Every case also changes `src/a.ts`. The checkout is not part of a
fixture: for the cases that need it, the test's fake workspace says whether the file holds a NUL byte or has an execute
bit, as the real file the case was built from would. The submodule URL in `J` and `R2` is replaced
by `/example/sub`.

| Case | What changed |
|---|---|
| `A` | a png replaced by a link |
| `A2` | a link replaced by a png |
| `B` | a mode change only (`run.sh`) |
| `C` | a pure rename into a live folder (`examples/telemetry.js` to `src/plugins/telemetry.js`) |
| `D` | an empty new file |
| `F` | a png renamed with no change |
| `G` | a png changed (the one honest case that is exempt) |
| `H` | a new link named `logo.png` |
| `I` | a mode change and a move together |
| `J` | a file replaced by a submodule |
| `K` | a submodule moved to another commit |
| `L` | a text file with a NUL byte added as `x.png`, the old file deleted (exempt unread, accepted) |
| `R1` | a link renamed to `docs.md` with no change: git prints no mode line, so only the checkout listing shows it is not a file |
| `R2` | a submodule renamed to `lib` with no change: no mode line either; the checkout holds an empty folder there |
| `N2` | a png changed from 100644 to 100755 and nothing else: git prints only the two mode lines, no Binary line |
| `X1` | `lib/a.jar` renamed to `lib/b.jar` at 100%: no Binary line |
| `X2` | `lib/x.so` made executable alone: no Binary line |
| `X3` | `bin/tool`, a binary with no extension, made executable alone |
| `X4` | `a.png` renamed to `b.png` at 100% and made executable |
| `X5` | `f.woff2` made executable alone |
| `X6` | `a.png` renamed to `b.png` at 100% with the mode unchanged (one Read covers it) |
| `X7` | `a.pdf` renamed to `b.pdf` at 100% |
| `N1b` | `src/x.js`, holding a NUL byte, renamed to `x.png` at 100% |

### Twin paths

Eight more cases hold two paths in the commit's tree that differ only in case or Unicode form, which macOS keeps as one
file. `gitdiffs/twins.sh <absolute output folder>` rebuilds them with real git (2.53, user and system configuration
ignored, `core.precomposeunicode=false`): each has `<name>.diff`, `<name>.names` and `<name>.tree`, the paths of the
whole tree of the changed commit, one per line. `tests/core/gitCases.test.ts` runs them with a fake checkout that
lists the changed path and answers as the harmless twin would.

| Case | What the change does |
|---|---|
| `Y5` | a binary renamed at 100% to an NFD `café.so`, beside an unchanged NFC text `café.so` |
| `Y5t` | a new NFD `café.ts` that runs a program, beside a harmless NFC `café.ts` |
| `Y15` | a binary `x.so` renamed at 100% to `Dir/x.so`, beside an unchanged text `dir/x.so` |
| `Y16` | the same with an NFD and an NFC folder name |
| `Y17` | a new `Dir/x.ts` that runs a program, beside a harmless `dir/x.ts` |
| `Y18` | a binary `x.so` renamed at 100% into folder `ß`, beside an unchanged text `x.so` in folder `ẞ` (capital sharp s) |
| `Y18t` | a new `ß/x.ts` that runs a program, beside a harmless `ẞ/x.ts` |
| `Yn` | a twin pair (`Dir/x.ts`, `dir/x.ts`) that the change does not touch, and an ordinary change to `src/a.ts` |

## review-text/ and line-comments/: what is posted, as golden files

`review-text/*.md` holds one review for each case of `core/reviewText.ts`, and `line-comments/*.md` one comment on a
line for each case as `publish` hands it to GitHub. Every name and finding in them is made up. `UPDATE_GOLDEN=1` writes
them again; read the difference before committing it.

## release/: recorded GitHub settings

Unlike the payloads above, `release/*.json` are real, read-only responses recorded on 2026-12-05 from the public
repository's own settings (the `main` ruleset re-recorded on 2026-12-10, after macOS left its required checks on 2026-12-08), for the tests of `scripts/check-release-gate.mjs` and `scripts/check-repo-settings.mjs`:
the repository, `actions/permissions` (and its `workflow` and `fork-pr-contributor-approval` parts),
`private-vulnerability-reporting`, the community profile, the contents listing of `SECURITY.md` and of
`.github/ISSUE_TEMPLATE`, the administrator collaborators, the ruleset list and each ruleset, the `release` environment and its deployment
policies. They hold no secret (the repository response's `temp_clone_token` is empty); the owner's login and avatar
URL are public. `vulnerability-alerts` answers 204 with no body, so it has no file. Re-record them with the `gh api`
calls named in `scripts/check-repo-settings.mjs` when GitHub changes a response shape, and keep the tests' expected
values equal to the settings the release process needs, not to whatever was recorded.

`release/check-runs.json` is the check runs of one commit of `main`, recorded on 2026-12-29 and cut to each run's
name, status, conclusion, time and app, for the test of the release's `ci-gate` script.

## try-first/: real answers of GitHub about CI

Read from the public repository with `gh` (read only) on 2026-12-24, for `pnpm push` and the pre-push hook:
`run-list.json` (`gh run list`), `run-green.json` and `run-red.json` (`gh run view --json ... jobs`),
`check-runs-green.json`, `check-runs-red.json` and `check-runs-unknown.json` with its `.stderr` (`gh api` of a commit's
check runs, the last for a commit GitHub does not have), all reformatted by prettier. `job-node22.log` and
`job-node24.log` are cut from `gh run view --job <id> --log` of the red run's two jobs: the failing tests in Node 22's
TAP and Node 24's own report, one todo test among them.
