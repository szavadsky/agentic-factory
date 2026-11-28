# Sandbox

The run supports one base sandbox wrapper configured in the run layer.
Sandboxing is opt-in per spawn: harness spawns (omp RPC, acpx turn, command and
setup children, pre-flight harness probes) are wrapped with per-turn writable
binds derived from this base profile, while `git`, setup and gate commands run
unwrapped. The factory process and its in-process artifact writes stay outside;
pre-flight checks the wrapper's binary before running any harness probe.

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

- `binary` is required; pre-flight refuses a missing or non-executable wrapper
  with `sandbox.binary`. `args` are the base flags; `turnSandbox` appends the
  turn's identity `--bind` mounts and masks the records root with `--tmpfs`
  (read-only by default), or with `--ro-bind` for a step named in process
  `recordsGrant`; the root itself is never writable, and the turn's own record
  dir is retained for its outcome. It then appends `--` and the harness argv.
- Per-turn writable binds derived by `turnSandbox`: the turn's `cwd`, its single
  `outcomeDir` (the turn's own record directory when records live under the
  records root), `addDirs` (such as `goalDir` for boundary/PM/ingestion turns),
  the launch `sessionDir` (plus any resumed prior `session.dir`), `TMPDIR`, and
  per-harness state directories.
- Harness state directories are bound automatically per harness: omp binds
  `~/.omp`; acpx binds `~/.acpx`, any matching entry from
  `config/acpx-state-dirs.json`, and any `acpx.stateDirs` configured on the
  harness entry.
- `--unshare-all --share-net` keeps model APIs reachable; the records root is
  additionally read-masked with `--tmpfs` by default and `--ro-bind` for a
  `recordsGrant` step. `--die-with-parent` prevents a dead factory from
  orphaning a model-spending child.
- A run without a `sandbox` block behaves exactly as before; both
  configurations are covered by the test suite.

See [config.md](config.md) for the run layer and [SKILL.md](SKILL.md) for the
run walkthrough.
