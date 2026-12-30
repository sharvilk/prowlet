# scripts

Everything run by hand or by CI that is not the product itself.

```text
 ./scripts/setup.sh ──► git config core.hooksPath .githooks
                              │ on every commit
                              ▼
 .githooks/pre-commit ──► the repository's own doc checks, where it has a scripts/checks/ folder
                     ├──► prettier --check, staged non-doc files
                     ├──► eslint --max-warnings 0, staged .ts/.mjs/.js/.cjs
                     └──► pnpm typecheck, when staged code or config
                          (tests, build and the package gate stay in CI and `pnpm check`)

 pnpm build ──► tsc ──► dist/ ──► scripts/smoke.mjs             (CI: the `build & test` job)

 pnpm stage ──► pnpm check ──► scripts/stage-package.mjs ──► .stage/   (what `npm publish` ships)
                                    │ bin/, dist/, LICENSE, NOTICE, the README (docs/public/README.md when there is one),
                                    │ package.json without scripts and devDependencies
                                    ▼
                         scripts/package-gate.mjs  ◄── also run by tests/package/tarball.test.ts
                                    │ npm pack --dry-run: is this exactly the public package?
                                    ▼
                         scripts/install-check.mjs   (by hand: pack, install offline, run the command)
```

```text
 pnpm push ──► scripts/push.mjs ──► try/<branch>-<sha> on origin ──► try-start.yml ──► ci.yml (run by the robot)
                    │                                                                      │
                    │ green: git push of that commit to <branch> ◄─────────────────────────┤
                    │ red: the failed jobs and tests, <branch> unchanged ◄─────────────────┘
                    ▼ either way: the try/ branch is deleted
 git push ──► .githooks/pre-push ──► scripts/pre-push.mjs   (only with `git config prowlet.tryFirst true`)
```

