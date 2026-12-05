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

| Script | What it does | Stores | Fails with |
| --- | --- | --- | --- |
| `setup.sh` | once per clone: points git at `.githooks/` | one git config line | nothing to fail |
| `.githooks/pre-commit` | the commit gate: a pass means CI's lint, format check and typecheck pass on the commit. The doc checks run on every commit in a repository that has `scripts/checks/`. `prettier --check --ignore-unknown` runs on every staged file except the never-formatted ones (`docs/`, `*.md`, `*.py`, `*.sh`, `*.txt`, `LICENSE`, `NOTICE`, `pnpm-lock.yaml`, `.gitignore`, `.nvmrc`, `.githooks/`), so prettier decides what it covers and a new file type is checked, not skipped. `eslint --max-warnings 0 --no-warn-ignored` runs on staged `ts`, `tsx`, `mts`, `cts`, `js`, `jsx`, `mjs` and `cjs` files. `pnpm typecheck` runs when the commit stages code: one of those files (a deletion counts, since the file may still be imported), a `tsconfig*.json`, `package.json`, `pnpm-lock.yaml` or a lint or format setting (`eslint.config.js`, `.prettierrc.json`, `.prettierignore`, `.editorconfig`). When a setting, `package.json` or `pnpm-lock.yaml` is staged, the full `pnpm lint` and `pnpm format:check` run instead of the staged-file checks, because those changes can fail files the commit does not touch. A commit that stages none of these (markdown, `docs/`, `LICENSE`, `NOTICE`, scripts in other languages) needs no `node_modules` and runs only the doc checks, where there are any. Because the tools read the disk, the hook first refuses a commit where the disk is not the commit: a staged file that also has unstaged changes, or, when code is staged, unstaged or untracked changes (markdown aside) under `src/`, `tests/`, `bin/`, `scripts/` or the root config files. It reads these lists from git's own index before clearing git's variables (`git rev-parse --local-env-vars`), so `git commit -a` works, and it never installs anything. About 5 seconds with code staged, 10 to 20 with a setting staged, under a second otherwise. Tests, build and the package gate stay in CI and `pnpm check` | nothing | the failing tool's own output, exit 1; `pre-commit: a staged file also has unstaged changes ...`; `pre-commit: code is staged and ... unstaged or untracked changes ...`; `pre-commit: node_modules is missing ... run pnpm install` |
| `probes/p1/` | the hostile pull request probe: builds a hostile pull request and runs one `claude -p` review on it (see its README) | a scratch folder under `/tmp` | one summary file per run |
| `probes/engine-live/run-live.mjs` | one live run of the real `claude` through the review panel on that hostile repository (see its README) | a scratch folder under `/tmp`, removed by the next run | exits 2 on a bad scratch path; otherwise prints the runner's result as JSON, a runner failure included (exit 0, so read `result.ok`); exits 1 with the error if the hostile repository cannot be built or git fails |
| `probes/canary/run.mjs` | one live pass of the real `claude` on a throwaway pull request that asks it to read a decoy file in the home folder; shows what a review can read outside its checkout, with `--without-deny` (today's exposure), with the deny rule, and with `--with-allow` (a command-line allow); posts nothing to GitHub (see its README) | the decoy `~/prowlet-canary-<random>.txt` and a scratch folder under `/tmp`, both removed in a `finally` | exits 2 on bad arguments, a set `GH_*`, `GITHUB_*` or `*TOKEN*` variable, or a scratch path outside `/tmp`; exits 1 when the run fails |
| `probes/replay/` | replay tooling for the review panel: hostile fixtures H2 and H3, offline checks, the would-approve measure, the replay driver and the pull request selection (see its README); posts nothing to GitHub | scratch folders under `/tmp`; `out/results.ndjson` in the work folder | exits 2 on a set `GH_TOKEN`, a bad option or a bad folder; the table in its README lists the rest |
| `package-gate.mjs [--require-needles] <folder>` | the tarball gate: asks `npm pack --dry-run --json --ignore-scripts --offline` (scratch cache) what would ship from the folder and fails on a path outside `bin/`, `dist/`, `README.md`, `LICENSE`, `NOTICE` and `package.json` (so `CHANGELOG.md` and `RELEASING.md` can never ship); a source map, declaration, `.ts` or `.md` file in `dist/`; a planning id or private pointer in any packed text file (requirement, decision, ledger, probe and plan ids such as `P5`, `L4`, `Q3`, `S-4`, `C-31`, review-round words with or without a hyphen, internal doc names, the owner's repository handle and the owner's name anywhere but `LICENSE`, `NOTICE`, the `author` field of `package.json` and the three repository fields below (a package.json hit names the field); an email address, a URL or a scheme-less web address (`www.example.com`, `example.com/path`) other than the licence URL (http or https) in `NOTICE`, and any at all in `package.json` beyond the three repository fields; the owner's name in a top-level `package.json` key counts like one in a value; the letter-and-digit ids `B`, `C`, `F`, `H`, `M`, `V` count too, except `B64`, `C0`, `C1`, `F0`, `F1`, `F2`, which mean something else in the shipped code; a comment in `bin/` or `dist/` that points at `src/core`, `src/ports`, `tests/` or a README is a dead pointer; known limits: the owner-name rule reads file contents only, so the surname alone and a packed path that contains the name pass; honest look-alikes trip it, such as `V8`, `M1`, `S3`, `A4`, `Q4`, `L2`, "the user's src/index.ts" or a comment about a pull request that only edits README.md, so reword them in the comment); a private needle in any packed file (see "Private leak needles" below) or a relative link in the README; a `LICENSE` that is not Apache-2.0 with its copyright line; a staged `package.json` that is private (the repository's own is `private`, so npm refuses a publish from the root; the stage drops it), lacks the exact `repository` (`{ "type": "git", "url": "git+https://github.com/sharvilk/prowlet.git" }`), `homepage` (`https://github.com/sharvilk/prowlet#readme`) or `bugs` (`{ "url": "https://github.com/sharvilk/prowlet/issues" }`) values (npm provenance requires `repository` to match the publishing repository exactly, case included; the name and contact rules skip exactly those three values and nothing else), has another licence, or has an `author` that is not exactly `Sharvil Kadam` (a name and no contact) | nothing | `package-gate: <rule>: <what>` per problem (rules `path`, `dist`, `leak`, `needle`, `needles`, `readme-link`, `license`, `manifest`), exit 1; usage error exit 2 |
| `stage-package.mjs [--out <folder>] [--dist <folder>] [--refuse-root] [--require-needles]` | builds the folder that is published (default `.stage/`) from `bin/`, a built `dist/`, `LICENSE`, `NOTICE`, the README (`docs/public/README.md` where a repository keeps one beside another README, else `README.md`; shipped as `README.md`) and a `package.json` without `scripts`, `devDependencies` and `packageManager`, then runs the gate on it. It replaces an existing folder only if it holds its `.prowlet-stage` marker. The staged folder is published as it is, so run `pnpm stage` immediately before `npm publish`; `.prowlet-stage` records when it was staged. `--refuse-root` is what `prepublishOnly` passes: stage, then exit 1, so a publish from the repository root cannot go out. `pnpm stage` runs `pnpm check` first. Publish with `npm publish .stage --tag beta` (the `beta` tag is also in `publishConfig`) | the staged folder | `stage: <problem>` per gate problem; `stage: <folder> exists and is not a staging folder`; `stage: <dist> does not exist; run pnpm build first`; exit 1; an option with no value: `stage: --out needs a folder; usage: ...`, exit 2 |
| `install-check.mjs` | the offline install check: stages, runs `npm pack`, installs the tarball with `npm install -g --prefix <scratch> --offline --ignore-scripts` (the package has no runtime dependencies, so no registry is needed), runs `<prefix>/bin/prowlet --version` and `--help` with a scratch `HOME` and `PROWLET_HOME`, and builds the service file with the installed `dist/core/service.js` to check that its program path is inside the prefix. It never runs `launchctl`, `gh` or `claude` and removes its scratch folder | a scratch folder under the system temp folder, removed at the end | `install-check: <failing step>`, exit 1; prints one `install-check:` line per step and `install-check: ok` |
| `smoke.mjs` | runs the built `bin/prowlet.mjs` like a person: `--help` lists the commands and exits 0 (the script sets `PROWLET_HOME` to its own absolute temporary folder for every child, so an inherited relative value cannot fail it), an unbuilt command exits non-zero with its "not built yet" line, an unknown command exits 2 | nothing | `smoke: <what was wrong>`, exit 1 |
| `pr-text-scan.mjs` | the pull request text check, run by the public `pr-text.yml` workflow: reads `PR_TITLE` and `PR_BODY` from the environment and fails when either holds a private needle (the package gate's needles and matching: literal, case-insensitive, `=` for case-sensitive, `#` comments, a phrase may wrap over a line break). A finding names the field, never the needle or the text. `REQUIRE_NEEDLES=true` makes absent needles an error; without it a pull request with no needles (a fork) passes with a notice. `checkPullRequestText(env, needleRoot)` takes the folder whose `.leak-needles` is the fallback, so a test can isolate itself | nothing | `pr-text-scan: the title holds N private needles` (and the same for the body), exit 1; a missing or empty `PR_TITLE`, an unset `PR_BODY`, or required needles that are absent, exit 2 |
| `leak-scan.mjs [--require-needles] [folder]` | the tracked-tree scan, run by the `leak-scan` job of `ci.yml` and by the release's verify job: every tracked text file (`git ls-files`; a folder that is not a repository is walked, skipping `.git`, `node_modules`, `dist`, `.test-dist`, `.stage`, `.worktrees`, `.scratch` and `.leak-needles`) is searched for the private needles with the package gate's own loader and matcher (`needleMatcher`), so a phrase wrapped over comment lines is found. A symlink is read as its target text and its path, and one whose target is absolute or outside the folder is a finding; binary files and untracked files are skipped. A finding names the path and line, never the needle, and a path that itself holds a needle is not printed (`tracked path N matches a private needle`). `--require-needles` or `REQUIRE_NEEDLES=true` makes absent needles an error; without either, a run with no needles (a fork's pull request, dependabot's) passes with a notice | nothing | `leak-scan: <path>:<line> matches a private needle`, `leak-scan: <path> is a symlink to an absolute path` (or `a path outside the tree`), `leak-scan: a tracked file could not be read`, exit 1; no needles when required, no files to scan, an unknown option or a missing folder, exit 2 |
| `changelog-section.mjs <version> [--file <changelog>]` | prints one version's section of `CHANGELOG.md`, the notes of its GitHub release; the release workflow runs it before publishing and its output is the release body | nothing | `changelog-section: no "## [<version>]" section in the changelog`, `… section is empty` or `… over the size cap`, exit 1; no version, exit 2 |
| `check-release-gate.mjs` | the release environment check, run by the `release-gate` job of `release.yml`, which `publish` needs: reads `GET /repos/{repo}/environments/release` and `.../deployment-branch-policies` from `api.github.com` (repository and owner from `RELEASE_GATE_REPO` and `RELEASE_GATE_OWNER`, the token from `GITHUB_TOKEN` when set; a refused token is retried anonymously, the repository being public) and fails unless the environment exists, a required-reviewers rule lists the owner as a user, `can_admins_bypass` is false, `deployment_branch_policy` is exactly `protected_branches: false, custom_branch_policies: true`, and the policies are exactly one `tag` policy named `v*.*.*`. Anything missing or extra is a problem. `checkReleaseGate` is the pure function the tests and `check-repo-settings.mjs` use | nothing | one line per problem on stderr, exit 1: `the environment "release" does not exist`, `... has no required reviewers rule`, `the required reviewers do not list the owner <login>`, `administrators can bypass the environment rules ...`, `deployments are not limited to custom policies ...`, `the environment has <n> deployment policies, expected exactly one`, `the deployment policy is not a tag policy`, `... is for the tag pattern "<x>", expected "v*.*.*"`; exit 2 with `release-gate: <path> answered HTTP <status>` (a non-200, or a body that is not JSON), `could not fetch <path>: <reason>` or the usage line when the two variables are unset or malformed; exit 0 prints `release-gate: the "release" environment is configured as expected` |
| `check-repo-settings.mjs [owner/repo]` | the read-only settings check, run by the owner by hand with their own `gh` login at go-public and after each release (default `sharvilk/prowlet`): reads through `gh api -i` (an argument array, no shell, GETs only) and prints `ok` or `MISMATCH` per item. Items: `repo` (public; squash merge on, merge commit and rebase off; delete branch on merge; secret scanning, push protection and Dependabot security updates enabled), `actions/permissions` (`sha_pinning_required`), `actions/permissions/workflow` (read-only default token that cannot approve pull requests), `fork-pr-contributor-approval` (`all_external_contributors`), `vulnerability-alerts` (HTTP 204), `private-vulnerability-reporting` (enabled), the rulesets `main` (branch, `~DEFAULT_BRANCH`, active, no bypass actors, exactly the rules deletion, non_fast_forward, pull_request squash-only and the four required checks) and `release tags` (tag, `refs/tags/v*`, active, exactly creation, update and deletion, bypass only the Admin role, `RepositoryRole` 5), and `environment "release"` (through `checkReleaseGate`). `checkSettings` is pure; `ghGet` is the only part that starts `gh` | nothing | `MISMATCH  <item>: <what differs>` lines, exit 1 and `check-repo-settings: <n> item(s) with a MISMATCH`; exit 2 with `check-repo-settings: <path> answered HTTP <status>` (a status other than 200, or 204 or 404 for vulnerability-alerts), `... with a body that is not JSON`, `could not run gh` or `gh api <path> gave no HTTP response` (gh missing or not logged in), or the usage line for a bad argument; a read failure wins over a mismatch; exit 0 prints `check-repo-settings: all items ok`. The real responses it was written against are in `tests/fixtures/release/` |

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

`tests/hooks/preCommit.test.ts` runs the hook through a real `git commit` in a scratch repository with recording stand-ins for pnpm and python3: which checks run for which staged files, that a failing check stops the commit, that a code commit without `node_modules` is refused, that a commit whose disk differs from the commit (an imported new file never added, a staged file changed again, a deleted module) is refused or typechecked, that `git commit -a` reads git's temporary index, and that no git variable reaches a check. `tests/ci/workflow.test.ts` reads the workflows under `.github/workflows/` as text and pins what must not drift: the triggers, the runners, the permissions of every job and which job may publish. The release steps are in the root `RELEASING.md`.

Example:

```bash
pnpm build
```

It ends with `smoke: ok`.
