## What & why

<!-- The change and the reason. Reference an issue without closing it: `see #123`. -->

## How it was tested

<!-- Commands run and cases covered. No untested behavior. -->

## Checklist

- [ ] `pnpm check` passes locally (lint, format, typecheck, test, build)
- [ ] Docs updated in the same change (README, `CHANGELOG.md` under `[Unreleased]` for a user-visible change, `HOW-IT-DECIDES.md` when it changes how PRowlet decides to behave)
- [ ] No runtime dependency added, and nothing weakens the rules that approval is switched on in code but opt-in for each repository, behind every gate, and stopped at once by `prowlet approvals off`, that a request for changes needs the repository's own opt-in, the owner's switch and a verifier-confirmed finding and is taken back only by `withdraw.ts`, and that PRowlet posts only where its owner sets `publish = "post"` (private drafts everywhere else)
- [ ] No secrets, tokens or personal data in the change or in this text
