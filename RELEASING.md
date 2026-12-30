# Releasing PRowlet

How a version of the `prowlet` npm package goes out: a version tag starts the release workflow, CI builds and checks
the package, and you approve one deployment on GitHub. That approval is the release: CI then publishes the package
tokenless, with an npm provenance attestation, and creates the GitHub release. You never run `npm publish` or any other
npm command for a normal release. The pipeline is `.github/workflows/release.yml`; the one exception is the
[break-glass laptop publish](#break-glass-a-laptop-publish).

```text
 release PR (version + CHANGELOG section) ─► squash-merged, CI green on main
                                                      │
                          git tag v<version> <merge sha>, pushed
                                                      │
 ci-gate (checks: read)         the latest GitHub Actions run of each CI check on the commit passed, macOS included;
                                publish needs it
 release-gate (contents: read)  the `release` environment has the owner as its only required reviewer (self-review
                                allowed), no admin bypass,
                                one tag policy `v*.*.*` (scripts/check-release-gate.mjs); publish needs it
 verify   (contents: read)      tag = v + package.json version, commit is on main
          runs the repo's code  leak scan of every tracked file, pnpm check, then stage + package gate (needles required)
                                npm pack .stage ─► tarball + SHA256SUMS + NOTES.md ─► artifact (7 days)
                                                      │
 publish  (environment: release, YOU APPROVE on GitHub; id-token: write; NO checkout, NO install)
                                sha256 check, exact npm, tarball manifest check, registry says 404 for the version
                                npm publish <tarball> --provenance --access public --tag beta|latest
                                while `latest` is still a beta: npm dist-tag add prowlet@<version> latest
                                                      │
 github-release (contents: write)   GitHub release from the CHANGELOG section (pre-release for a beta)
                                                      the version is live and the release is public
```

## Table of contents

- [What ships](#what-ships)
- [Cutting a release](#cutting-a-release)
- [If something is wrong](#if-something-is-wrong)
- [What the pipeline checks](#what-the-pipeline-checks)
- [After publishing](#after-publishing)
- [One-time setup](#one-time-setup)
- [The private leak needles](#the-private-leak-needles)
- [Dist-tags](#dist-tags)
- [Break-glass: a laptop publish](#break-glass-a-laptop-publish)
- [Troubleshooting](#troubleshooting)

## What ships

`pnpm stage` builds `.stage/`, the staged package folder that is packed and published, from `bin/`, a fresh `dist/`, `LICENSE`, `NOTICE`, the
README and a `package.json` without its scripts and dev dependencies, then runs the package gate on it
(`scripts/package-gate.mjs`; see `scripts/README.md`). The repository's own `package.json` is `private`, so npm refuses
a publish from the root. `CHANGELOG.md` and this file stay out of the package: the GitHub release carries the changelog
section instead.

## Cutting a release

1. Branch off `main` as `chore/release-<version>`. Put the version in `package.json` (`0.1.0-beta.3`, then
   `0.1.0-beta.4`, and so on) and give `CHANGELOG.md` a heading `## [<version>] - <the day you tag>`, with the changes in
   user terms, moving anything from `## [Unreleased]` and leaving an empty `## [Unreleased]` above it. The release
   notes are that section: a tag with no section, or an empty one, publishes nothing.
2. Push the branch with `pnpm push` (see `scripts/README.md`), open the pull request, and squash-merge it once CI is
   green and it is approved.
3. Once CI on `main` is green for the merge commit, macOS included, tag that commit by its SHA, so a pull request that
   lands after it cannot take the tag, and push the tag (the pre-push hook lets tags through):

   ```bash
   git fetch origin
   git tag v0.1.0-beta.3 <sha of the merge commit>
   git push origin v0.1.0-beta.3
   ```

4. Open the run in the Actions tab and wait for **ci-gate**, **release-gate** and **verify** to go green. They need no approval. A
   red **ci-gate** names the CI check that is missing or not a success on the tagged commit. macOS is not a required
   check for merging a pull request, so it is here that a release insists on it. When macOS shows "The job was not
   acquired by Runner of type hosted", GitHub's macOS pool had no capacity. The `macOS` workflow starts itself again, 12
   tries at most (about 3 hours), and stops when `main` has moved on. After that, start it on the tag with
   `gh workflow run macos.yml --ref <tag>`; there it tries again the same way. Then re-run the failed **ci-gate** job. Never tag past a
   red macOS check. A red **release-gate** means the `release` environment is not configured as
   [One-time setup](#one-time-setup) describes: fix the settings, then re-run the failed job.
5. **publish** then waits on the `release` environment: open the run, choose **Review deployments**, tick `release`
   and approve. What you approve is a build that has already passed every check. **This is the release, and it cannot
   be taken back**: publish puts the version on npm, moves `latest` to it while `latest` is still a beta, and
   github-release creates the public GitHub release.
6. Check [After publishing](#after-publishing).

## If something is wrong

**Before you approve**, nothing has reached npm. To stop, choose **Review deployments** and reject, or cancel the run.
The tag stays: the `v*` tag ruleset forbids creating, updating or deleting a tag, so only the owner, through the Admin
bypass, can move or delete it. To release the same version from a fixed commit, delete the tag with the bypass (the
version was never published, so it is free) and tag the fixed commit; otherwise bump to the next prerelease, for
example `beta.3`.

**After you approve**, the version is public and its number is spent. npm lets you unpublish a version only within 72
hours, and never reuse its number. Usually the better fix is the next version, with
`npm deprecate prowlet@<version> "<why>"` on the bad one (your own npm login and second factor).

## What the pipeline checks

Each of these stops the run before anything reaches npm:

| Check | Where |
| --- | --- |
| The tag is `v` plus the version in `package.json`, and the tagged commit is on `main` | verify |
| Every tracked file is free of the private needles, and no tracked JPEG or PNG carries metadata (`scripts/leak-scan.mjs --require-needles`) | verify |
| Lint, format, typecheck, tests and build (`pnpm check`), then the package gate on `.stage/` with the needles required | verify, as the two halves of `pnpm stage`: `pnpm check` runs without the secret, only the staging gate has it |
| `CHANGELOG.md` has a non-empty section for the version | verify |
| The `release` environment has the owner as its only required reviewer, "Prevent self-review" off, no admin bypass, deployments limited to the one tag policy `v*.*.*` (a missing environment would let the job run unreviewed, and the approval is the only human step) | release-gate, which publish needs |
| The artifact holds exactly `prowlet-<version>.tgz`, `SHA256SUMS` (one line, naming that tarball) and `NOTES.md`, checked before any npm runs, and the tarball's SHA-256 equals the hash verify computed after scanning it, so what is published is what was scanned | publish |
| The tarball's own `package.json` is `prowlet`, not private, at the tag's version, with the repository URL of this repository | publish |
| The registry answers a clean 404 for that version (any other answer, a 5xx or a timeout included, stops the run) | publish |
| A version with a suffix (`-beta.3`) is published on `beta`, never with `--tag latest`; `latest` follows it only while `latest` is itself a beta | publish |

`verify` runs every dependency's code and can mint no publish identity. `release-gate` installs nothing and runs one
script that reads the environment's settings. `publish` can mint the identity and runs nothing from the repository: no
checkout, no install. `github-release` is the only job that can write repository contents, and it runs only for a
version that really published.

## After publishing

When the run is green:

1. Read the tags back: `npm view prowlet dist-tags`. A beta is on `beta`, and also on `latest` while there is no
   stable version. Registry replicas lag by minutes, so a version that is **not visible yet** is not a failure:
   `npm view prowlet@<version> version` answering 404 right after the run means wait and ask again, for up to about
   ten minutes. It is a failure only if it is still missing after that, or `npm view` shows the wrong tag. If the
   publish job warned that `latest` could not be moved, see [Troubleshooting](#troubleshooting).
2. Check the attestation: the version's page on npmjs.com shows the **Provenance** badge, linking to the workflow run.
   The badge can appear a little after the version does.
3. Check that the GitHub release exists, is marked a pre-release for a beta, and carries the changelog section.
4. Install from the registry into a scratch folder, the way a user would, and run it (retry after a minute if npm says
   the version is not found yet):

   ```bash
   P=$(mktemp -d) && npm i -g prowlet@beta --prefix "$P" && "$P/bin/prowlet" --version && rm -rf "$P"
   ```

   The version printed must be the one you published.
5. Run the settings check, with your own `gh` login (a fork changes `release-identity.json` to name its own repository, handle and author, and `package.json`'s `repository`, `homepage`, `bugs` and `author` and the LICENSE copyright line to match it): `node scripts/check-repo-settings.mjs`. Every line must say `ok`.

## One-time setup

Done once, by the owner, before the first CI release. Nothing here is stored in the repository.

**On npm** (the `prowlet` package, with two-factor authentication on the account, a passkey being best):

1. Add the trusted publisher, on npmjs.com: the package's **Settings**, **Trusted publishing**, **GitHub Actions**, with
   user `sharvilk`, repository `prowlet`, workflow `release.yml` and environment `release`, and under the allowed
   actions both **npm publish** and **npm dist-tag** (the second lets the workflow point `latest` at a beta while
   there is no stable version). The names must match exactly, case included. npm always allows **npm stage publish**
   as well; the workflow does not use it. To change the permissions later, use the publisher's **Edit** button; a
   different repository or workflow means deleting the publisher and adding it again.

   From the command line, `npm trust list prowlet` shows the publisher with its id and permissions, and
   `npm trust revoke prowlet --id=<trust-id>` removes one. `npm trust github ... --allow-publish` can add the
   publishing permission, but the dist-tag permission is set on the website.
2. Package settings, **Publishing access**: choose "Require two-factor authentication and disallow bypass 2fa tokens",
   so no token can publish the package. Trusted publishing keeps working: it uses the workflow's identity, not a token.

**On GitHub** (the `sharvilk/prowlet` repository):

1. Settings, Environments: create `release` and add the owner as the only required reviewer, with "Prevent self-review" off (a solo release could never be approved otherwise). Turn off "Allow administrators to
   bypass configured protection rules". Restrict deployments to selected branches and tags, with exactly one rule: the
   tag pattern `v*.*.*`. The release workflow's **release-gate** job refuses to let **publish** start unless this holds.
2. Settings, Secrets and variables, Actions: add the repository secret `LEAK_SCAN_EXTRA` (see below).
3. Settings, Rules (rulesets need the repository to be public), two rulesets and no other bypass:
   - `main`: target the default branch, enforcement active, no bypass actors. Rules: restrict deletions, block force
     pushes, require a pull request that allows squash merging only, and require the status checks `build & test (node 22)`,
     `build & test (node 24)` and `leak scan (tracked files)`. `build & test (macOS)` is not required: GitHub's macOS
     pool is often out of capacity, so the release's **ci-gate** job enforces it instead.
   - `release tags`: target tags matching `v*`, enforcement active. Rules: restrict creation, updates and deletions, so a
     published version's tag can neither be moved nor taken over. Bypass: the Admin role only.
4. Settings, General: description and topics filled in; allow squash merging only (turn off merge commits and rebase
   merging); automatically delete head branches. The owner is the only administrator.
5. Settings, Code security: private vulnerability reporting on, Dependabot alerts on, Dependabot security updates on,
   secret scanning and push protection on.
6. Settings, Actions, General: require actions to be pinned to a full commit SHA; workflow permissions read-only, with
   "Allow GitHub Actions to create and approve pull requests" off; require approval for all outside contributors.
7. The repository has a README, LICENSE, code of conduct, CONTRIBUTING, SECURITY.md, a pull request template and
   issue templates in `.github/ISSUE_TEMPLATE`.
8. Once the repository is public, and after each release, run `node scripts/check-repo-settings.mjs` with your own `gh`
   login. It reads (never writes) the settings above and prints `ok` or `MISMATCH` for each; fix every `MISMATCH` before
   going on.

## The private leak needles

Some strings must never ship but must never be committed either. `LEAK_SCAN_EXTRA` holds them, one per line, in the
format `scripts/README.md` describes (a plain line is a literal matched ignoring case, `=` matches case-sensitively, `#`
starts a comment). CI hands the same needles to three checks: the scan of every tracked file, the package gate on the
tarball, and the pull request title and body check. In a release the secret is required, and an empty or missing one
fails the run with `needles: no private leak needles configured`. A pull request from a fork gets no secret, so those
checks pass with a notice; the maintainer's own pull requests and every push to `main` require it.

To change the list, edit the secret; to try a needle locally, put it in the gitignored `.leak-needles` file (never print
or commit it).

## Dist-tags

A beta goes to the `beta` tag: the version has a suffix, the workflow derives the tag from it, and `publishConfig` names
`beta` as well. Until the first stable version, the publish job also points `latest` at each new beta, so a plain
`npm i -g prowlet` installs the newest beta, not an old one. Once a version without a suffix is published (it takes
`latest` itself, which is how the first real `0.1.0` will go out), a beta never moves `latest` again. The step does
not compare versions: re-running the release of an older beta would point `latest` back at it, which the release flow
(versions only go up, one tag each) never does on its own. If a move fails, the version is still published and the
step only warns.

## Break-glass: a laptop publish

Use this only when CI cannot publish (an outage of GitHub Actions or of trusted publishing) and a fix cannot wait. It
carries **no provenance attestation**, so that version cannot prove which commit built it; say so in the GitHub release.

1. In a fresh clone, never a working copy: folders are copied from the disk, with whatever files git does not know in
   them. Check out the commit to release, one on `main`:

   ```bash
   git clone https://github.com/sharvilk/prowlet.git prowlet-release && cd prowlet-release
   git checkout <sha of the commit>
   pnpm install --frozen-lockfile --ignore-scripts
   ```

   Then put the private needles in the clone's gitignored `.leak-needles` file, and stage:

   ```bash
   pnpm stage
   ```

   It must end with `stage: ready`.
2. Publish the staged package folder, right after `pnpm stage`, with your own npm login. npm asks for your second factor:

   ```bash
   npm publish .stage --tag beta
   ```

   Never publish from the repository root; `prepublishOnly` refuses it.
3. Tag the commit, create the GitHub release by hand from the changelog section (a pre-release for a beta), and read the
   tags back as in [After publishing](#after-publishing).

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| `the tag ... is not v<version>` | The tag and `package.json` disagree. The `v*` ruleset forbids deleting or moving a tag, so use the admin bypass to delete the unpublished tag, or bump the version and tag that. |
| `the tagged commit is not on main` | The tag was pushed on a branch. Tag the merge commit on `main`. |
| `package-gate: needles: no private leak needles configured` | The `LEAK_SCAN_EXTRA` secret is empty or missing. Set it (or, for a local `pnpm stage`, create the gitignored `.leak-needles`). |
| `leak-scan: <path>:<line> matches a private needle` | A tracked file holds a private string. Reword it; never loosen the scan. |
| `leak-scan: <path> holds <kind of part>` | A picture carries metadata or bytes that are not the picture. Take it out with the command in the scan's last line (`jpegtran -copy none` for a JPEG, `optipng -strip all` for a PNG) and commit that; saving the picture again on a Mac adds metadata. |
| `leak-scan: <path> is a binary file of a kind this scan cannot read` | The tree may hold text, JPEG, PNG and WOFF2 files. Convert the picture (`sips -s format png`, then strip it), or keep the file out. |
| `package-gate: leak: ...` | A planning id, a private pointer or the owner's name is in a file that would ship (the name is allowed only in `LICENSE`, `NOTICE` and the `author` field). Reword it; do not loosen the gate. |
| `changelog-section: no "## [<version>]" section` or `... is empty` | `CHANGELOG.md` has no notes for the version. Fix it through a pull request and tag again. |
| `the artifact is not exactly the tarball listed in SHA256SUMS` | The artifact was altered or has a stray file. Re-run the whole workflow. |
| `prowlet@<version> is already on the registry` | The version was published; bump it. |
| `could not reach the registry ...` | Anything but a clean 404 from `npm view`. Re-run when the registry answers. |
| The publish step fails with `E403` or an authentication error | The trusted publisher on npm is missing, does not allow **npm publish**, or does not match the workflow: check the user, repository, `release.yml` and `release` exactly ([One-time setup](#one-time-setup)). |
| `npm view prowlet` says 404 right after the run | Registry replica lag. Wait a few minutes and ask again. |
| `release-gate: ...` fails the **release-gate** job | The `release` environment lacks the owner as its only required reviewer, prevents self-review, allows admin bypass, or has a deployment policy other than the one tag `v*.*.*`. The message names the field; fix it in Settings, Environments, then re-run the job. `release-gate: ... answered HTTP ...` means the settings could not be read: re-run when GitHub answers. |
| The publish job warns `latest still points at ...` | The version is published on `beta`, but the trusted publisher does not allow **npm dist-tag**. Allow it ([One-time setup](#one-time-setup)), or move the tag yourself: `npm dist-tag add prowlet@<version> latest`. |
| `latest` is on an old version after a stable one shipped | Expected: once `latest` is a stable version, a beta never replaces it. Move it by hand only on purpose: `npm dist-tag add prowlet@<version> latest`. |
| `stage: untracked: <path> is not tracked by git` | A file in `bin/` or `src/`, or one copied as it is, is not part of the commit. Remove it, commit it, or stage from a fresh clone. |
| `stage: git cannot list the files it tracks here` | The folder is not a git clone (a downloaded source archive). Stage from a clone. |
| `stage: ... is not a staging folder` | `.stage/` holds something that is not a staged package folder; the script will not delete it. Move it or pass `--out`. |
| `npm error ... private` | You published from the repository root. Publish `.stage` instead. |
