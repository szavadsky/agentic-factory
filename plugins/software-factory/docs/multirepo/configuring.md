# Configuring single-repo, repo-xml and grove

One key in `.factory/repo.yaml` picks the layout: `gitBackEnd`. The other
`repo.yaml` keys (`baseBranch`, `gates`, `artifactRoot`, ...) mean the same in
every mode; `src/kernel/config/repo-schema.ts` is the closed list, and an unknown key is a
config error.

Common to all modes: point the factory at the **primary repo**, the one that
carries `.factory/repo.yaml`. Its goal checkout is on `factory/<goal>`, and the
goal's artifacts, sessions and kernel records live there. Goal setup creates
the same-named `factory/<goal>` ref in every other repo; landing advances it in
each repo a task changed, all or none.

## Single repo

```yaml
baseBranch: main
# gitBackEnd: git   # the default; may be omitted
```

- Point the factory at the repo, checked out on `baseBranch`.
- Task worktrees are cut from the goal head of this repo alone.

## repo-xml

```yaml
baseBranch: main
gitBackEnd: { name: repo-xml, layout: repos.xml }
```

```xml
<manifest>
  <default revision="main" />
  <project name="app" path="app" />
  <project name="lib" path="lib" revision="release" />
</manifest>
```

- Point the factory at the manifest repo (`app` here). The workspace root is
  its parent; every `<project path>` is a sibling checkout there, and the
  manifest repo must list itself.
- Check each project out on its base branch: its `revision`, else the
  `<default>` revision. Pre-flight checks every project's roots and base
  branch.
- Layout rules: only `manifest`, `remote`, `default` and `project` elements
  (`include` is an error); paths stay inside the workspace (no absolute, `~` or
  `..`) and no two projects share a checkout.

Details: [repo-xml.md](repo-xml.md).

## grove

```yaml
baseBranch: main
gitBackEnd: { name: grove, layout: grove.toml }
```

```toml
repo_dirs = [".."]

[presets.demo]
repos = ["app", "lib", "backend"]
```

- Install `gw` at 1.1.16 or later, pinned by tag (`go install
  github.com/nicksenap/grove/cmd/gw@v1.1.21`). `git` is the only other
  dependency.
- Point the factory at the repo that carries the layout, with the other
  checkouts under `repo_dirs`, each on its base branch.
- Layout rules: `repo_dirs` is non-empty with existing directories; exactly one
  preset; its repo names resolve by checkout basename (three levels deep,
  skipping dot-directories, `node_modules`, `__pycache__`, and refusing a name
  two dirs both hold); the preset names the layout's own repo.

Details: [grove.md](grove.md).

## The layout key

`gitBackEnd.name` is `repo-xml` or `grove`; `layout` is a path relative to the
primary repo root (no absolute, `~` or `..`). The retired `manifest:` key is
rejected.

## Where goal state lives

In the primary repo only: under `artifactRoot` (default `.factory/artifacts`)
plus the goal's sessions and records. Task worktrees live under
`<worktreeRoot>/<goal>-tasks/<slug>/`, one per repo for the multi-repo modes.
Grove additionally keeps a per-goal home at
`<worktreeRoot>/.factory-runtime/grove/<goal>`.