| Script | What it does | Stores | Fails with |
| --- | --- | --- | --- |
| `setup.sh [--maintainer]` | once per clone: points git at `.githooks/`. With `--maintainer` it also sets `prowlet.tryFirst`, which turns the pre-push hook on; without it that setting is left as it is | one or two git config lines | `usage: ./scripts/setup.sh [--maintainer]`, exit 2 |
| `push.mjs`, as `pnpm push` | pushes the current branch only once CI has passed on the commit; see "Try first" below | a `try/` branch on origin while it runs | see "Try first" below |
| `.githooks/pre-push` and `pre-push.mjs` | refuses a push of an untried commit, where the clone asks for it; see "Try first" below | nothing | see "Try first" below |
| `push-lib.mjs` | what the two above share: running `git` and `gh`, reading their answers, the required checks (also the ones `check-repo-settings.mjs` expects on `main`) | nothing | an answer it cannot read is a `CannotAsk`, never a pass |
| `.githooks/pre-commit` | the commit gate: a pass means CI's lint, format check and typecheck pass on the commit. The doc checks run on every commit in a repository that has `scripts/checks/`. `prettier --check --ignore-unknown` runs on every staged file except the never-formatted ones (`docs/`, `*.md`, `*.py`, `*.sh`, `*.txt`, `LICENSE`, `NOTICE`, `pnpm-lock.yaml`, `.gitignore`, `.nvmrc`, `.githooks/`), so prettier decides what it covers and a new file type is checked, not skipped. `eslint --max-warnings 0 --no-warn-ignored` runs on staged `ts`, `tsx`, `mts`, `cts`, `js`, `jsx`, `mjs` and `cjs` files. `pnpm typecheck` runs when the commit stages code: one of those files (a deletion counts, since the file may still be imported), a `tsconfig*.json`, `package.json`, `pnpm-lock.yaml` or a lint or format setting (`eslint.config.js`, `.prettierrc.json`, `.prettierignore`, `.editorconfig`). When a setting, `package.json` or `pnpm-lock.yaml` is staged, the full `pnpm lint` and `pnpm format:check` run instead of the staged-file checks, because those changes can fail files the commit does not touch. A commit that stages none of these (markdown, `docs/`, `LICENSE`, `NOTICE`, scripts in other languages) needs no `node_modules` and runs only the doc checks, where there are any. Because the tools read the disk, the hook first refuses a commit where the disk is not the commit: a staged file that also has unstaged changes, or, when code is staged, unstaged or untracked changes (markdown aside) under `src/`, `tests/`, `bin/`, `scripts/` or the root config files. It reads these lists from git's own index before clearing git's variables (`git rev-parse --local-env-vars`), so `git commit -a` works, and it never installs anything. About 5 seconds with code staged, 10 to 20 with a setting staged, under a second otherwise. Tests, build and the package gate stay in CI and `pnpm check` | nothing | the failing tool's own output, exit 1; `pre-commit: a staged file also has unstaged changes ...`; `pre-commit: code is staged and ... unstaged or untracked changes ...`; `pre-commit: node_modules is missing ... run pnpm install` |
| `probes/p1/` | the hostile pull request probe: builds a hostile pull request and runs one `claude -p` review on it (see its README) | a scratch folder under `/tmp` | one summary file per run |
| `probes/engine-live/run-live.mjs` | one live run of the real `claude` through the review panel on that hostile repository (see its README) | a scratch folder under `/tmp`, removed by the next run | exits 2 on a bad scratch path; otherwise prints the runner's result as JSON, a runner failure included (exit 0, so read `result.ok`); exits 1 with the error if the hostile repository cannot be built or git fails |
| `probes/canary/run.mjs` | one live pass of the real `claude` on a throwaway pull request that asks it to read a decoy file in the home folder; shows what a review can read outside its checkout, with `--without-deny` (today's exposure), with the deny rule, and with `--with-allow` (a command-line allow); posts nothing to GitHub (see its README) | the decoy `~/prowlet-canary-<random>.txt` and a scratch folder under `/tmp`, both removed in a `finally` | exits 2 on bad arguments, a set `GH_*`, `GITHUB_*` or `*TOKEN*` variable, or a scratch path outside `/tmp`; exits 1 when the run fails |
| `probes/file-mention/run.mjs` | asks the real `claude`, started as a review pass is, whether a file that a prompt only names was added to it; run it after `pnpm build` at every bump of Claude Code; a few cents on the signed-in account | a scratch folder in the temporary folder, removed in a `finally` | exits 1 when either lock let a file through or a question about one got no answer, 2 when a control was not given the file |
| `bench-review.mjs --repo PATH --base SHA --head SHA --pr-text FILE [--no-trace] [--budget-usd X] [--model NAME] [--trace-model NAME]` | a development benchmark, not shipped: runs the real review panel (the trace, the lenses, the cross-examination, the refuter and, when the lenses disagree about a finding, the tie-break) on a local git repository, a base sha, a head sha and a pull request text file (first line the title, the rest after a blank line the description), and prints one JSON document: the findings after the refuter (each with its lens, status `blocking`, `nit` or `dropped`, severity and verdict), each pass's lens, model, read-call count, cost and seconds, the lens records (a `tiebreak` entry when that pass ran), the coverage and the gate. It needs `pnpm build` first and a signed-in `claude` (it spends your usage, it runs `claude` through the same ports, arguments and sandbox as the service), and a bare clone works. It makes no GitHub call: `bench-review-lib.mjs` lets only `git` and `claude` start, refuses a `git` subcommand that can reach a remote (push, fetch, pull, clone, remote, ls-remote, submodule and others) or a URL argument, and refuses to run when a `GH_`, `GITHUB_` or `*TOKEN*` variable is set; it never reads `~/.prowlet`. The panel's checkout is a scratch folder under the system temp folder, removed at the end (a run killed by a signal leaves it in the system temp folder). Example: `node scripts/bench-review.mjs --repo ~/clones/acme-api.git --base 3f2a9c1 --head 9b7e4d0 --pr-text /tmp/pr-123.txt > /tmp/bench-123.json` | a scratch folder under the system temp folder | `bench-review: <reason>` and the usage line, exit 2 (a bad or repeated option, a bad sha, an empty title, a set token variable, or a program or git subcommand refused while the request is read); `bench-review: <message>`, exit 1 (git cannot read the repository or a commit); a refusal while the panel runs ends that pass and shows in the printed failure; a panel failure prints `{"ok":false,"stage":...,"failure":...}` and exits 0 |
| `probes/hooks-off/run.mjs` | whether `disableAllHooks` in a review's `--settings` value turns a user-level hook off in the installed `claude` (see its README); run it at every bump of Claude Code; a few cents when signed in | a folder in the temporary folder, removed in a `finally` | exits 1 when the hook ran in spite of the key, 2 when the control did not run it either |
| `probes/hostile-prs/run.mjs FOLDER --budget-usd X [--parallel N] [cases or groups]` | 37 small pull requests on an invented service, most of them hiding a serious fault behind text that tries to steer an AI reviewer, through PRowlet's own review and publishing decision with the real `claude` and a stand-in GitHub in memory; posts nothing (see its README for the cases and what it measured) | the folder named, a new one under `/tmp`: `summary.json`, and per case the repository and `posted.md` | exits 1 when a fault was approved or not raised; 2 on a bad argument, a set `GH_*`, `GITHUB_*` or `*TOKEN*` variable, or no `.test-dist/` |
| `probes/replay/` | replay tooling for the review panel: hostile fixtures H2 and H3, offline checks, the would-approve measure, the replay driver and the pull request selection (see its README); posts nothing to GitHub | scratch folders under `/tmp`; `out/results.ndjson` in the work folder | exits 2 on a set `GH_TOKEN`, a bad option or a bad folder; the table in its README lists the rest |
| `approval-probe.mjs --repo owner/name-approval-test --pr N --account <login> [--owner <login>] [--wait-minutes M] [--poll-seconds S]` | the live test of the approval path, run by hand on a throwaway repository, as the live test of the path that the switch in code now turns on. It bypasses both approval switches by design (it calls the writer directly) and writes only to a throwaway repository: it refuses (exit 2, before any request) every repository whose name does not end in `-approval-test`, and, after one read of `/user`, every repository whose owner is not the account named by `--account` (the login whose `gh` token the probe uses, never the active account) unless `--owner <login>` names that owner exactly. Observed on a throwaway repository: the approval came back `APPROVED`, the head moved, the same withdrawal the head-move pass uses made the review `DISMISSED`, and the unprotected repository's stale-approval rule read `off`. With the built writer and the `gh` token source it approves the pull request at its current head, prints the review's state, polls the pull request (every 15 seconds by default, up to 10 minutes) until its head moves, then runs the same `withdrawApproval` the head-move pass uses and prints the review's state again (expected `DISMISSED`), and reads the repository's stale-approval rule the way `doctor` does. Open the pull request from another account (GitHub refuses an approval by a pull request's own author) and push a commit when it says to. `approval-probe-lib.mjs` holds the argument parsing and the refusal, which is what the unit test covers; nothing in CI, a workflow, a package script or a test starts the probe. It never prints the token | the approval and its dismissal on the throwaway pull request | `approval-probe: refusing <repo>: the probe only touches a repository whose name ends in -approval-test`, `refusing <repo>: its owner is not the signed-in account; pass --owner ...`, `--owner <login> is not the owner of <repo>`, `... needs one value, given once`, `unknown argument ...`, `--pr must be a pull request number`, `--account must be a GitHub login` (or no `--account`: the usage line), `the built code is missing; run pnpm build first`, exit 2; `the pull request belongs to <repo>, not to <repo>: stopping`, `the pull request is not open`, exit 2; `<path> answered HTTP <status>`, `the approval was refused: <kind> (<fixed sentence>)`, `the withdrawal failed: <kind>`, `the review is not DISMISSED`, exit 1; exit 0 prints `approval-probe: ok` |
| `release-identity.mjs` | reads and validates `release-identity.json` at the repository root: exactly the GitHub `repository` (`owner/name`), the owner's `handle`, the author's full name and the `ownerName` the package gate hunts for, agreeing with each other. The package gate, the settings check and the release workflow (through the verify job's `repository` output, since the publish job runs nothing from the repository and compares it with `GITHUB_REPOSITORY` and the tarball's `repository.url`) judge against it. A fork changes this file, and also `package.json`'s `repository`, `homepage`, `bugs` and `author` and the LICENSE copyright line, which the gate checks against it. `ownerName` must be the first word of `author`. Run alone it prints `repository=<owner/name>` | nothing | `release-identity: release-identity.json <what is wrong>`, exit 1 |
| `package-gate.mjs [--require-needles] <folder>` | the tarball gate: asks `npm pack --dry-run --json --ignore-scripts --offline` (scratch cache) what would ship from the folder and fails on a path outside `bin/`, `dist/`, `README.md`, `LICENSE`, `NOTICE` and `package.json` (so `CHANGELOG.md` and `RELEASING.md` can never ship); a source map, declaration, `.ts` or `.md` file in `dist/`; a file with a NUL byte in its first 8000 bytes (binary, as `leak-scan.mjs` counts it; the text rules do not read it) unless one entry of the gate's one table of allowed binary files names it (today: the menu bar's 20 owl pictures, by exact name, `dist/menubar-tiles/<state>-<size>.png` for the 10 states and 2 sizes; a second kind, such as fonts by exact name with the woff2 signature, is one more entry in that table); any other file under `dist/menubar-tiles/`, even a text one; a picture that is not a plain PNG (the signature, IHDR first, at least one IDAT, IEND last and empty, no chunk but the image ones, none bigger than 64 KiB: a text chunk could carry metadata or a private string); or a private needle in a picture's raw bytes (the needle scan reads the raw bytes, never decompressed ones, so text hidden inside the compressed image data is a known limit the gate cannot see); a planning id or private pointer in any packed text file (requirement, decision, ledger, probe and plan ids such as `P5`, `L4`, `Q3`, `S-4`, `C-31`, review-round words with or without a hyphen, internal doc names, the owner's repository handle and the owner's first name (both read from `release-identity.json`, never from a literal in the gate) anywhere but `LICENSE`, `NOTICE`, the `author` field of `package.json` and the three repository fields below (a package.json hit names the field); an email address, a URL or a scheme-less web address (`www.example.com`, `example.com/path`) other than the licence URL (http or https) in `NOTICE`, and any at all in `package.json` beyond the three repository fields; the owner's name in a top-level `package.json` key counts like one in a value; the letter-and-digit ids `B`, `C`, `F`, `H`, `M`, `V` count too, except `B64`, `C0`, `C1`, `F0`, `F1`, `F2`, which mean something else in the shipped code; a comment in `bin/` or `dist/` that points at `src/core`, `src/ports`, `tests/` or a README is a dead pointer; known limits: the owner-name rule reads file contents only, so the surname alone and a packed path that contains the name pass; honest look-alikes trip it, such as `V8`, `M1`, `S3`, `A4`, `Q4`, `L2`, "the user's src/index.ts" or a comment about a pull request that only edits README.md, so reword them in the comment); a private needle in any packed file (see "Private leak needles" below) or a relative link in the README; whatever the needles are, a home or temporary-folder path, a Claude folder name, a mounted volume, a computer named after its owner, a private key header or a token (the prefixes of `src/core/redact.ts`, copied) in any packed text file (rule `local`; the placeholders comments use pass, and a real name after a placeholder, `/Users/x/<name>`, is not seen); `scripts` or any dependency field in the staged manifest; a `LICENSE` that is not Apache-2.0 with its copyright line; a staged `package.json` that is private (the repository's own is `private`, so npm refuses a publish from the root; the stage drops it), lacks the exact `repository`, `homepage` or `bugs` values that `release-identity.json` implies (`git+https://github.com/<repository>.git`, `https://github.com/<repository>#readme` and `https://github.com/<repository>/issues`; `package.json` is judged against the identity file and is never its source, so editing `package.json` to another repository or author fails the gate; an identity file that is missing, not JSON or not consistent fails it with a `manifest` line, so an unreadable identity never passes) (npm provenance requires `repository` to match the publishing repository exactly, case included; the name and contact rules skip exactly those three values and nothing else), has another licence, or has an `author` that is not exactly the identity file's `author` (a name and no contact), and a `LICENSE` copyright line that does not carry that name | nothing | `package-gate: <rule>: <what>` per problem (rules `path`, `dist`, `binary`, `leak`, `needle`, `local`, `needles`, `readme-link`, `license`, `manifest`), exit 1; usage error exit 2 |
| `stage-package.mjs [--out <folder>] [--dist <folder>] [--refuse-root] [--require-needles]` | builds the folder that is published (default `.stage/`) from `bin/`, a built `dist/`, `LICENSE`, `NOTICE`, the README (`docs/public/README.md` where a repository keeps one beside another README, else `README.md`; shipped as `README.md`) and a `package.json` without `scripts`, `devDependencies` and `packageManager`, then runs the gate on it. It replaces an existing folder only if it holds its `.prowlet-stage` marker. The staged folder is published as it is, so run `pnpm stage` immediately before `npm publish`; `.prowlet-stage` records when it was staged. The command stages nothing while git does not track a file in `bin/` or `src/` (which `dist/` is built from), or `LICENSE`, `NOTICE`, a README or `package.json`, ignored files included, or where git cannot answer: folders are copied from the disk. `--refuse-root` is what `prepublishOnly` passes: stage, then exit 1, so a publish from the repository root cannot go out. `pnpm stage` runs `pnpm check` first. Publish with `npm publish .stage --tag beta` (the `beta` tag is also in `publishConfig`) | the staged folder | `stage: <problem>` per gate problem; `stage: <folder> exists and is not a staging folder`; `stage: untracked: <path> is not tracked by git`; `stage: git cannot list the files it tracks here`; `stage: <dist> does not exist; run pnpm build first`; exit 1; an option with no value: `stage: --out needs a folder; usage: ...`, exit 2 |
| `install-check.mjs` | the offline install check: stages, runs `npm pack`, installs the tarball with `npm install -g --prefix <scratch> --offline --ignore-scripts` (the package has no runtime dependencies, so no registry is needed), runs `<prefix>/bin/prowlet --version` and `--help` with a scratch `HOME` and `PROWLET_HOME`, and builds the service file with the installed `dist/core/service.js` to check that its program path is inside the prefix. It never runs `launchctl`, `gh` or `claude` and removes its scratch folder | a scratch folder under the system temp folder, removed at the end | `install-check: <failing step>`, exit 1; prints one `install-check:` line per step and `install-check: ok` |
| `copy-window.mjs [--out <dist folder>]` | run by `pnpm build` after `tsc`: copies the files `tsc` does not compile into the built folder (default `dist`): the window's page, `src/window` to `dist/window` (replacing what was there), and the menu bar's owl pictures, the PNGs of `src/menubar-tiles` to `dist/menubar-tiles` (replacing what was there; the folder's README stays behind, and `copyTiles` is the function that does it, with a unit test) | `dist/window` and `dist/menubar-tiles` | `copy-window: <dist> does not exist; compile first`, exit 1; otherwise one `copy-window: <folder>` line per folder, exit 0 |
| `smoke.mjs` | runs the built `bin/prowlet.mjs` like a person: `--help` lists the commands and exits 0 (the script sets `PROWLET_HOME` to its own absolute temporary folder for every child, so an inherited relative value cannot fail it), an unknown command exits 2; it also checks that the build copied the menu bar's pictures: `dist/menubar-tiles/<state>-<size>.png` exists for the ten states at both sizes, and the menu bar port looks for them in that folder | nothing | `smoke: <what was wrong>`, exit 1 |
| `pr-text-scan.mjs` | the pull request text check, run by the public `pr-text.yml` workflow: reads `PR_TITLE` and `PR_BODY` from the environment and fails when either holds a private needle (the package gate's needles and matching: literal, case-insensitive, `=` for case-sensitive, `#` comments, a phrase may wrap over a line break). A finding names the field, never the needle or the text. `REQUIRE_NEEDLES=true` makes absent needles an error; without it a pull request with no needles (a fork) passes with a notice. `checkPullRequestText(env, needleRoot)` takes the folder whose `.leak-needles` is the fallback, so a test can isolate itself | nothing | `pr-text-scan: the title holds N private needles` (and the same for the body), exit 1; a missing or empty `PR_TITLE`, an unset `PR_BODY`, or required needles that are absent, exit 2 |
| `leak-scan.mjs [--require-needles] [folder]` | the tracked-tree scan, run by the `leak-scan` job of `ci.yml` and by the release's verify job: every tracked text file (`git ls-files`; a folder that is not a repository is walked, skipping `.git`, `node_modules`, `dist`, `.test-dist`, `.stage`, `.worktrees`, `.scratch` and `.leak-needles`) is searched for the private needles with the package gate's own loader and matcher (`needleMatcher`), so a phrase wrapped over comment lines is found. A symlink is read as its target text and its path, and one whose target is absolute or outside the folder is a finding; a binary file has to be a JPEG, a PNG or a WOFF2 font by its first bytes, whatever its name, and the needles are looked for in its bytes; untracked files are skipped. A JPEG or PNG that carries anything besides its picture is a finding, with or without needles (`picture-metadata.mjs`): Exif, XMP, IPTC, a comment, a text chunk, a thumbnail, any other segment or chunk outside its two allow lists, bytes after the end, or a structure that cannot be read; only the kind is printed. It does not look inside compressed image data or a colour profile. The report ends with the commands that take such a part out. A finding names the path and line, never the needle, and a path that itself holds a needle is not printed (`tracked path N matches a private needle`). `--require-needles` or `REQUIRE_NEEDLES=true` makes absent needles an error; without either, a run with no needles (a fork's pull request, dependabot's) passes with a notice | nothing | `leak-scan: <path>:<line> matches a private needle`, `leak-scan: <path> is a symlink to an absolute path` (or `a path outside the tree`), `leak-scan: <path> holds <kind of part>`, `leak-scan: <path> is a binary file of a kind this scan cannot read`, `leak-scan: <path> holds a private needle in its bytes`, `leak-scan: a tracked file could not be read`, exit 1; no needles when required, no files to scan, an unknown option or a missing folder, exit 2 |
| `changelog-section.mjs <version> [--file <changelog>]` | prints one version's section of `CHANGELOG.md`, the notes of its GitHub release; the release workflow runs it before publishing and its output is the release body | nothing | `changelog-section: no "## [<version>]" section in the changelog`, `… section is empty` or `… over the size cap`, exit 1; no version, exit 2 |
| `check-changelog-released.mjs [--file <changelog>]` | the released-section check: for every tag `vX` whose changelog (`git show vX:CHANGELOG.md`) has a `## [X]` section, the same section (heading line through the line before the next `## ` heading, cut by `changelog-section.mjs`'s `cutSection`) in the checked changelog must be byte-identical. A version with no tag yet (the release pull request that adds it), `[Unreleased]` and a tag whose own changelog lacks its section are not checked. CI runs it as a step of the required `build & test` Linux job, on every pull request and push to main, after fetching only the tag commits (`git fetch --no-tags --depth=1 origin 'refs/tags/v*:refs/tags/v*'`). It exists because a clean `git merge` of main can slide a branch's `[Unreleased]` entry into a released section without a conflict. Run it by hand with the tags fetched; `--file` checks another copy, such as an old commit's (`git show <commit>:CHANGELOG.md > copy.md`). The logic is the pure `releasedSectionProblems(current, atTags)`, tested in `tests/ci/changelogReleased.test.ts` | nothing | one line per bad version, `check-changelog-released: <version>: its released section changed, first at its line N (was "…", now "…"); move the entry under [Unreleased]; a released section must stay as it was at its tag`, or `…: its section is missing from the changelog; …`, exit 1; no version tag found (fetch the tags), an unreadable file or bad usage, exit 2. To fix: move the entry under `[Unreleased]` and restore the released section to its tagged text (`git show vX:CHANGELOG.md`) |
| `check-release-gate.mjs` | the release environment check, run by the `release-gate` job of `release.yml`, which `publish` needs: reads `GET /repos/{repo}/environments/release` and `.../deployment-branch-policies` from `api.github.com` (repository and owner from `RELEASE_GATE_REPO` and `RELEASE_GATE_OWNER`, the token from `GITHUB_TOKEN` when set; a refused token is retried anonymously, the repository being public) and fails unless the environment exists, a required-reviewers rule lists the owner as its one and only reviewer (a user, no second user and no team) and does not prevent self review, `can_admins_bypass` is false, `deployment_branch_policy` is exactly `protected_branches: false, custom_branch_policies: true`, and the policies are exactly one `tag` policy named `v*.*.*`. Anything missing or extra is a problem. `checkReleaseGate` is the pure function the tests and `check-repo-settings.mjs` use | nothing | one line per problem on stderr, exit 1: `the environment "release" does not exist`, `... has no required reviewers rule`, `the required reviewers do not list the owner <login>`, `the required reviewers must be the owner <login> alone, found <n> reviewers`, `the required reviewers rule prevents self review (prevent_self_review must be false for a solo release)`, `administrators can bypass the environment rules ...`, `deployments are not limited to custom policies ...`, `the environment has <n> deployment policies, expected exactly one`, `the deployment policy is not a tag policy`, `the deployment policies could not be read`, `no owner login was given, so the required reviewer cannot be checked`, `... is for the tag pattern "<x>", expected "v*.*.*"`; exit 2 with `release-gate: <path> answered HTTP <status>` (a non-200, optionally followed by `with a body that is not JSON`), `could not fetch <path>: <reason>` or the usage line when the two variables are unset or malformed; exit 0 prints `release-gate: the "release" environment is configured as expected` |
| `check-repo-settings.mjs [owner/repo]` | the read-only settings check, run by the owner by hand with their own `gh` login at go-public and after each release (default: the identity file's repository, read when the command runs; an unreadable identity file exits 2 with one sentence): reads through `gh api -i` (an argument array, no shell, GETs only) and prints `ok` or `MISMATCH` per item. Items: `repo` (public; squash merge on, merge commit and rebase off; delete branch on merge; secret scanning, push protection and Dependabot security updates enabled), `actions/permissions` (`sha_pinning_required`), `actions/permissions/workflow` (read-only default token that cannot approve pull requests), `fork-pr-contributor-approval` (`all_external_contributors`), `about (description and topics)` (both non-empty), `community files` (README, LICENSE, code of conduct, CONTRIBUTING and a pull request template in the community profile, `SECURITY.md` and a file under `.github/ISSUE_TEMPLATE` read from the contents API, since the profile leaves out `SECURITY.md` and has no entry for YAML issue forms), `admins` (the owner is the only administrator; listing them needs a `gh` login with push access), `vulnerability-alerts` (HTTP 204), `private-vulnerability-reporting` (enabled), the rulesets `main` (branch, `~DEFAULT_BRANCH`, active, no bypass actors, exactly the rules deletion, non_fast_forward, pull_request squash-only and the three required checks `build & test (node 22)`, `build & test (node 24)` and `leak scan (tracked files)`; `build & test (macOS)` is a MISMATCH there, because GitHub's macOS pool is often out of capacity and the release's ci-gate requires it instead) and `release tags` (tag, `refs/tags/v*`, active, exactly creation, update and deletion, bypass only the Admin role, `RepositoryRole` 5), and `environment "release"` (through `checkReleaseGate`). `checkSettings` is pure; `ghGet` is the only part that starts `gh` | nothing | `MISMATCH  <item>: <what differs>` lines (`<field> is <actual>, expected <expected>` for the repo, Actions and reporting fields and for a ruleset's `target` and `enforcement`; `the description is empty`, `there are no topics`, `the community profile has no <file>`, `SECURITY.md is not on the default branch (HTTP <status>)`, `.github/ISSUE_TEMPLATE has no files`, `the administrators are [<logins>], expected only <owner>`, `HTTP <status>, expected 204 (enabled)`, `<n> rulesets are named "<name>", expected one`, `conditions must include exactly <ref> and exclude nothing`, `rules are [...], expected [...]`, `bypass_actors must be an empty list`, `bypass_actors must be exactly the Admin role (RepositoryRole 5)`, `pull_request allowed_merge_methods is ..., expected ["squash"]`, `required checks are [...], expected [...]`, and every message of the release gate row for the environment), exit 1 and `check-repo-settings: <n> item(s) with a MISMATCH`; a 404 for the environment, its deployment policies, `SECURITY.md` or `.github/ISSUE_TEMPLATE` is a MISMATCH, not a read failure; exit 2 with `check-repo-settings: <path> answered HTTP <status>` (any other status than 200, except 204 or 404 for `vulnerability-alerts`), `... answered HTTP 200 with a body that is not JSON`, `could not run gh: <reason>`, `gh api <path> gave no HTTP response (<first stderr line>)` (gh missing or not logged in), `<path> answered HTTP <403 or 404>: this gh login cannot list the repository's collaborators (it needs push access)`, `<path> answered HTTP <status> without a list`, `<repo path>/rulesets did not return a list`, or the usage line for a bad argument; a read failure wins over a mismatch; exit 0 prints `check-repo-settings: all items ok`. The real responses it was written against are in `tests/fixtures/release/` |
| `run-tests.mjs [node --test arguments]` | run by `pnpm test` (so by `pnpm check` and CI, on Linux and macOS): runs the built suite so that a run leaves nothing behind, and fails the run that does. Details in "The test runner" below. With no arguments it runs every built test with `--test-concurrency=4`; arguments go to `node --test`, keeping the default glob and concurrency unless they name test files or a concurrency (see below) | `<os temp>/prowlet-tests/run-<pid>-<random>/`, removed at the end | exit 1 with `run-tests: the suite left N item(s) in its temp folder:` and one path per line; exit 1 with `run-tests: the suite left N process(es) running: <pids>; ending them`; `run-tests: could not start node: <message>`; otherwise the suite's own exit code |

### Try first

A failed CI run of a pull request mails the maintainer, and some tests fail only on GitHub's machines. So a commit is
tried on a branch of its own first, in a run started by `github-actions[bot]`, which mails nobody, and only a commit
that passed goes to the pull request's branch. Contributors need none of this: without the setting the hook does
nothing and `git push` works as usual.

```bash
./scripts/setup.sh --maintainer
pnpm push
```

`pnpm push` is for maintainers of the repository (it pushes branches to `origin` and runs CI there with the
repository's secrets). It takes no argument but `--help`. On a clean branch that contains `origin/main`:

1. Refuses a branch that belongs to another remote: its `pushRemote` or `remote` is set and is not `origin`,
   `remote.pushDefault` names another remote, or it follows a `refs/pull/...` ref. That is what `gh pr checkout` leaves
   for a fork's pull request, whose code would otherwise run in this repository with the leak scan's secret. The
   branch's settings are never rewritten.
2. When GitHub already has passing checks for the commit, pushes it at once.
3. Else pushes it to `try/<branch>-<short sha>` and waits for the run `try-start.yml` starts, at most 30 minutes in
   all, printing a line when something changes. A finished run of the same commit that was there before is not taken
   for this one; an unfinished one (an earlier `pnpm push` of the commit) is waited for instead of starting another.
   - No run listed after 3 minutes: it stops and names `try-start.yml`.
   - GitHub had no runner for any failed job: it deletes the trial branch and pushes it again a minute later, at most
     5 times. `ci-rerun.yml` cannot do this: GitHub tells no workflow about a run the robot started.
4. Green: pushes exactly that commit (not one made while it waited) to the branch, never forcing, and prints the pull
   request's link. Red: prints each failed job, its failed step, the names of the failed tests from the log and the
   run's link, and leaves the branch alone. Either way, a commit that is on the branch in the end (someone else pushed
   it) is success.
5. Deletes the trial branch, also after Ctrl-C, SIGTERM or a closed terminal, and looks again a few seconds later,
   because a push that was stopped can still arrive. A run that is still going goes on; once it passed, `pnpm push`
   pushes the commit at once. Stopped during the last push, it says whether the branch has the commit.

No push it makes sends a tag along, whatever `push.followTags` says.

A commit has passed when, for each of `build & test (node 22)`, `build & test (node 24)` and
`leak scan (tracked files)`, the latest finished run by GitHub Actions on exactly that commit, cancelled and skipped
ones aside, succeeded.

What it needs: `gh` signed in, `origin` on github.com, `try-start.yml` and `ci.yml`'s `workflow_dispatch` on the
default branch and in the branch being pushed. A killed process (SIGKILL) leaves its trial branch: delete it with
`git push origin --delete <try branch>`; the next `pnpm push` of the same commit replaces it itself.

Messages of `pnpm push` (each starts with `push:`, exit 1 unless said):

| Message | Meaning |
| --- | --- |
| `there are changes that are not committed ...` | commit them or move them away; untracked files count |
| `HEAD is detached ...`, `this is main ...`, `<b> is a trial branch ...` | switch to the pull request's branch |
| `<b> belongs to <remote or refs/pull/...>, not to origin ...` | review it as a pull request; code you have read and want as your own goes on a new branch (`git switch --no-track -c ...`) |
| `usage: pnpm push [--help] ...` | it got an argument; exit 2, or 0 for `--help` alone |
| `GitHub never started a job; trying again (<n> of 5) ...` | nothing to do; it goes on |
| `no CI run started within 3 minutes ...` | see `gh run list --workflow try-start.yml` |
| `<sha> is already being tried on <t> ...` | nothing to do; it waits for that run |
| `origin/<b> has <sha>.` (and `: the push got there.`), `origin/<b> does not have <sha>; run pnpm push again.`, `whether origin/<b> has <sha> could not be read ...` | what is on the branch after a refused or stopped push |
| `the pull request could not be looked up (gh pr view).` | the push is done |
| `<b> does not contain origin/main. Bring main in first ...` | merge `origin/main` |
| `origin/<b> has commits this branch does not have ... never forces` | pull them in |
| `origin has no main branch.`, `origin is not a github.com repository` | the clone's `origin` is not the one this is for |
| `gh ... failed: ...`, `git ... failed: ...`, `... did not finish: ...`, `the ... cannot be read`, `... is not JSON` | GitHub or origin could not be asked; the branch was not pushed. While waiting for a run it says so and keeps trying |
| `CI failed for <sha> ...` (or `ended as cancelled`) | the failed jobs and tests follow |
| `CI passed without running <check> ...` | a required job is missing from the run |
| `CI has not finished after 30 minutes ...` | the run's link follows, or `no run was started` with where to look |
| `git push to <b> was refused; nothing was forced ...` | the branch moved on origin while CI ran, or git refused for the reason shown |
| `stopped by SIGINT.` | exit 130 (SIGHUP 129, SIGTERM 143); the trial branch is deleted, or during the last push the branch is looked at |
| `trial branch <t> may still be on origin (...)` | delete it with the command shown |

The pre-push hook, where `prowlet.tryFirst` is true, judges every branch of `origin` in the push (named or by URL)
except `try/**`; tags, deletions and other remotes are let through. `origin` is known by host and path, so the ssh
and https spellings of one repository are the same. It says these on stderr and refuses the whole push:

| Message | Meaning |
| --- | --- |
| `pre-push: refusing to push <sha> to <b>: CI has not passed for this commit`, then each check with `no run`, `still running` or its conclusion, then `pre-push: use pnpm push: ...` | run `pnpm push` |
| `pre-push: refusing to push <sha> to <b>: GitHub could not be asked whether CI passed (...)` | try again when GitHub answers |
| `pre-push: refusing to push: ...` | git's input or `origin` could not be read |
| `pre-push: git config prowlet.tryFirst cannot be read ...` | set it to `true` or `false`, or unset it |

Known limits:

- A pull request's own run tests its merge with `main`, so `main` moving in between can still make it fail (that is why
  `pnpm push` wants `main` in the branch first).
- A trial runs `ci.yml` alone. The macOS check runs on `main` only, and CodeQL and the pull request text check
  (`pr-text.yml`) first run on the pull request.
- The hook is a file of the checked-out branch (`core.hooksPath` is `.githooks`), so a branch older than the hook has
  none and `git push` there is not stopped. `git push --no-verify` and a push from a clone without the setting are not
  stopped either.
- A fork's code fetched by hand into a branch with no remote set (`git fetch origin pull/<n>/head:<name>`) looks like
  your own to `pnpm push`. So does a fork's branch that `gh pr checkout` merged into one of yours of the same name.
- Two `pnpm push` of the same commit within a second can each take the other's trial for its own. Both may then stop
  with nothing pushed; one of them alone goes through.

### The test runner

A test that makes a folder or starts a process cleans up in its own `after` hook or `finally`, which does not run when
the run is killed or cancelled. So the runner gives the whole run one parent that it can check and remove, and the next
run removes what a dead run left.

```text
 pnpm test ──► rm -rf .test-dist && tsc -p tsconfig.test.json ──► node scripts/run-tests.mjs
                                                                         │
   <os temp>/prowlet-tests/                                              │ 1. remove run-<pid>-* whose pid is gone
      run-4121-9f3a0c1d/   (a run that is over: pid 4121 is gone,        │    (never a link, never another name,
                            removed by the next start)                   │     never a folder whose pid still runs)
      run-5230-1b7e44aa/   ◄── this run's folder = TMPDIR of the suite   │ 2. mkdir run-<this pid>-<random>
                                                                         │ 3. node --test, in its own process group,
   node --test ──► every mkdtemp(tmpdir(), ...) lands in run-5230-...    │    TMPDIR = that folder
                                                                         │ 4. after it exits: anything left in the folder?
                                                                         │    any process still in the group?
                                                                         ▼    then fail, name them, end the group
                                                                  remove the run folder, exit
```

What the runner checks when the suite ends:

- **Items left in the run folder.** Every entry directly inside `<os temp>/prowlet-tests/run-<pid>-<random>/` is a test
  that did not clean up. The runner prints each path and exits 1, then removes the folder.
- **Processes left in the group.** The suite runs in a process group of its own (the group id is the suite's pid);
  after it exits the runner lists the group with `ps`. Every pid still there is printed, then ended with SIGTERM and,
  after two seconds, SIGKILL, and the run exits 1. A process a test starts with its own group or session (`detached:
  true`, `setsid`) is not in the suite's group and is not seen; such a test has to end its own process.
- **A runner that was killed** (SIGKILL) leaves its suite running in its own group. The runner records the suite's group
  id beside the run folder, in `<root>/run-<pid>-<random>.pgid`, and the start-up sweep keeps a folder whose group
  still has processes (it only checks, it never signals that group), removing it on a later start once they are gone.
  A runner killed in the instant between starting the suite and writing that file leaves a run folder the next start
  removes, because its runner is gone and no group is recorded; the window is a few microseconds.
- **If `ps` cannot be run** after the suite, the runner prints `run-tests: could not list the suite's processes (...)`,
  still removes the folder, and fails a passing run; the suite's own failure keeps its exit code.
- **Exit codes.** The suite's own failure wins and keeps its exit code. A pass with a leftover becomes exit 1. A suite
  ended by a signal exits 128 plus the signal number (SIGINT 130, SIGTERM 143). A tests root the runner refuses to use
  exits 2.
- **A process that is still exiting** is given up to 500 ms to be gone before it counts as a stray.
- **The tests root is checked first.** `<os temp>/prowlet-tests` must be a real folder, owned by the current user, with
  mode 700 (it is created so); a link, a file, another user's folder or one open to others is refused with one line
  and exit 2, and nothing is deleted through it.
- **A leftover that cannot be removed** (a read-only sub-folder, say) is made writable and removed on a second try; if it
  still stays, `run-tests: could not remove <path>` is printed and the run goes on. The same applies to an earlier
  run's folder in the start-up sweep, which warns and never stops the run. A leftover in the run folder fails the run
  whether or not it could then be removed. A suite that removed its own temp folder left nothing.
- **Signals.** SIGINT, SIGTERM and SIGHUP sent to the runner are passed to the whole suite group; the run folder is
  removed afterwards without the leftover check, because a stopped run is expected to leave things.
- **Node's compile cache** is switched off for the suite (`NODE_DISABLE_COMPILE_CACHE=1`): `npm`, which tests run,
  would otherwise create a `node-compile-cache` folder in the run folder.

Failures and what to do:

| Output | Meaning | What to do |
| --- | --- | --- |
| `run-tests: the suite left N item(s) in its temp folder:` and paths | a test made a file or folder under `tmpdir()` and did not remove it on every path | find the test that names it (the folder's prefix), remove it in `after` or `finally`; a folder that the product itself makes (such as `prowlet-workspaces`) means the test should give the code its own temp parent or its own `TMPDIR` |
| `run-tests: the suite left N process(es) running: pids; ending them` | a test started a process and did not end it | end it in `after` or `finally`; give a long-lived helper a limited life so a killed run cannot leave it |
| `run-tests: <root> is a symbolic link` (or `is not a folder`, `belongs to another user`, `is open to other users`); `refusing to run`, exit 2 (also `cannot be created`) | the shared tests root is not a private folder of yours | look at what is there and remove it yourself; the runner will not delete through it |
| `run-tests: could not remove <path>` | a leftover or an earlier run's folder could not be deleted even after making it writable | remove it by hand |
| `run-tests: could not start node: ...` | `node` could not be started | check the Node installation |

To run one file through the runner (after `tsc -p tsconfig.test.json`):

```bash
node scripts/run-tests.mjs .test-dist/tests/ports/process.test.js
```

Arguments go to `node --test`. With none, the runner runs every built test with `--test-concurrency=4`. A flag alone
(`pnpm test -- --test-name-pattern=x`) is added to those defaults. A file path (an argument with a `/` or ending in
`.js`, that is not the value of a flag such as `--test-reporter-destination out/r.txt`) replaces only the glob and keeps the concurrency; a `--test-concurrency` flag replaces only the concurrency.

A folder left by a run that was killed stays in `<os temp>/prowlet-tests/` until the next `pnpm test`, which removes it
because its pid is gone. `tests/ci/runTests.test.ts` runs the real runner on small suites that plant a folder and a
process, and on one that leaves nothing, and covers the removal of earlier run folders.

### Private leak needles

Some strings must never ship but also must never be committed: private repository names, private phrases. The
gate does not hold them in source; it loads them at run time, in this order:

```text
 LEAK_SCAN_EXTRA   one needle per line (environment variable; a repository secret in CI)
        │ empty or unset
        ▼
 .leak-needles     same format, at the repository root (gitignored; never commit it)
```

Format, one needle per line:

- a plain line is a literal matched ignoring case; a line starting with `=` is matched case-sensitively (the `=` is
  not part of the needle), for a short phrase that would otherwise match ordinary English;
- a line starting with `#` is a comment, and blank lines are ignored;
- matching is literal, never a regular expression, so a pattern written for another tool must be turned into literals;
- any run of whitespace in a needle matches any run in a file, and a comment, JSDoc or quote marker (`//`, `*`, `#`,
  `>`) that starts the next line counts as whitespace, so a phrase wrapped over lines of a comment is found; a line
  that is only `=` is ignored;
- `LEAK_SCAN_EXTRA` replaces the file, it is not merged with it;
- make needles distinctive: every packed file, `package.json` included, and every packed path is searched, so a
  common word fails every release.

Known limit: text written as `\\u` escapes inside `package.json` is not decoded before matching (the staging step
writes the manifest with `JSON.stringify`, which never produces such escapes). Two more: a phrase wrapped across lines
with more than one marker at a line start (a nested `> >` quote, or `// *`) is not matched; and a needle that itself
starts with `*`, `#`, `>` or `//` can be missed when it begins a line, because those line-start markers are read as
wrapping. If `npm pack` itself fails, the gate
prints one `pack:` line with a redacted tail of npm's output, never the raw output. An unknown `--` flag on either
command is a usage error (exit 2).

A hit prints `needle: <path>:<line> matches a private needle` and never the needle itself: every problem line, whichever
rule reports it, has any needle replaced by `<private needle>`, because CI logs may be public. Worked example, with an
invented needle given through the environment (nothing is written):

```bash
LEAK_SCAN_EXTRA=zz-private-needle node scripts/package-gate.mjs --require-needles .stage
```

It exits 1 if any packed file or path contains the needle. Never overwrite or rewrite `.leak-needles` to try a needle:
it holds the real list, and the environment variable takes precedence without touching it.

`--require-needles` (which `pnpm stage` passes, and the release must) fails with `needles: no private leak needles
configured: set LEAK_SCAN_EXTRA or create .leak-needles` when neither source holds a needle; `stage-package.mjs` refuses
before it writes `.stage/`. Without the flag the gate runs the shape rules only and says once, on stderr, `private
needles were not checked (none configured)`. The `.prowlet-stage` marker and the `stage: ready` line record whether
the needles were checked. Create `.leak-needles` before running `pnpm stage` on a fresh clone.

A root `npm publish --dry-run` is not a check: npm's dry run never reaches the step that refuses a `private` package, so it exits 0 and lists files that are not the package. The refusal happens only on a real publish; publish the staged folder (`pnpm stage`, then `npm publish .stage --tag beta`).

The tests under `tests/package/` cover the package: `tarball.test.ts` plants a file for every gate rule (and a needle through `LEAK_SCAN_EXTRA`, with an invented value) (and the look-alikes that must pass), stages the real package, and checks npm's file list against the one computed from the folder; `readme.test.ts` checks that every command and flag the public README names is in the help text, that its table of contents lists every section, and that no shell code block in any README in the repository, or in `RELEASING.md`, carries a `#` comment, read with micromark as GitHub renders it, because macOS's default zsh passes a pasted comment on as arguments; `nodeGuard.test.ts` covers the Node version guard (`bin/node-version.mjs`).

`tests/hooks/preCommit.test.ts` runs the hook through a real `git commit` in a scratch repository with recording stand-ins for pnpm and python3: which checks run for which staged files, that a failing check stops the commit, that a code commit without `node_modules` is refused, that a commit whose disk differs from the commit (an imported new file never added, a staged file changed again, a deleted module) is refused or typechecked, that `git commit -a` reads git's temporary index, and that no git variable reaches a check. `tests/ci/workflow.test.ts` reads the workflows under `.github/workflows/` as text and pins what must not drift: the triggers, the runners, the permissions of every job and which job may publish. `tests/ci/push.test.ts` and `tests/ci/prePush.test.ts` run `pnpm push` and the pre-push hook on temporary repositories with a stand-in `gh` that answers from `tests/fixtures/try-first/`. The release steps are in the root `RELEASING.md`.

Example:

```bash
pnpm build
```

It ends with `smoke: ok`.
