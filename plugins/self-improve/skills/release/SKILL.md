---
name: release
description: Cut a software-factory release from a source checkout of the factory repo — summarize CHANGELOG.unreleased into CHANGELOG.md, remove the unreleased entries, bump the version and open the PR labeled Release. Use when asked to release, publish or cut a new factory version.
---

# Release the factory

Maintainer flow, run from a source checkout of the factory repo (the pack and
release scripts are not shipped inside a released plugin). Release PRs only;
`CHANGELOG.md` is never edited during development.

1. Fresh branch from `main`: `git switch -c release-<version> origin/main`.
2. Read every `CHANGELOG.unreleased/*.md`; pick `<version>` (semver: breaking
   config/CLI change = major, new command or option = minor, fixes = patch).
3. `bun plugins/software-factory/scripts/release-prepare.ts <version>` folds the
   entries into a new `## <version>` section of `CHANGELOG.md`, bumps
   `.claude-plugin/plugin.json` and deletes the folded files (keeps `.gitkeep`).
4. Summarize: rewrite that section by hand into a short user-facing list — merge
   duplicates, drop internals, one sentence plus PR/commit link per breaking
   change. Nothing else in `CHANGELOG.md` changes.
5. Check: `bun plugins/software-factory/scripts/release-check.ts` (version
   bump, changelog section, empty unreleased, pack + smoke of the packed plugin).
6. Commit, push, open the PR with the label: `gh pr create --base main
   --label Release --title "Release <version>" --body "<changelog section>"`.
7. Babysit: required CI job `Release check`, on an up-to-date branch, builds,
   smokes and uploads the packed tarball as the `release` artifact on the PR —
   download and inspect it; checks green and an admin-authored (or admin-approved)
   PR auto-merges; `release.yml` then publishes that prebuilt artifact and tags
   the merge commit `v<version>` — never rebuilding `main`. A scheduled
   reconciler covers bot auto-merges (which emit no post-merge event) and
   publishes whenever main's version is untagged, so allow a few minutes.
8. Verify: `gh release view v<version>`; the tarball unpacks and
   `bun <dir>/bin/factory.js --help` runs.

Never tag or publish by hand; never add the label to a PR that does not follow
steps 3–5.
