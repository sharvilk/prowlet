# bin

The installed `prowlet` command. Everything it does is in `dist/`, built from `src/`.

```text
 prowlet  (npm links it to bin/prowlet.mjs)
    │
    ├─ node-version.mjs   requireNode(process.versions.node)
    │      Node older than 22.15.0: print one line on stderr, exit 2; dist/ is never loaded
    │
    └─ import('../dist/index.js') ──► run(argv) ──► exit code
```

| File | What it does |
| --- | --- |
| `prowlet.mjs` | The command. Checks the Node version first, then imports `dist/index.js` (dynamically, so the check runs before any of it loads) and sets the exit code from `run`. |
| `node-version.mjs` | The version check, with no imports so it runs on any Node. `nodeIsNewEnough(found, needed)` compares dotted versions; `requireNode(found)` prints `prowlet needs Node 22.15.0 or newer; this is Node <found>.` and exits 2. `NODE_MINIMUM` must equal `src/core/nodeVersion.ts` and `engines.node` in `package.json`; `tests/package/nodeGuard.test.ts` fails when they differ. |

What a user sees on an old Node:

```text
$ prowlet --version
prowlet needs Node 22.15.0 or newer; this is Node 20.11.0.
$ echo $?
2
```

`prowlet doctor` also reports the Node version (the `node.version` row), and fails on one that is too old.
Both `.mjs` files ship in the package (`files` in `package.json` is `bin/*.mjs` and `dist`); this README does not.
