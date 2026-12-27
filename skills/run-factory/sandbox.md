# Sandbox

One base wrapper, set in the run layer. Sandboxing is opt-in per spawn: harness spawns (acpx turns, command and setup children, pre-flight harness probes) are wrapped with per-turn writable binds derived from the base profile; `git`, setup and gate commands run unwrapped. The factory process and its in-process artifact writes stay outside.

```yaml
sandbox:
  binary: /usr/bin/bwrap
  args:
    - --ro-bind
    - /
    - /
    - --dev
    - /dev
    - --proc
    - /proc
    - --unshare-all
    - --share-net
    - --die-with-parent
```

- `binary` is required. Pre-flight checks it before any harness probe and refuses a missing or non-executable wrapper with `sandbox.binary`.
- `args` are the base flags. `turnSandbox` appends the turn's identity `--bind` mounts and masks the records root with `--tmpfs` (read-only by default) or `--ro-bind` for a step named in process `recordsGrant`; the root itself is never writable. It then appends `--` and the harness argv.
- Per-turn writable binds: the turn's `cwd`; its single `outcomeDir` (the turn's own record dir when records live under the records root); `addDirs` (e.g. `goalDir` for boundary/PM/ingestion turns); the launch `sessionDir`; `TMPDIR`; per-harness state directories.
- Harness state is bound automatically: `~/.acpx` plus the harness entry's `acpx.stateDirs`, which each shipped harness profile sets. Bun's package cache is bound too while acpx or an adapter runs through `bun x`.
- `--unshare-all --share-net` keeps model APIs reachable. `--die-with-parent` stops a dead factory orphaning a model-spending child.
- No `sandbox` block: behaves exactly as before; both configurations are tested.

See [config.md](config.md) for the run layer and [SKILL.md](SKILL.md) for the run walkthrough.
