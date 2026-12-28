# Sandbox

The run supports one process-level sandbox, configured in the run layer. It
wraps every child a launch starts, pre-flight's probes and base gates included:
`git`, setup and gate commands, and the harness processes (acpx dispatcher,
setup and prompt children). The factory process and its in-process artifact
writes stay outside; the wrapper's binary is checked before any child starts.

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
    - --bind
    - /home/operator/.local/share/factory/worktrees
    - /home/operator/.local/share/factory/worktrees
```

- `binary` is required. Pre-flight checks it before any child starts and
  refuses a missing or non-executable wrapper with `sandbox.binary`.
- `args` are the operator's wrapper flags, passed verbatim, then `--`, then the
  child's original argv. The kernel builds no profile, adds no mounts, masks no
  paths and grants no records: the wrapper is opaque to the kernel.
- Bind the paths the run writes: the target checkout, `worktreeRoot` (which
  carries worktrees, launch folders, sessions and records by default),
  `sessions.dir` and `records.dir` when set elsewhere, `TMPDIR`, and the lease
  store directory (default `~/.local/state/factory`, or
  `$XDG_STATE_HOME/factory`, or the directory holding `FACTORY_LEASE_DB`).
  Git's commit signing writes a temporary file under `TMPDIR`, so bind it
  read-write; raw test preloads and gate scripts write leases, so bind the
  lease store directory read-write too.
- Harness state directories are writable only when the wrapper binds them: an
  acpx dispatcher needs `~/.acpx`, and a raw acpx agent needs its own state
  directory (`~/.claude`, `~/.codex`, `~/.pi`, `~/.omp`, …). Bind Bun's package
  cache (`$BUN_INSTALL/install/cache`, or `$BUN_INSTALL_CACHE_DIR`) while acpx
  or an adapter runs through `bun x`.
- `--unshare-all --share-net` keeps model APIs reachable; `--die-with-parent`
  prevents a dead factory from orphaning a model-spending child.
- A run without a `sandbox` block behaves exactly as before; both
  configurations are covered by the test suite.

See [config.md](config.md) for the run layer and [SKILL.md](SKILL.md) for the
run walkthrough.
