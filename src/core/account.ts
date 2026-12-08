// The GitHub account PRowlet is pinned to: its login shape and the fixed sentences for what can go
// wrong with it. The login is the owner's `[github] account` in config.toml, written by `init`.
//
//   config.toml [github] account ──► `gh auth token --user <login>`   (the token source)
//                                └─► `/user` must answer as that login  (the watcher's identity check)
//
// Every sentence here is fixed text plus the pinned login, which passed the shape check. None of
// them carries a token or any text from `gh` or GitHub.

/** GitHub's rule for a login: 1 to 39 letters, digits or single hyphens, not starting or ending with a hyphen. */
export const ACCOUNT_LOGIN = /^[A-Za-z0-9](?:-?[A-Za-z0-9]){0,38}$/

/** The same login under GitHub's case-blind comparison. */
export function sameLogin(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase()
}

/** `gh` has no sign-in for the pinned account (it exited without a token). */
export function accountSignedOutSentence(login: string): string {
  return `\`gh\` has no sign-in for @${login}, the account PRowlet is pinned to; run \`gh auth login\` and sign in as that account`
}

/** `gh` exited cleanly but printed no token for the pinned account. */
export function accountNoTokenSentence(login: string): string {
  return `\`gh\` gave no token for @${login}, the account PRowlet is pinned to; run \`gh auth login\` and sign in as that account`
}

/** `gh` does not know `--user`, so it cannot pick an account. */
export const GH_TOO_OLD_SENTENCE =
  'the GitHub CLI (`gh`) is too old to pick an account (`gh auth token` has no `--user`); upgrade it, then run `prowlet doctor`'

/** `/user` answered as another account than the pinned one. */
export function accountMismatchSentence(login: string): string {
  return `GitHub answered as another account than @${login}, the one PRowlet is pinned to, so it stopped all GitHub work; make sure GH_TOKEN and GITHUB_TOKEN are unset or belong to @${login}, or run \`prowlet init\` to pin the account you want`
}

/** What `status` and `doctor` say when no account is pinned (a config from before the setting existed). */
export const NOT_PINNED_SENTENCE =
  'not pinned to an account; run `prowlet init` again, or add account = "<login>" under [github] in config.toml'
