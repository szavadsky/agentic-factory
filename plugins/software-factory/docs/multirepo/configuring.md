# Configuring single-repo and repo-xml

One key in `.factory/repo.yaml` picks the layout: `gitBackEnd`. The other
`repo.yaml` keys (`baseBranch`, `gates`, `artifactRoot`, ...) mean the same in
every mode; `src/kernel/config/repo-schema.ts` is the closed list, and an unknown key is a
config error.

Common to all modes: point the factory at the **primary repo** (or workspace
root), the one that carries `.factory/repo.yaml`. Each repo's goal checkout is on
`factory/<goal>`. For single-repo projects, default folder artifacts live under
`artifactRoot` (`.factory/artifacts`) in the repo; for multi-repo backends,
default folder artifacts live outside every checkout under
`<worktreeRoot>/artifacts` beside sessions and kernel records, and `same-repo`
is invalid because store landing commits reach only the primary repo. Goal
setup creates the same-named `factory/<goal>` ref in every other repo; landing
advances it in each repo a task changed, all or none.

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

## The layout key

`gitBackEnd.name` is `repo-xml`; `layout` is a path relative to the
primary repo root (no absolute, `~` or `..`). The retired `manifest:` key is
rejected.

## Where goal state lives

For multi-repo mode (`repo-xml`), goal state lives outside every
repo checkout by default: folder artifacts live under `<worktreeRoot>/artifacts`
beside `.records` and `.sessions`. Task worktrees live under
`<worktreeRoot>/<goal>-tasks/<slug>/`, one per repo. For single-repo `git`,
folder artifacts default to `artifactRoot` (`.factory/artifacts`).
