# The grove backend

`grove` is a multi-repo layout selected in `.factory/repo.yaml`:

```yaml
gitBackEnd: { name: grove, layout: grove.toml }
```

See [configuring.md](configuring.md) for the config in context.

`layout` is a repo-relative path to a committed grove config fragment. The
layout repo must name itself in the preset; checkouts usually sit beside it, so
`repo_dirs` is often `[".."]`.

## Install and pinning

`gw` is a single static Go binary (MIT). `git` on `PATH` is the only runtime
dependency. Install a release by tag, never `@latest`, so every goal runs the
command surface the backend was tested against:

```sh
go install github.com/nicksenap/grove/cmd/gw@v1.1.21
```

`gw --version` prints `gw 1.1.21`.

## Version floor

`gw` must be at least **1.1.16** (`GROVE_MIN_VERSION` beside the adapter).
Earlier releases lack `list -o json` and `delete --stdin`, and `prune` also
landed in 1.1.16; `status -o jsonl` needs 1.1.17, but this backend never calls
it. A `gw` below the floor cannot run the backend's calls.

## Layout file

```toml
repo_dirs = [".."]

[presets.demo]
repos = ["app", "lib", "backend"]
```

The file is grove's own config fragment, so its keys mean what grove says. The
kernel reads it with three restrictions:

- `repo_dirs` is non-empty and repo-root relative; each entry must be an
  existing directory.
- Exactly one preset must exist. Its repo names resolve by checkout basename
  under `repo_dirs`, to the same depth and with the same skips grove's walk
  uses: three levels, skipping dot-directories, `node_modules` and
  `__pycache__`. A name two scan dirs both hold is refused as ambiguous.
- The preset must name the repo that carries the layout.

Every other key is preserved when the kernel renders the file.

## The per-project grove home

Grove is machine-global: it keeps config and workspaces under `$HOME/.grove`.
Two projects on one machine would otherwise share workspaces and a preset
namespace. The backend isolates each goal instead of trusting the preset name:

- Every `gw` call runs with `HOME=<worktreeRoot>/.factory-runtime/grove/<goal>`,
  so grove's config, state and workspaces stay inside that goal.
- `GIT_CONFIG_GLOBAL` points at the user's real global git config, so identity
  and credentials survive.
- `GIT_TERMINAL_PROMPT=0`, so a missing credential fails instead of prompting.

Before each call the kernel writes the committed layout, with absolute
`repo_dirs` and `workspace_dir = <worktreeRoot>/<goal>-tasks`, to
`<home>/.grove/config.toml`. A task tree is the workspace at
`<workspace_dir>/<slug>`, the kernel's combined-tree path; a workspace at any
other path is refused.

## What grove owns, what the kernel owns

Grove owns the layout and the task trees. The adapter calls only these forms:

```sh
gw list -o json
gw create <slug> -b factory-task/<goal>/<slug> -r app,lib,backend
gw delete --stdin --yes        # workspace names on stdin, one per line
```

The kernel keeps:

- Branch names and start points. It creates each repo's task branch at the goal
  head (or the base task's branch) before asking grove for a tree; `-b` attaches
  worktrees to those existing branches, so grove never picks a start point. A
  repo whose branch is absent gets no tree.
- Goal-head sync: `git merge` into each worktree. `gw sync` is not used because
  it is origin-centric and rebases.
- Combined-tree gates and containment.
- Landing: the journal over git refs, all-or-none with rollback.
- Sweep policy: which trees are terminal and clean. The backend only executes
  removal.
- Branch retention: every `gw delete` deletes branches, so the adapter records
  each tip and restores the refs after the delete.

No other grove command is called: no `gw init`, no `gw preset add`, no
`gw prune`, no `gw sync`.

## Destructive commands

**Bare `gw delete NAME` is destructive and unguarded.** It removes the
workspace's worktrees and deletes each repo's branch immediately, with no
confirmation; `--yes` is rejected without `--stdin`. Every `gw delete` deletes
branches (`create` never sets `preserve_branch`), so the adapter records each
branch tip and restores the refs; task branches survive removal. The adapter
runs `gw delete --stdin --yes` only for workspace names it selected, after
checking every source repo is a declared checkout.

**`gw prune --yes` is unsafe on live goals.** It removes every workspace older
than `--min-age` (default seven days) without checking status or dirty
worktrees. The backend never calls it; do not run it against a goal's grove
home.

## Other backends

- `repo-xml` remains a registered backend: a zero-install layout committed in
  `repos.xml`.
- multree is the fallback. Its global profile lists the repos a create may use
  through `default_include` (or `--include`); it has no committable layout and
  no machine-readable output.
- Google `repo`'s `repo init --worktree` keeps bare checkouts under
  `.repo/worktrees/`, but still yields one client checkout per project, not a
  per-task tree.
