# Leases

`factory lease` lets shell, PowerShell, Python and hand-run gate scripts take
the same SQLite leases as the kernel (override the store path with
`FACTORY_LEASE_DB`; default `$XDG_STATE_HOME/factory/leases.sqlite` or
`~/.local/state/factory/leases.sqlite`).

## Forms

- **Command form** (`factory lease run`): acquires all requested semaphores,
  runs one command with inherited stdio, terminates the command's process group
  (POSIX) or Job Object (Windows) when the command finishes or receives
  `SIGINT`/`SIGTERM`/`SIGHUP`, releases the lease, and passes through the
  command's exit code (`128+signal` on signal, `127` when not found, `126` on
  permission denied).
  The lease stays held while the command's process lives, even if the
  `lease run` CLI is killed; on Windows the command ends with the CLI.
  It exports the lease's CPU share as FACTORY_GATE_CPUS and its queue priority
  as FACTORY_LEASE_PRIORITY to the command.
  The command and its descendants inherit the lease, so
  nested `factory lease run`/`acquire` requests for the same semaphore are
  covered without waiting, also when they ask for all its slots. If the lease
  is lost while the command runs, the command is stopped and `lease run` exits
  `126`.
- **Script form** (`factory lease acquire` / `factory lease release`): takes a
  lease owned by the calling script (the parent process of the CLI call, or the
  script itself when the shell runs the call in a forked subshell such as
  `$(…)`). It prints the lease id to stdout (`--json` prints metadata)
  and stays held until `factory lease release <id>` runs or the calling script
  dies. Releasing is idempotent. Commands started by the calling script
  inherit the lease by process ancestry. When a script inside a PID sandbox
  dies with its sandbox, a waiter on the host (the initial PID namespace, or one
  run by `systemd` or `init`, as in a WSL distribution) frees its lease.

## Options

- `--gate <id>`: take the repo gate's semaphores, resource minimum and wait
  limit (`waitSec`) from `--repo`'s config layers. Only gate/semaphore
  declarations are read, so broken process/run config does not stop slot-only
  use. Pass explicit `--semaphore`, `--min-*` or `--wait-ms` options to add to
  or override the gate's request. Unknown gate ids are a usage error.
- `--semaphore <name[=max]>` (repeatable; pass --gate or --semaphore): pass
  `<name>=<max>` for an explicit limit without reading config (defaults to
  `machine` scope; pass `--scope repo` to contend with a repo-declared
  semaphore); an explicit `<name>=<max>` overrides the gate's same-scope
  declaration. A bare `<name>` reads `max`, `declaredIn`, merged
  `backpressure` rules and default scope from `--repo`'s config layers (repo
  declarations use the repo scope; process/run declarations use `machine`).
  An explicit `<name>=<max>` takes tier 5, while a bare name uses the
  declaration's tier (default 0 for turns, 5 for gates/scripts).
- `--scope <scope>`: override scope (`machine`, `repo` for `--repo`, or an
  explicit scope key).
