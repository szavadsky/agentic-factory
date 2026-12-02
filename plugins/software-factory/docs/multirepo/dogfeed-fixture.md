# The multirepo dogfeed fixture

`factory rotate fixture multirepo --dir <umbrella> [--repo <self checkout>]`
builds, outside every checkout, the umbrella that the repo-mode dimension's
`multi` value targets. It is a plain directory laid out as a
[repo-xml](repo-xml.md) workspace:

```
<umbrella>/
  .factory/repo.yaml   gitBackEnd: repo-xml, layout .factory/repos.xml
  .factory/repos.xml   projects: self (primary), dummy-a, dummy-b
  self/                clone of the self checkout's `main`
  dummy-a/ dummy-b/    one-commit git repos on `main`
```

- `--dir` inside any git worktree (the live checkout or a task worktree) is
  refused; nothing is written.
- A second run with nothing new upstream changes nothing. When the self
  checkout's `main` has moved, the clone's `main` is fast-forwarded; the dummy
  repos and every other branch are left alone. A clone whose `main` is ahead
  (landed work) or checked out on another branch is never reset; the latter is
  an error.
- The fixture rewrites `.factory/repo.yaml` and `.factory/repos.xml` when they
  differ from the shipped content; edit those only through the fixture.
- The clone's `origin` push URL is disabled, so landed code cannot reach the
  live checkout by accident.
- The umbrella has no `run.yaml`. Launch with `--repo <umbrella>` plus the
  run config of the rotation (`--run-config`); that is how a rotation selects
  repo mode `multi`. Validate the same pair before launching:
  `factory validate --repo <umbrella> --run-config <rendered child>`.

Task merges land on the clone's own `factory/<goal>` branches in `self/`.

## Returning landed code to `main` (operator step, not automated)

The factory never pushes to the live checkout. After a goal lands in the
umbrella, the operator brings the work back by hand from the live checkout:

```
git fetch <umbrella>/self factory/<goal>
git merge --ff-only FETCH_HEAD   # or review and cherry-pick
```

Then re-run the fixture to fast-forward the clone's `main` to the result.
