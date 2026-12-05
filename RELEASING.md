# Releasing PRowlet

How a version of the `prowlet` npm package goes out: CI builds it, a human approves it, and it is published tokenless
with an npm provenance attestation. You never run `npm publish` for a normal release. The pipeline is
`.github/workflows/release.yml`; the one exception is the
[break-glass laptop publish](#break-glass-a-laptop-publish).

```text
 release PR (version + CHANGELOG section) ─► squash-merged, CI green on main
                                                      │
                          git tag v<version> <merge sha>, pushed
                                                      │
 verify   (contents: read)      tag = v + package.json version, commit is on main
          runs the repo's code  leak scan of every tracked file, pnpm stage (check + package gate, needles required)
                                npm pack .stage ─► tarball + SHA256SUMS + NOTES.md ─► artifact (7 days)
                                                      │
 publish  (environment: release, you approve; id-token: write; NO checkout, NO install)
                                sha256 check, exact npm, tarball manifest check, registry says 404 for the version
                                npm publish <tarball> --provenance --access public --tag beta|latest
                                                      │
 github-release (contents: write)   GitHub release from the CHANGELOG section, a pre-release for a beta
```

## Table of contents

- [What ships](#what-ships)
- [Cutting a release](#cutting-a-release)
- [What the pipeline checks](#what-the-pipeline-checks)
- [After publishing](#after-publishing)
- [One-time setup](#one-time-setup)
- [The private leak needles](#the-private-leak-needles)
- [Dist-tags](#dist-tags)
- [Break-glass: a laptop publish](#break-glass-a-laptop-publish)
- [Troubleshooting](#troubleshooting)

## What ships

`pnpm stage` builds `.stage/`, the folder that is published, from `bin/`, a fresh `dist/`, `LICENSE`, `NOTICE`, the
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

4. Open the run in the Actions tab and wait for **verify** to go green. It needs no approval.
5. **publish** then waits on the `release` environment: open the run, choose **Review deployments**, approve `release`.
   What you approve is a build that has already passed. This is the step that cannot be taken back.
6. Check [After publishing](#after-publishing).

## What the pipeline checks

Each of these stops the run before anything reaches npm:

| Check | Where |
| --- | --- |
| The tag is `v` plus the version in `package.json`, and the tagged commit is on `main` | verify |
| Every tracked file is free of the private needles (`scripts/leak-scan.mjs --require-needles`) | verify |
| Lint, format, typecheck, tests and build (`pnpm check`), then the package gate on `.stage/` with the needles required | verify, through `pnpm stage` |
| `CHANGELOG.md` has a non-empty section for the version | verify |
| The artifact is exactly the tarball listed in `SHA256SUMS` | publish |
| The tarball's own `package.json` is `prowlet`, not private, at the tag's version, with the repository URL of this repository | publish |
| The registry answers a clean 404 for that version (any other answer, a 5xx or a timeout included, stops the run) | publish |
| A version with a suffix (`-beta.3`) never goes to `latest` | publish |

`verify` runs every dependency's code and can mint no publish identity. `publish` can mint one and runs nothing from the
repository: no checkout, no install. `github-release` is the only job that can write repository contents, and it runs
only for a version that really published.

## After publishing

1. Read the tags back: `npm view prowlet dist-tags`. A beta moves `beta` and leaves `latest` where it was. For a minute
   or two `npm view` can lag behind the publish.
2. Check the attestation: the version's page on npmjs.com shows the **Provenance** badge, linking to the workflow run.
3. Check that the GitHub release exists, is marked a pre-release, and carries the changelog section.
4. Install from the registry into a scratch folder, the way a user would, and run it:

   ```bash
   P=$(mktemp -d) && npm i -g prowlet@beta --prefix "$P" && "$P/bin/prowlet" --version && rm -rf "$P"
   ```

   The version printed must be the one you published.

## One-time setup

Done once, by the owner, before the first CI release. Nothing here is stored in the repository.

**On npm** (the `prowlet` package, with two-factor authentication on the account, a passkey being best):

1. Package settings, **Trusted Publisher**: add a GitHub Actions publisher with owner `sharvilk`, repository `prowlet`,
   workflow filename `release.yml` and environment `release`. The names must match exactly, case included.
2. Package settings, **Publishing access**: choose "Require two-factor authentication and disallow tokens", so no token
   can publish the package. The trusted publisher still can.

**On GitHub** (the `sharvilk/prowlet` repository):

1. Settings, Environments: create `release` and add the owner as a required reviewer. Restrict deployments to tags
   matching `v*.*.*`.
2. Settings, Secrets and variables, Actions: add the repository secret `LEAK_SCAN_EXTRA` (see below).
3. Settings, Rules (rulesets need the repository to be public): protect `main` (a pull request and the CI checks required, no force-push) and protect `v*` tags
   (no deletion, no update), so a published version's tag cannot be moved.
4. Settings, Code security: private vulnerability reporting on, Dependabot alerts on.
5. Workflow permissions stay read-only by default; each job asks for what it needs.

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
2. Publish the staged folder, right after staging, with your own npm login. npm asks for your second factor:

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
| `npm view prowlet` says 404 right after the publish | Registry replica lag. Wait a minute or two. |
| A later version landed on `beta` when you wanted `latest` | Only a version without a suffix goes to `latest`. Fix an existing one with `npm dist-tag add prowlet@<version> latest`. |
| `stage: ... is not a staging folder` | `.stage/` holds something that is not a staging folder; the script will not delete it. Move it or pass `--out`. |
| `npm error ... private` | You published from the repository root. Publish `.stage` instead. |
