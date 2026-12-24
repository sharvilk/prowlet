#!/usr/bin/env sh
# One-time, per clone: point git at the tracked hooks directory so the checks in
# .githooks/pre-commit run before a commit. Everything here also runs fine by hand.
# With --maintainer, also have .githooks/pre-push refuse a commit whose CI has not passed (push with `pnpm push`);
# without it that setting is left as it is.
set -eu
if [ "$#" -gt 1 ] || { [ "$#" -eq 1 ] && [ "$1" != --maintainer ]; }; then
  echo "usage: ./scripts/setup.sh [--maintainer]" >&2
  exit 2
fi
cd "$(git rev-parse --show-toplevel)"
git config core.hooksPath .githooks
echo "hooks enabled: the pre-commit checks now run on every commit"
if [ "$#" -eq 1 ]; then
  git config prowlet.tryFirst true
  echo "try first: push with pnpm push; a commit whose CI has not passed is refused"
fi
