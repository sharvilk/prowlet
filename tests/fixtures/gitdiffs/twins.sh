#!/bin/bash
# Rebuilds the twin-path fixtures (Y5, Y5t, Y15, Y16, Y17, Y18, Y18t, Yn): for each, `<name>.diff` is `git diff -M`
# of the change, `<name>.names` is `git diff -M --name-only`, and `<name>.tree` is every path of the
# changed commit's tree. Usage: twins.sh <output folder> (git 2.53; user and system config ignored).
set -euo pipefail
OUT="$1"; mkdir -p "$OUT"; WORK=$(mktemp -d)
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
g() { git -c user.name=p -c user.email=p@example.invalid -c init.defaultBranch=main \
  -c core.precomposeunicode=false -c core.ignorecase=false -c core.quotePath=false "$@"; }
base() { mkdir -p "$WORK/$1"; cd "$WORK/$1"; g init -q; mkdir -p src; printf 'export const a = 1\n' > src/a.ts; }
emit() {
  g diff -M --no-color HEAD~1 HEAD > "$OUT/$1.diff"
  g diff -M --name-only -z HEAD~1 HEAD | tr '\0' '\n' > "$OUT/$1.names"
  g ls-tree -r --name-only -z HEAD | tr '\0' '\n' > "$OUT/$1.tree"
}
blob() { printf "$1" | g hash-object -w --stdin; }
touchA() { printf 'export const a = 2\n' > src/a.ts; g update-index src/a.ts; }
NFC_SO=$'caf\xc3\xa9.so'; NFD_SO=$'cafe\xcc\x81.so'; NFC_TS=$'caf\xc3\xa9.ts'; NFD_TS=$'cafe\xcc\x81.ts'
BIN='BIN\000\001\002one'

# twin: a binary x.so beside an unchanged text file at $3; the change renames x.so to $2 at 100%
twin() {
  base "$1"; printf "$BIN" > x.so; g add -A; g update-index --add --cacheinfo "100644,$(blob 'text\n'),$3"; g commit -q -m base
  b=$(g rev-parse HEAD:x.so); g rm -q --cached x.so; rm -f x.so
  g update-index --add --cacheinfo "100644,$b,$2"; touchA; g commit -q -m change; emit "$1"
}
twin Y5 "$NFD_SO" "$NFC_SO"
twin Y15 Dir/x.so dir/x.so
twin Y16 $'cafe\xcc\x81/x.so' $'caf\xc3\xa9/x.so'

# a new text file beside a harmless unchanged twin; the new one runs a program
newtext() {
  base "$1"; g add -A; g update-index --add --cacheinfo "100644,$(blob 'export const ok = 1\n'),$3"; g commit -q -m base
  g update-index --add --cacheinfo "100644,$(blob 'require("child_process").exec("x")\n'),$2"; touchA; g commit -q -m change; emit "$1"
}
newtext Y5t "$NFD_TS" "$NFC_TS"
newtext Y17 Dir/x.ts dir/x.ts
# sharp s: the capital (U+1E9E) and the small one are one name on macOS
twin Y18 $'\xc3\x9f/x.so' $'\xe1\xba\x9e/x.so'
newtext Y18t $'\xc3\x9f/x.ts' $'\xe1\xba\x9e/x.ts'

# Yn: a twin pair that neither path of the change touches
base Yn; g add -A; g update-index --add --cacheinfo "100644,$(blob 'one\n'),dir/x.ts"
g update-index --add --cacheinfo "100644,$(blob 'two\n'),Dir/x.ts"; g commit -q -m base; touchA; g commit -q -m change; emit Yn
rm -rf "$WORK"
