# The repo-xml backend

`repo-xml` is the multi-repo layout selected in `.factory/repo.yaml`:

```yaml
gitBackEnd: { name: repo-xml, layout: .factory/repos.xml }
```

See [configuring.md](configuring.md) for the config in context.

`layout` is a repo-relative path to a repo manifest. In a workspace launch the
workspace root is the launch dir and `<project path>` is workspace-relative
(nested `a/b/app` allowed; default `path` is the project `name`). In a repo
launch the workspace root is the manifest repo's parent and `<project path>`
is relative to that parent.

```xml
<?xml version="1.0" encoding="UTF-8"?>
<manifest>
  <default revision="main" />
  <project name="app" path="a/b/app" primary="true" />
  <project name="lib" path="lib" revision="release" />
</manifest>
```

## What the layout owns

- Each project gets the goal's integration branch `factory/<goal>` and one
  task worktree per project under `<worktreeRoot>/<goal>-tasks/<slug>/`,
  mirrored to the project's workspace-relative path (`app`, `a/b/app`,
  `lib`, …) — not a per-repo id segment.
- Goal artifacts, sessions and kernel records live under `<worktreeRoot>`
  (`artifacts/<goal>`, `.records`, `.sessions`), outside every checkout.
- Task gates run once in the combined parent; pre-flight checks every
  project's roots and base branch, and records base gates per project.
- Containment parks on a task branch switch or a combined-parent write outside
  the listed worktrees, and records unexplained shared-surface moves as
  `outside-change` incidents.

## Manifest subset

The parser reads `manifest`, `remote`, `default` and `project`. A project's
`revision` overrides the manifest default. Project paths must stay inside the
workspace; absolute paths, `~` and `..` are config errors, as is a project that
names a checkout another project already names. Zero `<project>` elements is
a config error. Zero or one `<default>` is allowed (more than one is an
error; its `remote`, if any, must name a declared `<remote>`), remote names
are unique, and at most one `<project primary="true">` applies — in a
workspace launch it, or the first project, is the primary; in a repo launch
the manifest repo is the primary and `primary="true"` on any other project
is a config error.
Elements outside this subset (notably `include`) are config errors, so nothing
hides a repo from the launch.

A one-project manifest is still a multi-repo layout: prompts name that project's
worktree, and the single-repo `git` layout stays the default when `gitBackEnd`
is absent or `git`.
