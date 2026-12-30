# Does a review run without your hooks?

A review pass carries `disableAllHooks` in its `--settings` value. This probe shows whether the installed `claude`
honours it for a hook of the user's own settings.

```text
 throwaway CLAUDE_CONFIG_DIR ── settings.json: one SessionStart hook that makes a marker file
        claude -p ... --settings '{}'                        ─► marker expected (the control)
        claude -p ... --settings '{"disableAllHooks":true}'  ─► no marker expected
```

Run `node scripts/probes/hooks-off/run.mjs`, and again at a bump of Claude Code. It reads and changes nothing of your
own settings, posts nothing and removes its folder.

| Output | Exit | Meaning |
| --- | --- | --- |
| `PASSED: ...` | 0 | the key turns a user-level hook off |
| `FAILED: ...` | 1 | the hook ran in spite of the key |
| `INCONCLUSIVE: ...` | 2 | the control did not run the hook either, so nothing is shown |

It does not try hooks an organisation manages (they stay on by design) or hooks from plugins.
