# Spike: choose the multirepo CLI backend (mr-backend-spike)

## Decision

**Adopt `grove` (`gw`, nicksenap/grove) as the multirepo backend.** It is the only
candidate that is maintained, machine-readable, non-interactive, and owns both
halves the brief assigns to the backend — *layout* and *how a task tree is made
and removed* — on a three-repo fixture (PoC below). `multree` was the runner-up
and is documented as the fallback.

- `gitBackEnd` references grove's native layout: a **preset in
  `~/.grove/config.toml`** (`[presets]`, with `repo_dirs` registering the main
  checkouts). The preset is named per project and is generated/updated by the
  kernel at goal setup from the project's declared repo set (`gw preset add` /
  `gw init <dirs>`), never hand-edited. Grove has no committable repo-set file
  (per-repo `.grove.toml` carries only `base_branch`/`setup`), so the preset
  is the native layout artefact the backend resolves.
- **Install:** single static Go binary, MIT, `git` on `PATH` only. Pin by
  version: `GW_VERSION=<tag>` with the release install script (checksum
  verified), or `go install github.com/nicksenap/grove/cmd/gw@<tag>`, or
  `brew install nicksenap/grove/grove`. The bun/TS kernel spawns `gw` as a
  subprocess — no library, no extra runtime.
- **Version check:** `gw --version` prints `gw 1.1.21`; the kernel requires a
  floor of `gw` ≥ 1.1.16, the first release with `list -o json` and `delete
  --stdin` (`status -o jsonl` needs 1.1.17, but the backend never calls it),
  and fails loudly below it at goal setup. PoC ran on 1.1.21. Corrected against
  `plugins/software-factory/docs/multirepo/grove.md` (version floor).
- **Repo-XML DIY path: retires as a mechanism, stays as a declaration.**
  `src/kernel/config/manifest.ts` currently resolves the repo set *and* the
  kernel hand-rolls worktree layout/sweep around it. Under grove, the kernel
  stops owning tree creation/removal; `repos.xml` remains only the committable
  declaration from which the grove preset is generated. The single-repo
  plain-git backend is untouched.

## Who owns what

Per the layering direction in the brief, confirmed by the PoC:

| Operation | Owner |
|---|---|
| Repo-set → preset + `repo_dirs` registration (layout) | **backend** (`gw init`, `gw preset add`) |
| Per-task tree: one branch + one worktree per repo in one directory | **backend** (`gw create -b <branch> -r <repos>`) |
| Combined tree as cwd | **backend** (workspace dir; paths from `gw list -o json`) |
| Tree removal / sweep execution | **backend** (`gw delete --stdin --yes`, `gw prune`) |
| Per-repo goal/task branch names and policy | **kernel** |
| Goal-head sync: merge goal head into task branches | **kernel** (`git merge` in each worktree path from `gw list -o json`; grove's `sync` is rebase-onto-`origin/<base>` and was not usable as-is — see PoC) |
| Combined-tree gates | **kernel** |
| Landing all-or-none with rollback (journal over git refs) | **kernel** (`src/kernel/integrate/landing.ts`) |
| When to sweep (policy) | **kernel**; backend executes |

## Cross-repo atomic ref moves: none

No candidate moves refs atomically across repos. Grove, multree and
workspace-cli all issue per-repo `git` commands; Google `repo` operates on one
checkout tree; submodules record gitlinks in a superproject (atomicity of the
*pointer*, not of the repos' refs); and `git update-ref --stdin` is itself
per-repository, so there is no underlying git primitive to delegate to. **The
kernel keeps landing**, with its existing journal + rollback in
`src/kernel/integrate/landing.ts`.

## Scored matrix

Ops: **L**ayout from native config · **B**ranch per repo · **T**ree (worktree/
CoW) · **G**oal-head merge · **C**wd combined tree · **A**ll-or-none land ·
**S**weep idempotent · **M**achine-readable. ● full ◐ partial ○ none.

| Candidate | L | B | T | G | C | A | S | M | Integration (bun/TS kernel, licence) | Maintenance / reputation (2026-12-01) |
|---|---|---|---|---|---|---|---|---|---|---|
| **grove (`gw`)** nicksenap/grove | ◐ preset in global config.toml, generated | ● `create -b` | ● worktree/repo | ○ `sync` rebases onto origin base | ● one workspace dir | ○ | ● `delete`/`prune` | ● `-o json/jsonl/tsv`, diagnostics on stderr | Static binary; MIT; spawn from bun/TS | 102★, 14 forks, v1.1.21 released 2026-11-14, monthly releases, active issues |
| **multree** gileze33/multree | ◐ YAML profile, global, absolute paths | ● `create` (`--branch`) | ● worktree/repo + reflink CoW prime | ● `update --strategy merge` | ● group dir | ○ | ◐ `destroy` (leaves branch; re-destroy errors) | ○ human tables; state only in `.multree.json` | npm global (`multree-cli` 0.11.2), Node ≥20.6, MIT; no Windows | 2★, no releases, single author, 0.11.x |
| **workspace-cli (`wspace`)** wazootech/workspace-cli | ● `workspace.json`, repo-local, schema v4 | ○ worktrees via plain git | ○ no tree command | ○ | ○ | ○ | ● `sweep` (merged-only, very careful) | ● `check --json`, exit-code contract | Bun-native (JSR `@wazoo/workspace`, compiled binary); MIT | 0★, no releases, single owner |
| **Google `repo`** GerritCodeReview/git-repo | ● manifest XML (`default.xml`), repo-local | ◐ `repo start` | ○ one checkout tree, no per-task worktree-per-repo | ◐ `repo sync` | ◐ checkout dir | ○ | ○ | ◐ `--xml`/`--json` on some commands | Python launcher via curl script; Apache-2.0; version pinning weak | 463★/234 forks, mirrored from Gerrit, decades of use (Android) |
| **git submodules** | ● `.gitmodules`, repo-local | ○ | ◐ submodule checkout | ○ | ● superproject root | ○ gitlinks only | ○ | ○ | Native git, zero install; inverts ownership (superproject pins SHAs) | Git itself |
| **DIY (current repo-XML)** `src/kernel/config/manifest.ts` | ● `repos.xml` | ● kernel | ● kernel (`git worktree`) | ● kernel | ● kernel | ● kernel journal | ● kernel (`worktree/sweep.ts`) | ● kernel JSON | Already paid; full control | This repo |

Google `repo`'s worktree mode is scored: `repo init --worktree` keeps bare
checkouts under `.repo/worktrees/`, but it still yields one client checkout per
project, not a per-task tree, so the row's T stays ○. Corrected against
`plugins/software-factory/docs/multirepo/grove.md` (other backends).

Reading of the matrix: workspace-cli wins layout/machine-readability but owns
none of tree creation, branching or merging — adopting it leaves the kernel
doing the backend's job, i.e. DIY with a checker. Multree matches grove on
ops and beats it on goal-head merge and CoW, but loses on every
integration/reputation axis that matters for a long-lived factory: npm-global
install on a bun kernel, Node-only, no JSON output, global absolute-path
profile, 2 stars, no release train. Repo and submodules do not model
per-repo branches landing independently. DIY already scores full on ops
because the kernel does the work — which is exactly the cost the brief wants
to shed.

## PoC transcript (top two, three-repo fixture)

Fixture: `/tmp/poc3/main/{alpha,beta,gamma}`, each a git repo on `main` with
one commit. Grove 1.1.21 via `go install github.com/nicksenap/grove/cmd/gw@latest`;
multree 0.11.2 via `npm i -g --prefix /tmp/mt multree-cli`.

### grove

```
$ gw init /tmp/poc3/main
ok: Initialized Grove
Found 3 repo(s) in configured directories
$ gw create -b feat/poc -r alpha,beta,gamma
fetching 3 repos...
[1/3] alpha  [2/3] beta  [3/3] gamma
ok: Workspace feat-poc created at /home/slava/.grove/workspaces/feat-poc
$ gw list -o json        # → workspace path + per-repo worktree_path, branch feat/poc
$ gw status feat-poc -o jsonl
{"workspace":"feat-poc","repo":"alpha","path":".../feat-poc/alpha","branch":"feat/poc","status":"clean",...}
$ git -C /tmp/poc3/main/alpha branch -a; git worktree list
+ feat/poc  * main
/tmp/poc3/main/alpha 5372884 [main]
/home/slava/.grove/workspaces/feat-poc/alpha 5372884 [feat/poc]
$ gw sync feat-poc       # after advancing beta's main
warn: beta: could not determine base branch: git default-branch: could not determine default branch
# sync is origin-centric (origin/main) and rebases; with .grove.toml base_branch=main
# it still needs origin/main for ahead/behind. Kernel does goal-head merge itself.
$ echo feat-poc | gw delete --stdin --yes
ok: Workspace feat-poc deleted   # worktrees + branches gone
$ gw --version
gw 1.1.21
```

Grove notes: `gw delete <name>` is destructive and unguarded — it removes the
workspace's worktrees and deletes each repo's branch immediately, with no
confirmation; `--yes` is rejected without `--stdin`. `--stdin --yes` is the
non-interactive form the kernel uses, and it deletes branches too (`create`
never sets `preserve_branch`), so the kernel records each branch tip and
restores the refs after the delete. `doctor` reports workspace health.
`--version` works; there is no `version` subcommand. Corrected against
`plugins/software-factory/docs/multirepo/grove.md` (destructive commands).

### multree

```
$ cat $MULTREE_HOME/default.yaml   # version: 1, worktree_root, default_include: [alpha, beta, gamma], repos.{alpha,beta,gamma}.path, branch_base: main
$ multree create feat-poc
[alpha] creating worktree at /tmp/poc3/mt-wt/feat-poc/alpha (branch: multree/feat-poc)
Preparing worktree (new branch 'multree/feat-poc')
✓ Group "feat-poc" created on branch "multree/feat-poc"
$ multree status feat-poc          # human table, no --json (flags ignored)
$ echo "beta v3" > /tmp/poc3/main/beta/file.txt; git commit   # advance goal head
$ multree update feat-poc --strategy merge
[beta] merge main into worktree  →  ✓ beta (merge)
$ multree destroy feat-poc
[alpha] removing worktree ...  ✓ Group "feat-poc" destroyed
  (branch "multree/feat-poc" left in place; delete manually if no longer needed)
$ multree destroy feat-poc        # again
Group not found: feat-poc         # not idempotent
$ multree --version               # 0.11.2; update notice suppressed when piped/CI
```

The transcript was not re-run after adding `default_include`; multree is not
installed here. multree 0.11.2 refuses `create` without it: "create requires
--include <repo,...>, or set default_include". Corrected against
`plugins/software-factory/docs/multirepo/grove.md` (other backends).

Multree notes: config without `version: 1` fails (`Unsupported config version:
undefined`). `destroy` leaves the branch behind, conflicting with kernel
branch policy unless the kernel deletes it. No machine-readable output — the
kernel would parse tables or read the internal `.multree.json` state file.

## Recommendation for M3

1. Add `gitBackEnd: grove` to the repo config; resolve the layout as the
   grove preset named per project in `~/.grove/config.toml`, generated from
   the declared repo set at goal setup (`gw init <repo dirs>`,
   `gw preset add <project> -r <repos>`), and verify `gw --version` ≥ floor.
2. Backend adapter (new, small): `create` → combined tree + branch;
   `list -o json` → per-repo worktree paths for the kernel's merge/gates;
   `delete --stdin --yes` / `prune` → sweep execution. Kernel keeps branch
   policy, goal-head merge, gates and the landing journal — unchanged.
3. Retire the kernel's hand-rolled multirepo worktree machinery once the
   adapter lands; keep `repos.xml` only as the generated preset's source.

## Concerns

- Grove's layout is machine-global (`~/.grove/config.toml`), not committable;
  preset generation must be deterministic and per-project to avoid collisions
  between projects on one machine. (architect: confirm preset naming scheme)
- `grove` releases move monthly; pin the floor version and re-run this PoC
  on upgrade. (fyi — recorded for M3)
- Multree is the documented fallback if grove's global-config model is
  rejected; switching costs are the adapter's create/list/delete surface.
  (fyi)
