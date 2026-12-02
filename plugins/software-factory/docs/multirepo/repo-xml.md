# The repo-xml backend

`repo-xml` is the multi-repo layout selected in `.factory/repo.yaml`:

```yaml
gitBackEnd: { name: repo-xml, layout: repos.xml }
```

See [configuring.md](configuring.md) for the config in context.

`layout` is a repo-relative path to a repo manifest. The manifest's project
checkouts are siblings of the manifest repo: the workspace root is that repo's
parent, and `<project path>` is workspace-relative. The manifest repo must list
itself as a project.

```xml
<?xml version="1.0" encoding="UTF-8"?>
<manifest>
  <default revision="main" />
  <project name="app" path="app" />
  <project name="lib" path="lib" revision="release" />
</manifest>
```

## What the layout owns

- Each project gets the goal's integration branch and one task worktree per
  project under `<worktreeRoot>/<goal>-tasks/<slug>/<repo id>/`.
- Goal artifacts, sessions and kernel records stay in the manifest repo.
- Task gates run once in the combined parent; pre-flight checks every project's
  roots and base branch, and records base gates per project.
- Containment refuses a change outside the listed worktrees, and a branch
  switch in any of them.

## Manifest subset

The parser reads `manifest`, `remote`, `default` and `project`. A project's
`revision` overrides the manifest default. Project paths must stay inside the
workspace; absolute paths, `~` and `..` are config errors, as is a project that
names a checkout another project already names. Elements outside this subset
(notably `include`) are config errors, so nothing hides a repo from the launch.

A one-project manifest is still a multi-repo layout: prompts name that project's
worktree, and the single-repo `git` layout stays the default when `gitBackEnd`
is absent or `git`.
