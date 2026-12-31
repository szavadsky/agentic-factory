**Architect register** — `## Architect register` in `plan.md`, one bullet per epic:

```markdown
- epic `auth` | architect `subarchitect` | plan `epics/auth.md` | scope `src/auth/**` | opened i7 | active
```

- Optional suffix: ``| after `<epic>,…` `` for prerequisites.
- `opened i<N>` = first iteration seen; close with `closed i<N>: <reason>` only when no non-terminal task remains; closed names never reopen.
