# Configuring single-repo and repo-xml

One key in `.factory/repo.yaml` picks the layout: `gitBackEnd` (absent or
`git` is one repo, `{ name: repo-xml, layout }` is a workspace). Most other
`repo.yaml` keys mean the same in every mode — the exceptions are the
`artifactRoot` default and `artifacts.backend: same-repo`, which is refused
for multi-repo (see below); `src/kernel/config/repo-schema.ts` is the closed
list, and an unknown key is a config error.

## Single repo

```yaml
baseBranch: main
# gitBackEnd: git   # the default; may be omitted
```

- Point the factory at the repo, checked out on `baseBranch`. Task worktrees
  are cut from the goal head of this repo alone; the task tree is the single
  worktree.
- Keys: `baseBranch` (default `main`), `gitBackEnd: git`,
  `artifactRoot` (default `.factory/artifacts`), `artifacts.backend`
  (`folder`/`same-repo`/`git-repo`), `gates`, plus the full key list below.
- Goal state: folder artifacts default into `artifactRoot` inside the repo;
  records and sessions already live under `<worktreeRoot>` outside it.
- Gates: one short command per gate id, run in the task worktree; write them
  as worktree-relative paths (`format` and `codingRules` take no `..`, `~`, or
  absolute path; a gate `env` value may be any string — a relative one is
  created per worktree and exported absolute, an absolute one passes to the
  command as written). Each gate's wall is `timeoutSec` seconds (default
  900); optional positive `windowsTimeoutSec` overrides it only on Windows.
  On Windows that override is also exported to the gate command as
  `FACTORY_GATE_DEADLINE_AT_MS` (epoch ms), so a runner can budget against
  the same wall the kernel enforces.

## repo-xml workspace

Point the factory at the workspace root. `repo-xml` covers both on-disk
shapes: a plain folder, or a git folder (a repo whose only commit tracks the
factory config and layout, like an umbrella). The manifest lists every project;
a launch from a manifest repo instead is the compatibility note at the bottom.

```yaml
baseBranch: main
gitBackEnd: { name: repo-xml, layout: .factory/repos.xml }
```

```xml
<?xml version="1.0" encoding="UTF-8"?>
<manifest>
  <default revision="main" />
  <project name="app" path="a/b/app" primary="true" />
  <project name="lib" path="lib" revision="release" />
</manifest>
```

- `layout` is a repo-relative path (no absolute, `~`, or `..`); in a workspace
  launch the workspace root is the launch dir and project `path`s are
  workspace-relative (nested `a/b/app` allowed; default `path` is the
  `name`). In a repo launch it is resolved in the manifest repo.
- Check each project out on its base branch: its `revision`, else the
  `<default>` revision. Pre-flight checks every project's roots and base
  branch. In a workspace launch, `primary="true"` (one project at most) names
  the primary repo, and the default is the first project. In a repo launch
  the manifest repo is the primary, and `primary="true"` on any other project
  is a config error.
- Manifest subset: only `manifest`, `remote`, `default`, `project` elements
  (`include` is an error); `<remote name fetch?>`, `<default revision? remote?>`
  (at most one, its `remote` must name a declared remote, remote names are
  unique), `<project name path? revision? upstream? primary?>`. `path` must
  stay inside the workspace (no absolute, `~`, `..`) and no two projects share
  a checkout.
- Goal state lives outside every checkout by default: folder artifacts under
  `<worktreeRoot>/artifacts`, records under `<worktreeRoot>/.records`, sessions
  under `<worktreeRoot>/.sessions`. `same-repo` is invalid here because store
  landing commits reach only the primary repo. Task worktrees live under
  `<worktreeRoot>/<goal>-tasks/<slug>/`, one per repo, mirrored to each
  repo's workspace-relative path (`app`, `a/b/app`, `lib`, …).
- Gates run once in that combined parent; write gate commands against the
  mirrored tree (`cd a/b/app && …`), so a command written against the
  workspace runs unchanged there.
- Keys: `baseBranch`, `gitBackEnd` (object), `artifactRoot`, `artifacts`,
  `gates`, `commitMessageTemplate`, plus the full key list below. Only the
  manifest repo's (or workspace's) `.factory/repo.yaml` is loaded for a goal —
  a sibling repo's `repo.yaml` is never read. When `commitMessageTemplate` is
  set, it is rendered once per landing and used verbatim for every changed
  repo's squash commit (including steward-resolved landings); absent, every
  changed repo keeps `factory: merge {{taskSlug}}`. `artifactRoot` in multi-repo is an
  override, not just the default: without it (or left at the single-repo
  default `.factory/artifacts`) folder artifacts live under
  `<worktreeRoot>/artifacts`; a non-default value (e.g. `custom-artifacts`)
  is resolved against the launch root (the workspace root in a workspace
  launch), so it becomes `<workspace>/custom-artifacts`. Details:
  [repo-xml.md](repo-xml.md).

## Manifest-repo launch

Compatibility note: launching from the manifest repo itself (rather than a workspace root where projects are plain or git-folder checkouts) still works — check each project out on its base branch and point the factory at that repo; the manifest must list that repo as a project, that repo is the primary, and `primary="true"` on any other project is a config error. The retired `manifest:` key and `grove` backend are rejected.

## Full `repo.yaml` keys (closed set)

`baseBranch` (default `main`), `gitBackEnd`, `artifactRoot` (default
`.factory/artifacts`; multi-repo override as above), `artifacts` (`backend` `folder`/`same-repo`/`git-repo`,
optional `root`, `remote` only for `git-repo`), `identity` (`name`, `email`),
`setup` (commands), `devPipeline`, `gates` (each: `id`, `command`,
optional `semaphores`, `timeoutSec`, `windowsTimeoutSec`, `advisory`,
`tier` `fast`/`slow`, `describe`, `env`, `format` with
`junit`/`ctrf`/`sarif`/`regex{pattern, tool?, rule?, severity?}`/`noise`),
`semaphores`, `requireGates` (default `true`),
`codingRules`, `parkRoutes` (per cause: `action`, `reason`, `exception`),
`cleanliness` (`maxFileSizeBytes`, `allowedExtensions`, `allowedFiles`),
`containment` (`ignore`, `ignoreDefaults`),
`commitMessageTemplate` (supports `{{taskSlug}}`, `{{taskShortDescription}}`,
`{{shortAgenticDescriptionOfChanges}}`, `{{relatedIntentSlugs}}` comma-separated,
and `\n` escapes; unknown `{{param}}` fails load; manifest repo only).
`gitBackEnd.name` is `repo-xml`; `layout` is repo-relative.
