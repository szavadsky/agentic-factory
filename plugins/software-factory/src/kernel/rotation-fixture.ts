/**
 * The external multirepo umbrella for dogfeeding the repo-mode dimension: a
 * plain directory holding a clone of the self repo and two dummy repos, laid
 * out as a `repo-xml` workspace. Everything lives outside the live checkout.
 */

import fs from "node:fs";
import path from "node:path";
import { git } from "../core/git/exec.js";
import type { MultirepoFixtureReport } from "./rotation-types.js";

const SELF_NAME = "self";
const DUMMY_NAMES = ["dummy-a", "dummy-b"] as const;
const BASE_BRANCH = "main";

const REPOS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<manifest>
  <default revision="${BASE_BRANCH}" />
  <project name="${SELF_NAME}" path="${SELF_NAME}" primary="true" />
${DUMMY_NAMES.map((name) => `  <project name="${name}" path="${name}" />`).join("\n")}
</manifest>
`;

// Setup runs in every project's worktree, so the install is guarded to the self clone:
// a no-op in the dummy repos, and a failed install fails the setup there (never `|| true`).
// Gates run from each repo's own root (base gates) and from the combined task parent,
// so each gate resolves the self clone's package from either root and no-ops in a dummy repo.
const REPO_YAML = `baseBranch: ${BASE_BRANCH}
gitBackEnd:
  name: repo-xml
  layout: .factory/repos.xml
setup:
  - >-
    sh -c 'if test -d plugins/software-factory; then bun install --cwd plugins/software-factory --frozen-lockfile --silent; fi'
gates:
  - id: typecheck
    command: >-
      sh -c 'if test -d plugins/software-factory; then PKG=plugins/software-factory; elif test -d ${SELF_NAME}/plugins/software-factory; then PKG=${SELF_NAME}/plugins/software-factory; else exit 0; fi; cd "$PKG" && exec bun run typecheck'
  - id: tests
    command: >-
      sh -c 'if test -d plugins/software-factory; then PKG=plugins/software-factory; elif test -d ${SELF_NAME}/plugins/software-factory; then PKG=${SELF_NAME}/plugins/software-factory; else exit 0; fi; cd "$PKG" && exec bun scripts/run-tests-cached.ts --suite fast'
    timeoutSec: 900
`;

function writeIfChanged(file: string, body: string, changes: string[]): void {
  const existing = fs.existsSync(file)
    ? fs.readFileSync(file, "utf8")
    : undefined;
  if (existing === body) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body, "utf8");
  changes.push(`${existing === undefined ? "wrote" : "updated"} ${file}`);
}

/** The nearest existing ancestor of `target`, `target` itself when it exists. */
function nearestExisting(target: string): string {
  let dir = path.resolve(target);
  while (!fs.existsSync(dir)) dir = path.dirname(dir);
  return fs.realpathSync(dir);
}

async function refuseInsideWorktree(dir: string): Promise<void> {
  const probe = nearestExisting(dir);
  const top = await git(probe, ["rev-parse", "--show-toplevel"], {
    allowFail: true,
  });
  if (top.code === 0) {
    throw new Error(
      `--dir ${dir} is inside the git worktree ${top.stdout}; the fixture must live outside every checkout`,
    );
  }
}

async function ensureDummyRepo(
  dir: string,
  name: string,
  changes: string[],
): Promise<void> {
  const repo = path.join(dir, name);
  if (fs.existsSync(path.join(repo, ".git"))) return;
  if (fs.existsSync(repo)) {
    throw new Error(`${repo} exists but is not a git repo`);
  }
  fs.mkdirSync(repo, { recursive: true });
  await git(repo, ["init", "-b", BASE_BRANCH]);
  fs.writeFileSync(
    path.join(repo, "README.md"),
    `# ${name}\n\nA dummy repo of the multirepo dogfeed fixture.\n`,
    "utf8",
  );
  await git(repo, ["add", "README.md"]);
  await git(repo, ["commit", "-m", `${name}: initial commit`]);
  changes.push(`created ${repo}`);
}

/** Clones the self repo's `main` on first use; later runs only fast-forward its `main`. */
async function ensureSelfClone(
  dir: string,
  selfGitDir: string,
  changes: string[],
): Promise<void> {
  const clone = path.join(dir, SELF_NAME);
  if (!fs.existsSync(path.join(clone, ".git"))) {
    if (fs.existsSync(clone)) {
      throw new Error(`${clone} exists but is not a git repo`);
    }
    await git(dir, ["clone", "--branch", BASE_BRANCH, selfGitDir, clone]);
    // Landed work stays in the clone; the live checkout is never pushed to.
    await git(clone, ["remote", "set-url", "--push", "origin", "no-push"]);
    changes.push(`cloned ${selfGitDir} into ${clone}`);
    return;
  }
  const branch = await git(clone, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (branch.stdout !== BASE_BRANCH) {
    throw new Error(
      `${clone} is on "${branch.stdout}", expected "${BASE_BRANCH}"; check it out before updating the fixture`,
    );
  }
  const liveMain = (
    await git(clone, ["ls-remote", "origin", `refs/heads/${BASE_BRANCH}`])
  ).stdout.split(/\s/)[0];
  if (!liveMain) {
    throw new Error(`${selfGitDir} has no ${BASE_BRANCH} branch`);
  }
  const upToDate = await git(
    clone,
    ["merge-base", "--is-ancestor", liveMain, "HEAD"],
    { allowFail: true },
  );
  if (upToDate.code === 0) return;
  await git(clone, ["fetch", "origin", BASE_BRANCH]);
  await git(clone, ["merge", "--ff-only", "FETCH_HEAD"]);
  changes.push(`fast-forwarded ${clone} ${BASE_BRANCH} to ${liveMain}`);
}

/**
 * Creates or fast-forwards the umbrella under `dir`, cloning the self repo
 * that `selfRepo` (any path inside it) belongs to. Refuses a `dir` inside a
 * git worktree. A second run with nothing new upstream changes nothing.
 */
export async function ensureMultirepoFixture(opts: {
  dir: string;
  selfRepo: string;
}): Promise<MultirepoFixtureReport> {
  const dir = path.resolve(opts.dir);
  await refuseInsideWorktree(dir);
  const common = await git(path.resolve(opts.selfRepo), [
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ]);
  const changes: string[] = [];
  fs.mkdirSync(dir, { recursive: true });
  await ensureSelfClone(dir, common.stdout, changes);
  for (const name of DUMMY_NAMES) await ensureDummyRepo(dir, name, changes);
  writeIfChanged(path.join(dir, ".factory/repos.xml"), REPOS_XML, changes);
  writeIfChanged(path.join(dir, ".factory/repo.yaml"), REPO_YAML, changes);
  return { dir, changes };
}
