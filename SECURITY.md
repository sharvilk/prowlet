# Security policy

How to report a vulnerability in PRowlet, what is in scope, and which versions get fixes.

- [Reporting a vulnerability](#reporting-a-vulnerability)
- [What is in scope](#what-is-in-scope)
- [The local API](#the-local-api)
- [Supported versions](#supported-versions)
- [What to expect](#what-to-expect)

## Reporting a vulnerability

Report a suspected vulnerability **privately**, through GitHub's private vulnerability reporting: on this repository's
Security tab, choose **Report a vulnerability**
([open a private report](https://github.com/sharvilk/prowlet/security/advisories/new)). That is the only way to report
one. No email address or other contact is published, and a report sent anywhere else may never be read.

Never open a public issue, pull request or discussion for a security report, and do not post a proof of concept
anywhere public before a fix is out.

Include what lets the report be reproduced:

- the PRowlet version (`prowlet --version`), the macOS version and the Node version;
- what an attacker needs to control (a pull request's text, its diff, a file in the repository under review, the
  repository's `REVIEW.md`, a webhook address) and what they gain;
- the smallest pull request, file or command sequence that shows it, and what you expected instead.

Do not put a real token, a private repository's code or anyone else's data in a report.

## What is in scope

PRowlet is a command line and a background service that reviews pull requests with the owner's own `claude` and leaves
a private pending draft review on GitHub, or, only on a repository the owner names with `publish = "post"`, posts a
Comment review. A report is in scope when it concerns:

- **The command line**, `prowlet` and its files in `~/.prowlet`: a way to make a command read or write outside the
  folders it owns, run a command it should not, or print a secret.
- **The background service**, the macOS launch agent: a way to leave a token, a credential or a secret in the service
  file or in a log, or to make the service run something other than PRowlet.
- **The pre-trust scan**: a pull request title, description, commit message, diff or `REVIEW.md` that steers the
  review, or hides text from it, and gets past the scan that sends such a pull request to its owner without a draft.
- **The review sandbox**: a way for a review pass to read a credential folder or any path outside its checkout.
- **The publisher**: any way PRowlet could approve a pull request while a gate does not
  hold (the switch in code, the repository's `approve` and `publish = "post"`, the owner's switch, the pull request's state, the last look),
  approve one it should not (a request that came through a team may be approved: that is intended), request changes, post a
  review on a repository whose `publish` is not `post` (or while PRowlet is paused), or write to GitHub beyond its review
  calls and the dismissal of its own approval.
- **The approval and its withdrawal**: any way to make PRowlet dismiss a review that is not its own approval, to make it
  approve a head twice, or to leave an approval standing after the head moved, the owner told it to stop, or the
  pull request closed.
- **The local API**: any way for a web page, another user or another program on the network to read what the API serves
  without the token, to write through it, to reach it from outside 127.0.0.1, to make it send the GitHub token, or to hold
  the service's review loop up (see [The local API](#the-local-api)).
- **The published package**: a file in the npm tarball that holds a secret or a private path, or a release that does not
  match its source.

Out of scope: a flaw in `claude`, `gh`, GitHub or npm themselves (report it to them); an attack that needs control of
the owner's machine or account already; the quality of a review's findings; denial of service by a very large pull
request that PRowlet refuses with a clear message.

## The local API

`prowlet start` serves read-only JSON on `127.0.0.1` for the window and menu bar that come next. Its threat model:

- **Who may call it:** this Mac, and only a caller that holds the install's token. The token is 32 random bytes in
  `~/.prowlet/window-token` (mode 0600), swapped once for an `HttpOnly; SameSite=Strict` cookie; every `/api` request
  needs the cookie, compared in constant time.
- **Web pages:** a page on another site is stopped by the Host check (DNS rebinding sends a foreign Host), by the Origin
  check on every write, by `SameSite=Strict`, and by the absence of any CORS header, so it can neither write nor read a reply.
- **Blast radius of the token:** read access to the inbox, health, usage, history and one pull request's records (titles,
  repository names, PRowlet's own sentences). It cannot change a setting, the approvals switch or what a repository
  publishes or approves (the handler has read methods only), and it never serves the GitHub token or any credential.
- **Same-user programs** on the Mac can read the token file as the owner can; that is outside the model, as is a
  compromised account.
- **Availability:** at most 32 connections, 5 seconds per request, 1 KiB for the one POST body, bounded reads; a flood can
  fill those, not the review loop.

## Supported versions

PRowlet is a beta and has no long-term-support branch. Only **the latest beta** receives security fixes, together with
`main`; a fix lands on `main` and ships in the next beta.

| Version | Security fixes |
| --- | --- |
| The `main` branch | yes |
| The latest beta, `prowlet@beta` | yes |
| Any earlier beta | no: update with `npm i -g prowlet@beta`, then run `prowlet service install` once |

## What to expect

This is a quiet beta run by one person, with no support promised and no response time promised. A private report is
read, and a confirmed vulnerability is fixed as soon as it can be, with a GitHub security advisory published when the
fix ships.

Good-faith research is welcome: test against your own accounts and repositories, stay within what is needed to show the
issue, do not read or keep other people's data, and report privately.
