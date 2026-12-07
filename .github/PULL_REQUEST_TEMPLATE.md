## What & why

<!-- The change and the reason. Reference an issue without closing it: `see #123`. -->

## How it was tested

<!-- Commands run and cases covered. No untested behavior. -->

## Checklist

- [ ] `pnpm check` passes locally (lint, format, typecheck, test, build)
- [ ] Docs updated in the same change (README, `CHANGELOG.md` under `[Unreleased]` for a user-visible change)
- [ ] No runtime dependency added, and nothing weakens the rules that approval is built but switched off by `APPROVAL_ENABLED` (and behind every gate when it is on), that nothing ever requests changes, and that PRowlet posts only where its owner sets `publish = "post"` (private drafts everywhere else)
- [ ] No secrets, tokens or personal data in the change or in this text
