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

## Nested leases

A wrapper that keeps the environment (`--unshare-all` included) needs nothing
extra: turns and gates get `FACTORY_LEASE_TOKEN` and `FACTORY_LEASE_FILE`, so a
`factory lease` request inside them is covered by the lease they already hold
([leases.md](leases.md)).

A wrapper that clears the environment (`--clearenv`) and hides the PID
namespace removes those variables and process ancestry, so the nested request
waits on its own enclosing lease. Such a wrapper must:

- mount the file `FACTORY_LEASE_FILE` names at `/dev/.factory-lease.json`, after
  `--dev /dev`, whose fresh `/dev` would otherwise hide it;
- keep the lease store reachable: bind its directory read-write and pass
  `FACTORY_LEASE_DB`.

Each lease has its own file, so static `args` cannot name it. Make `binary` a
script, which still sees the variable, and keep the flags in it:

```sh
#!/bin/sh
db=${FACTORY_LEASE_DB:-${XDG_STATE_HOME:-$HOME/.local/state}/factory/leases.sqlite}
exec /usr/bin/bwrap \
  --ro-bind / / --dev /dev --proc /proc \
  --unshare-all --share-net --die-with-parent \
  --bind /home/operator/.local/share/factory/worktrees /home/operator/.local/share/factory/worktrees \
  --bind-try "$(dirname "$db")" "$(dirname "$db")" \
  --clearenv --setenv PATH "$PATH" --setenv HOME "$HOME" \
  --setenv FACTORY_LEASE_DB "$db" \
  ${FACTORY_LEASE_FILE:+--ro-bind-try "$FACTORY_LEASE_FILE" /dev/.factory-lease.json} \
  "$@"
```

`"$@"` is `--` and the child's argv. Children started outside a lease (probes,
`git`, setup) have no `FACTORY_LEASE_FILE` and get no mount. `--clearenv` also
drops everything else children read (provider keys, harness settings); pass what
they need with `--setenv`.

See [config.md](config.md) for the run layer and [SKILL.md](SKILL.md) for the
run walkthrough.
