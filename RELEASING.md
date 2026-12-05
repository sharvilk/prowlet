# Releasing PRowlet

How a version of the `prowlet` npm package goes out: CI builds it and stages it on npm tokenless, with an npm
provenance attestation; a human approves the run, then approves the staged version on npm, which is what makes it
live. You never run `npm publish` for a normal release. The pipeline is
`.github/workflows/release.yml`; the one exception is the
[break-glass laptop publish](#break-glass-a-laptop-publish).

Two different things are called "staged" here. **npm staging** is the registry feature: `npm stage publish` uploads a
version that is not live until its owner approves it, and that version is "the staged version". **The staged package
folder** is `.stage/`, built locally and in CI by `pnpm stage`, which is what gets packed.

```text
 release PR (version + CHANGELOG section) ─► squash-merged, CI green on main
                                                      │
                          git tag v<version> <merge sha>, pushed
                                                      │
 release-gate (contents: read)  the `release` environment has the owner as its only required reviewer (self-review
                                allowed), no admin bypass,
                                one tag policy `v*.*.*` (scripts/check-release-gate.mjs); publish needs it
 verify   (contents: read)      tag = v + package.json version, commit is on main
          runs the repo's code  leak scan of every tracked file, pnpm stage (check + package gate, needles required)
                                npm pack .stage ─► tarball + SHA256SUMS + NOTES.md ─► artifact (7 days)
                                                      │
 publish  (environment: release, you approve; id-token: write; NO checkout, NO install)
                                sha256 check, exact npm, tarball manifest check, registry says 404 for the version
                                npm stage publish <tarball> --provenance --access public --tag beta|latest
                                prints the tarball's sha256; the version is in npm staging, NOT live
                                                      │
 github-release (contents: write)   DRAFT GitHub release from the CHANGELOG section (pre-release for a beta)
                                                      │
 you      npm stage list prowlet ─► npm stage download <id> (in a fresh folder) ─► shasum -a 256 -c against the
          run's hash ─► npm stage approve <id> (2FA) ─► gh release edit <tag> --repo sharvilk/prowlet --draft=false
                                                      the version is live and the release is public
```

## Table of contents

- [What ships](#what-ships)
- [Cutting a release](#cutting-a-release)
- [Approving the staged version](#approving-the-staged-version)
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
2. Open the pull request, and squash-merge it once CI is green and it is approved.
3. Once CI on `main` is green for the merge commit, tag that commit by its SHA, so a pull request that lands after it
   cannot take the tag, and push the tag:

   ```bash
   git fetch origin
   git tag v0.1.0-beta.3 <sha of the merge commit>
   git push origin v0.1.0-beta.3
   ```

4. Open the run in the Actions tab and wait for **release-gate** and **verify** to go green. They need no approval. A
   red **release-gate** means the `release` environment is not configured as
   [One-time setup](#one-time-setup) describes: fix the settings, then re-run the failed job.
5. **publish** then waits on the `release` environment: open the run, choose **Review deployments**, approve `release`.
   What you approve is a build that has already passed. It only puts the version into npm staging; nothing is live yet.
6. Open the **publish** job's log. It prints `tarball sha256: <hash>` and the output of `npm stage publish`, which names
   the staged version. Then approve the staged version (see [Approving the staged version](#approving-the-staged-version)).
   This is the step that cannot be taken back.
7. Publish the draft release, and check [After publishing](#after-publishing).

## Approving the staged version

A staged version is on npm but not installable. You approve it yourself, with two-factor authentication, after proving
that the staged bytes are the ones the run scanned. `npm stage list` shows the staged versions with their `<stage-id>`.
`npm stage download` saves `prowlet-<version>-<stage-id>.tgz` in the current folder, so run it in a fresh temporary
folder, never in the checkout: a leftover tarball there could be hashed instead, and the download would land untracked in
the repository. Put the `tarball sha256:` hash from the publish job's log in the `echo`; `shasum -c` checks that exact
file and fails loudly if it is missing or different. Only then approve. The GitHub release was created as a draft, so
publish it last, naming the repository so it cannot run against another one:

```bash
npm stage list prowlet
cd "$(mktemp -d)"
npm stage download <stage-id>
echo "<sha256 from the run's log>  prowlet-<version>-<stage-id>.tgz" | shasum -a 256 -c
npm stage approve <stage-id>
gh release edit <tag> --repo sharvilk/prowlet --draft=false
```

Approval can also be done on npmjs.com: the package's **Staged Packages** tab (download the tarball from there and
check its hash the same way).

**If the hash differs, or the staged version is not the one this run printed, do not approve.** Reject it, and remove the
draft release so nobody publishes it by mistake:

```bash
npm stage reject <stage-id>
gh release delete <tag> --repo sharvilk/prowlet
```

Rejecting is also how you drop a staged version you simply do not want. The tag stays: the `v*` tag ruleset forbids
creating, updating or deleting a tag, so only the owner, through the Admin bypass, can move or delete it. To release
again, bump the version and tag that. Whether npm lets the same version be staged again after a rejection is not
confirmed; if you try it (delete the tag with the bypass and tag the fixed commit) and npm refuses, bump to the next
prerelease, for example `beta.3`. Investigate the run before doing either.

Until you approve, `npm view prowlet` shows no new version, and the draft release stays private.

## What the pipeline checks

Each of these stops the run before anything reaches npm:

| Check | Where |
| --- | --- |
| The tag is `v` plus the version in `package.json`, and the tagged commit is on `main` | verify |
| Every tracked file is free of the private needles (`scripts/leak-scan.mjs --require-needles`) | verify |
| Lint, format, typecheck, tests and build (`pnpm check`), then the package gate on `.stage/` with the needles required | verify, through `pnpm stage` |
| `CHANGELOG.md` has a non-empty section for the version | verify |
| The `release` environment has the owner as its only required reviewer, "Prevent self-review" off, no admin bypass, deployments limited to the one tag policy `v*.*.*` (a missing environment would let the job run unreviewed) | release-gate, which publish needs |
| The artifact is exactly the tarball listed in `SHA256SUMS` | publish |
| The tarball's own `package.json` is `prowlet`, not private, at the tag's version, with the repository URL of this repository | publish |
| The registry answers a clean 404 for that version (any other answer, a 5xx or a timeout included, stops the run) | publish |
| A version with a suffix (`-beta.3`) never goes to `latest` | publish |

`verify` runs every dependency's code and can mint no publish identity. `release-gate` installs nothing and runs one
script that reads the environment's settings. `publish` can mint the identity and runs nothing from the repository: no
checkout, no install; it can only put a version into npm staging, never make it live. `github-release` is the only job that can write
repository contents, and it runs only for a version that really reached npm staging, creating a draft.

## After publishing

After you approve the staged version and publish the draft release:

1. Read the tags back: `npm view prowlet dist-tags`. A beta moves `beta` and leaves `latest` where it was. Registry
   replicas lag by minutes, so a version that is **not visible yet** is not a failure: `npm view prowlet@<version>
   version` answering 404 right after approval means wait and ask again, for up to about ten minutes. It is a failure
   only if it is still missing after that, or if `npm stage list prowlet` still shows the version as staged (the approval
   did not go through), or `npm view` shows the wrong tag.
2. Check the attestation: the version's page on npmjs.com shows the **Provenance** badge, linking to the workflow run.
   The badge can appear a little after the version does.
3. Check that the GitHub release is public (no longer a draft), is marked a pre-release for a beta, and carries the
   changelog section.
4. Install from the registry into a scratch folder, the way a user would, and run it (retry after a minute if npm says
   the version is not found yet):

   ```bash
   P=$(mktemp -d) && npm i -g prowlet@beta --prefix "$P" && "$P/bin/prowlet" --version && rm -rf "$P"
   ```

   The version printed must be the one you published.
5. Run the settings check, with your own `gh` login: `node scripts/check-repo-settings.mjs`. Every line must say `ok`.

## One-time setup

Done once, by the owner, before the first CI release. Nothing here is stored in the repository.

**On npm** (the `prowlet` package, with two-factor authentication on the account, a passkey being best):

1. Add the trusted publisher, allowed to **stage only**: it can upload a version to npm staging, and only you can
   approve it. Never pass `--allow-publish`:

   ```bash
   npm trust github prowlet --file release.yml --repo sharvilk/prowlet --env release --allow-stage-publish --yes
   npm trust list prowlet
   ```

   The list must show one GitHub Actions publisher with repository `sharvilk/prowlet`, workflow `release.yml`,
   environment `release`, and stage publishing allowed, not direct publishing. The names must match exactly, case
   included.

   A publisher set up earlier, through the website's default or with `--allow-publish`, can publish directly and skips your
   approval. `npm trust list prowlet` prints each publisher with its id and permissions: if one allows direct publishing,
   remove it with `npm trust revoke prowlet --id=<trust-id>`, then add the stage-only one above, and run
   `npm trust list prowlet` again to confirm only that one is left.
2. Package settings, **Publishing access**: choose "Require two-factor authentication and disallow tokens", so no token
   can publish the package and approving a staged version asks for your second factor.

**On GitHub** (the `sharvilk/prowlet` repository):

1. Settings, Environments: create `release` and add the owner as the only required reviewer, with "Prevent self-review" off (a solo release could never be approved otherwise). Turn off "Allow administrators to
   bypass configured protection rules". Restrict deployments to selected branches and tags, with exactly one rule: the
   tag pattern `v*.*.*`. The release workflow's **release-gate** job refuses to let **publish** start unless this holds.
2. Settings, Secrets and variables, Actions: add the repository secret `LEAK_SCAN_EXTRA` (see below).
3. Settings, Rules (rulesets need the repository to be public), two rulesets and no other bypass:
   - `main`: target the default branch, enforcement active, no bypass actors. Rules: restrict deletions, block force
     pushes, require a pull request that allows squash merging only, and require the status checks `build & test (node 22)`,
     `build & test (node 24)`, `build & test (macOS)` and `leak scan (tracked files)`.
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
`beta` as well. `latest` moves only when a version without a suffix is published, which is how the first real `0.1.0`
will go out. The first version ever published took `latest` whatever `--tag` said (npm gives a package's first version
that tag), so a plain `npm i -g prowlet` still installs a beta until `0.1.0` ships; the README always says
`prowlet@beta`.

## Break-glass: a laptop publish

Use this only when CI cannot publish (an outage of GitHub Actions or of trusted publishing) and a fix cannot wait. It
carries **no provenance attestation**, so that version cannot prove which commit built it; say so in the GitHub release.

1. On a clean checkout of the tagged commit on `main`, with the private needles in the gitignored `.leak-needles` file:

   ```bash
   pnpm install --frozen-lockfile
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
| `package-gate: leak: ...` | A planning id, a private pointer or the owner's name is in a file that would ship (the name is allowed only in `LICENSE`, `NOTICE` and the `author` field). Reword it; do not loosen the gate. |
| `changelog-section: no "## [<version>]" section` or `... is empty` | `CHANGELOG.md` has no notes for the version. Fix it through a pull request and tag again. |
| `the artifact is not exactly the tarball listed in SHA256SUMS` | The artifact was altered or has a stray file. Re-run the whole workflow. |
| `prowlet@<version> is already on the registry` | The version was published; bump it. |
| `could not reach the registry ...` | Anything but a clean 404 from `npm view`. Re-run when the registry answers. |
| The publish step fails with an authentication error | The trusted publisher on npm does not match the workflow: check the owner, repository, `release.yml` and `release` exactly. |
| `npm view prowlet` says 404 right after you approve the staged version | Registry replica lag. Wait a few minutes; check `npm stage list prowlet` shows it is no longer staged. |
| `release-gate: ...` fails the **release-gate** job | The `release` environment lacks the owner as its only required reviewer, prevents self-review, allows admin bypass, or has a deployment policy other than the one tag `v*.*.*`. The message names the field; fix it in Settings, Environments, then re-run the job. `release-gate: ... answered HTTP ...` means the settings could not be read: re-run when GitHub answers. |
| The publish step fails with `E403` or an authentication error on `npm stage publish` | The trusted publisher is missing, or was added without `--allow-stage-publish`: run `npm trust list prowlet` and compare with [One-time setup](#one-time-setup). |
| The release is still a draft | It is created as a draft on purpose. Publish it after approving the staged version: `gh release edit <tag> --repo sharvilk/prowlet --draft=false`. |
| A later version landed on `beta` when you wanted `latest` | Only a version without a suffix goes to `latest`. Fix an existing one with `npm dist-tag add prowlet@<version> latest`. |
| `stage: ... is not a staging folder` | `.stage/` holds something that is not a staged package folder; the script will not delete it. Move it or pass `--out`. |
| `npm error ... private` | You published from the repository root. Publish `.stage` instead. |
| `shasum: ... No such file` or a hash mismatch when checking a downloaded staged version | The file name is `prowlet-<version>-<stage-id>.tgz`, and it must come from a fresh folder. A mismatch means do not approve: see [Approving the staged version](#approving-the-staged-version). |
| `npm stage approve` is refused or asks for a code | Approval needs your second factor; use a fresh code, or approve on npmjs.com. |