- `--wait-ms <ms>`: maximum queue wait before exiting `75` (`EX_TEMPFAIL`;
  default: the gate's waitSec with --gate, else 3600000). A wait timeout is an
  infrastructure fault, never a red gate.
- `--priority <n>`: queue priority rank (lower served first; default
  `FACTORY_LEASE_PRIORITY` when set, else `0`). An explicit `--priority` wins.
  The kernel exports its dispatch rank as `FACTORY_LEASE_PRIORITY` to gate
  commands and agent turns: CI/CD repair first, then started task flows (deeper
  in the flow first), then unstarted work (merge-side continuations before plan
  order), then the unranked default `0`; background slow-gate tester runs last.
- `--min-cores <n>`, `--min-memory-mb <n>`, `--min-cpu-percent <n>`: optional
  resource minimums reserved alongside the semaphore permits. Nested leases
  reserve only the part not already held by an enclosing lease. CPU minimums are
  checked against measured CPU idle time, not the load average.
- `--repo <path>`, `--run-config <path>`: target repo and run config for bare
  semaphore lookup and `--scope repo`.
- `--json`: print lease metadata as JSON (`lease acquire` only).

Conflicts between live processes declaring different maxima for the same
`(scope, name)` print to stderr; the lowest declared maximum binds everyone.

Requests are served by priority, then arrival, except that each grant passing
earlier waiters counts against the oldest of them not yet passed twice, and a
waiter passed twice goes first. Nested requests may add only lower-tier
semaphores than any held; an out-of-order request fails before queueing.

## Exit codes

| Subcommand | Codes |
| --- | --- |
| `lease run` | Command exit code (`128+signal` on signal, `127` not found, `126` permission denied); `126` when the lease is lost; `75` on wait timeout; `1` on invalid arguments/config |
| `lease acquire` | `0` with lease id on stdout; `75` on wait timeout; `128+signal` if interrupted while waiting; `1` on invalid arguments/config |
| `lease release` | `0` (idempotent); `1` on invalid lease id/error |

## Examples (with fallback when `factory` is not installed)

These examples use a bare semaphore name (`gate`) so `--repo .` reads its
limit, merged backpressure rules, and scope from the repo's config layers. If a
semaphore is not declared in config, pass `<name>=<max>` (and `--scope repo`
when it must share the repo scope instead of the `machine` default).

### Shell (POSIX `sh` / `bash`)

Command form:

```sh
#!/bin/sh
set -eu

if command -v factory >/dev/null 2>&1; then
  exec factory lease run --repo . --semaphore gate -- "$@"
fi
exec "$@"
```

Script form (covers multiple commands; released on normal exit, error, or
parent process death):

```sh
#!/bin/sh
set -eu

LEASE_ID=""
cleanup() {
  if [ -n "$LEASE_ID" ]; then
    factory lease release "$LEASE_ID" || true
  fi
}
trap cleanup EXIT

if command -v factory >/dev/null 2>&1; then
  LEASE_ID="$(factory lease acquire --repo . --semaphore gate)"
fi

bun run typecheck
bun run test
```

### PowerShell (`pwsh` / Windows PowerShell)

Command form:

```powershell
$ErrorActionPreference = 'Stop'
if (Get-Command factory -ErrorAction SilentlyContinue) {
    & factory lease run --repo . --semaphore gate -- @args
    exit $LASTEXITCODE
}
if ($args.Count -eq 0) {
    throw 'Expected a command to run'
}
$cmd = $args[0]
$rest = @($args | Select-Object -Skip 1)
if ($rest.Count -eq 0) {
    & $cmd
} else {
    & $cmd @rest
}
exit $LASTEXITCODE
```

Script form:

```powershell
$ErrorActionPreference = 'Stop'
$leaseId = $null
try {
    if (Get-Command factory -ErrorAction SilentlyContinue) {
        $rawLeaseId = & factory lease acquire --repo . --semaphore gate
        $acquireExit = $LASTEXITCODE
        if ($acquireExit -ne 0) { exit $acquireExit }
        $leaseId = ("$rawLeaseId").Trim()
        if (-not $leaseId) {
            throw 'factory lease acquire exited 0 without printing a lease id'
        }
    }
    bun run typecheck
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    bun run test
    exit $LASTEXITCODE
} finally {
    if ($leaseId) {
        & factory lease release $leaseId | Out-Null
    }
}
```

### Python 3

Command form:

```python
import shutil
import subprocess
import sys

cmd = sys.argv[1:]
factory = shutil.which("factory")
if factory:
    cmd = [factory, "lease", "run", "--repo", ".", "--semaphore", "gate", "--", *cmd]
raise SystemExit(subprocess.call(cmd))
```

Script form:

```python
import shutil
import subprocess

factory = shutil.which("factory")
lease_id = None
try:
    if factory:
        res = subprocess.run(
            [factory, "lease", "acquire", "--repo", ".", "--semaphore", "gate"],
            check=False,
            text=True,
            capture_output=True,
        )
        if res.returncode != 0:
            if res.stderr:
                print(res.stderr, end="", flush=True)
            raise SystemExit(res.returncode)
        lease_id = res.stdout.strip()

    subprocess.run(["bun", "run", "typecheck"], check=True)
    subprocess.run(["bun", "run", "test"], check=True)
finally:
    if factory and lease_id:
        subprocess.run([factory, "lease", "release", lease_id], check=False)
```
