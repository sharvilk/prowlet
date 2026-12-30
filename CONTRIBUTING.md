# Contributing to PRowlet

How to build, test and change PRowlet. Read [`AGENTS.md`](AGENTS.md) too if an AI tool works on your change: it holds the
same rules in the form agents read.

- [A quiet beta](#a-quiet-beta)
- [Build and test](#build-and-test)
- [The commit hook](#the-commit-hook)
- [Commits, branches and pull requests](#commits-branches-and-pull-requests)
- [Rules a change must not weaken](#rules-a-change-must-not-weaken)
- [Releases](#releases)

Participation is governed by the [Code of Conduct](CODE_OF_CONDUCT.md). Issues and pull requests use the forms and
template in [`.github/`](.github/). Security reports go **privately**, through [`SECURITY.md`](SECURITY.md), never a
public issue.

## A quiet beta

PRowlet is a beta run by one person. Issues and pull requests are read, but **no support and no response time is
promised**, and a pull request may be closed without a detailed reason. For anything larger than a small fix, open an
issue first and say what you plan, so the work is not wasted.

## Build and test

You need macOS, Node 22.15 or newer, and pnpm (through corepack).

```bash
git clone https://github.com/sharvilk/prowlet.git
cd prowlet
pnpm install --frozen-lockfile --ignore-scripts
pnpm check
```

`pnpm check` is the whole gate, and CI runs it: `pnpm lint`, `pnpm format:check`, `pnpm typecheck`, `pnpm test` and
`pnpm build`. Every change must pass it. On a pull request CI runs it on Linux only, so run it on your Mac when you touch
the menu bar, launchd or anything else that is macOS alone. After the merge, once Linux passed, the `macOS`
workflow runs it on macOS too, and a release needs that check to pass on its commit. GitHub's macOS runners are often out
of capacity: then the workflow starts itself again, 12 tries at most (about 3 hours), until `main` moves on. It is started by
`github-actions[bot]`, so a failure of it is mailed to nobody: look at the commit. Tests use the Node test runner (`node:test`), live under `tests/` mirroring
`src/`, and are deterministic: a clock and a random source are passed in, never read from the machine.

`pnpm test` runs the suite through `scripts/run-tests.mjs`, which gives the run a temp folder of its own and fails the
run when a test leaves a folder or a process behind: a test cleans up after itself on every path, and the runner
names whatever it did not. It also removes the folders of earlier runs that were killed. To run one built file:
`node scripts/run-tests.mjs .test-dist/tests/ports/process.test.js` (after `pnpm exec tsc -p tsconfig.test.json`). How
it works is in [`scripts/README.md`](scripts/README.md). The replay tool tests (`tests/probes/hostile.test.ts` and the
command cases in `select.test.ts`) need `TMPDIR` to be outside your home folder, which is the default on macOS and
Linux; they skip themselves, saying so, when it is inside it.

`pnpm stage` builds the folder that would be published and runs the package gate on it. It needs the maintainer's
private leak needles, so it is for the maintainer; the rest of the gate does not.

How the code is organised is in [`src/README.md`](src/README.md), with a README beside each folder that explains how it
works. Update the README beside the code you change, in the same pull request.

## The commit hook

```bash
./scripts/setup.sh
```

This points git at `.githooks/`. Before each commit the hook runs prettier on the staged files, eslint with no
warnings allowed on the staged code, and the typecheck when code is staged, so a commit that passes the hook passes the
same checks in CI. It never installs anything, and it refuses a commit whose files on disk differ from what is staged,
because the tools would then judge something else. Never skip it with `--no-verify`.

Contributors need nothing for the pre-push hook: it does nothing unless a clone turns it on. The maintainer does, with
`./scripts/setup.sh --maintainer`, and pushes with `pnpm push` ([`scripts/README.md`](scripts/README.md)).

## Commits, branches and pull requests

- A change to how the window looks makes its pictures again (`pnpm window:pictures`, see
  [the flows' README](tests/window/flows/README.md#the-pictures-in-the-documents)) and commits them with it.
- A picture is a JPEG or a PNG with nothing in it but the picture. CI refuses one that says where, when or with what it
  was made, and names the command that takes it out.
- Commits follow [Conventional Commits](https://www.conventionalcommits.org/): `feat:`, `fix:`, `docs:`, `test:`,
  `refactor:`, `chore:`, with an optional scope, such as `fix(publisher): ...`.
- Branch off `main` with `feature/`, `fix/` or `chore/` and a short name for the change.
- Open the pull request in the shape of the template: what and why, how it was tested, the checklist. Use `see #123` to
  reference an issue without closing it.
- Pull requests are squash-merged. Add a line under `## [Unreleased]` in [`CHANGELOG.md`](CHANGELOG.md) for a change a
  user would notice, in user terms.
  Never edit a released version's section: CI fails a change that differs from that section at its tag (after a merge
  of main, check that your entry still sits under `[Unreleased]`).
- A change to how PRowlet decides to behave (what blocks an approval, what is reviewed or posted, a default) also changes
  [`HOW-IT-DECIDES.md`](HOW-IT-DECIDES.md), in the same pull request: what was decided, why, what it was measured on,
  and the setting.
- The title and description of a pull request are public and are scanned for private strings; keep both to the change.
- Never put a secret, a token or personal data in a commit, an issue or a pull request.

## Rules a change must not weaken

These are what PRowlet promises its users. A pull request that loosens one is declined, and each has tests that fail
when it is loosened:

- **Approval is switched on in code and opt-in for each repository; requesting changes is opt-in for each repository.** `APPROVAL_ENABLED` (in
  `src/core/approvalSwitch.ts`) is `true`, and that is not permission to approve anywhere: no approval is produced unless
  every gate holds, whatever a review's findings say. Turning it off again is a change of its own that the owner approves,
  and the owner's `prowlet approvals off` stops every approval at once. Every path stays gated:
  the repository's exact `approve = true` entry with `publish = "post"` and its pinned id, the owner's `prowlet approvals` switch, a clean review,
  the pull request's state, and the last look right before the write. The writer's calls are pinned: only
  `createChangesReview` can request changes, and only the publisher names it. A request for changes needs the same
  kind of key: the repository's own exact `request_changes = true` entry with `publish = "post"`, the owner's
  `prowlet request-changes` switch, a finding the verifier confirmed at the level set for its kind, and the last look
  right before the write, with the ledger row written before the call. Only `withdraw.ts` takes it back, and only a
  request PRowlet recorded.
- **It posts only where its owner says so.** A repository gets a posted Comment review only with `publish = "post"` in
  its `[repos]` entry; everywhere else, and for every reason that needs its owner, it leaves one private pending draft
  only its owner sees. It requests changes only where `request_changes = true` (see AGENTS.md). The GitHub writer makes its review calls and nothing else; the window's Post action submits the owner's own draft as a Comment, never an approval, and it is allowed on a repository left on `publish = "draft"` because it is the owner's own click.
- **The pre-trust scan runs first.** The text a pull request's author wrote (title, description, commit messages, added
  lines, file names, the repository's `REVIEW.md`) is scanned for hidden characters and for phrases aimed at an AI
  reviewer before the model's output is trusted. A hit sends the pull request to its owner with no draft, and a scan
  that fails counts as a hit, never as a pass.
- **A review cannot read the owner's home folders.** Every review runs with a deny rule for credential folders and a
  tripwire that fails a pass that opened a path outside its checkout.
- **No token reaches a file.** The service file and the logs never hold a token; the owner's token is read from `gh`
  when it is needed and not stored.
- **Zero runtime dependencies.** `package.json` has no `dependencies`. A change that adds one is declined: write the
  few lines instead, or use what Node ships. Dev dependencies are pinned to exact versions.
- **The core stays pure.** Code under `src/core/` does no I/O and reads no clock or random source; ESLint enforces it.
  What touches the machine lives in `src/ports/`.

## Releases

Only the maintainer publishes, from CI, with an npm provenance attestation. [`RELEASING.md`](RELEASING.md) is the
process.
