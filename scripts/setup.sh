#!/usr/bin/env sh
# One-time, per clone: point git at the tracked hooks directory so the checks in
# .githooks/pre-commit run before a commit. Everything here also runs fine by hand.
set -eu
cd "$(git rev-parse --show-toplevel)"
git config core.hooksPath .githooks
echo "hooks enabled: the pre-commit checks now run on every commit"
