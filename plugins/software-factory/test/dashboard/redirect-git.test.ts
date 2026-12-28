import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { commitAll } from "../../src/core/git/commit.js";
import {
  DASHBOARD_REDIRECT_REL_PATH,
  PrivateArtifactError,
  isPrivateArtifact,
} from "../../src/core/git/private-artifacts.js";
import { Repo } from "../../src/core/git/repo.js";
import { writeRedirectPage } from "../../src/dashboard/redirect.js";
import { startDashboardServer } from "../../src/dashboard/server.js";
import { createArtifactStore } from "../../src/kernel/store-backend.js";
import { createTmpRepo } from "../helpers/tmp-repo.js";
import {
  bareFiles,
  makeBackendGoal,
  removeGoal,
  tempGoalPaths,
  tracked,
} from "../kernel/backend-helpers.js";
import { freePortRange } from "./helpers.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop()!;
    await cleanup();
  }
});

function cookiePair(setCookie: string | null): string {
  expect(setCookie).toBeTruthy();
  return setCookie!.split(";")[0]!;
}

describe("dashboard redirect token git exclusion", () => {
  it("treats the redirect page as a private artifact", () => {
    expect(isPrivateArtifact(DASHBOARD_REDIRECT_REL_PATH)).toBe(true);
    expect(isPrivateArtifact(`demo/${DASHBOARD_REDIRECT_REL_PATH}`)).toBe(true);
  });

  it("keeps dashboard-open.html out of manual `git add -A` and mechanical commits while reaching the dashboard", async () => {
    const repo = createTmpRepo();
    cleanups.push(() => repo.cleanup());
    const goalDir = path.join(repo.dir, ".factory", "artifacts", "demo");
    const recordsDir = path.join(repo.dir, ".factory", "records", "demo");
    fs.mkdirSync(goalDir, { recursive: true });
    fs.mkdirSync(recordsDir, { recursive: true });
    // Simulate a legacy or user-owned .gitignore that does not list dashboard-open.html.
    repo.writeFile(".factory/artifacts/.gitignore", "sessions/\nlogs/\n");
    repo.writeFile(".factory/artifacts/demo/plan.md", "# Plan\n");
    repo.commit("legacy gitignore");

    const range = await freePortRange(2);
    const first = await startDashboardServer({
      goal: "demo",
      goalDir,
      recordsDir,
      config: { host: "127.0.0.1", ...range },
    });
    cleanups.push(() => first.stop());

    expect(fs.existsSync(first.redirectPath)).toBe(true);
    const redirectHtml = fs.readFileSync(first.redirectPath, "utf8");
    expect(redirectHtml).toContain(first.token);
    if (process.platform !== "win32") {
      expect(fs.statSync(first.redirectPath).mode & 0o777).toBe(0o600);
    }

    // Opening the redirect URL from the goal folder reaches the dashboard.
    const urlMatch = redirectHtml.match(
      /http:\/\/127\.0\.0\.1:\d+\/\?token=[^"'<\s]+/,
    );
    expect(urlMatch).toBeTruthy();
    const firstRes = await fetch(urlMatch![0], { redirect: "manual" });
    expect(firstRes.status).toBe(302);
    const health = await fetch(`http://127.0.0.1:${first.port}/api/health`, {
      headers: { Cookie: cookiePair(firstRes.headers.get("set-cookie")) },
    });
    expect(health.status).toBe(200);

    // Whole-tree staging from repo root and goalDir never stages the redirect page.
    fs.writeFileSync(path.join(goalDir, "notes.md"), "keep\n", "utf8");
    repo.git(["add", "-A"]);
    const stagedFromRoot = repo
      .git(["diff", "--cached", "--name-only"])
      .stdout.trim();
    expect(stagedFromRoot).toContain(".factory/artifacts/demo/notes.md");
    expect(stagedFromRoot).not.toContain(DASHBOARD_REDIRECT_REL_PATH);
    repo.git(["reset", "-q"]);

    repo.git(["add", "-A"], { cwd: goalDir });
    const stagedFromGoal = repo
      .git(["diff", "--cached", "--name-only"])
      .stdout.trim();
    expect(stagedFromGoal).toContain(".factory/artifacts/demo/notes.md");
    expect(stagedFromGoal).not.toContain(DASHBOARD_REDIRECT_REL_PATH);
    repo.git(["reset", "-q"]);

    // Relaunch rewrites the token and keeps the exclude entry idempotent.
    await first.stop();
    const second = await startDashboardServer({
      goal: "demo",
      goalDir,
      recordsDir,
      config: { host: "127.0.0.1", ...range },
    });
    cleanups.push(() => second.stop());
    const secondHtml = fs.readFileSync(second.redirectPath, "utf8");
    expect(second.token).not.toBe(first.token);
    expect(secondHtml).toContain(second.token);
    expect(secondHtml).not.toContain(first.token);

    const excludePath = path.resolve(
      repo.dir,
      repo.git(["rev-parse", "--git-path", "info/exclude"]).stdout.trim(),
    );
    const lines = fs
      .readFileSync(excludePath, "utf8")
      .split(/\r?\n/)
      .filter((line) => line.includes(DASHBOARD_REDIRECT_REL_PATH));
    expect(lines).toEqual([
      `.factory/artifacts/demo/${DASHBOARD_REDIRECT_REL_PATH}`,
    ]);

    // Mechanical commitAll refuses a force-staged redirect page.
    repo.git(["add", "-f", first.redirectPath]);
    await expect(
      commitAll(
        new Repo({ mainRoot: repo.dir, worktreeRoot: repo.dir }),
        repo.dir,
        "mechanical commit",
      ),
    ).rejects.toBeInstanceOf(PrivateArtifactError);
  });

  it("refuses loudly when dashboard-open.html is tracked or negated by .gitignore", async () => {
    const trackedRepo = createTmpRepo();
    cleanups.push(() => trackedRepo.cleanup());
    const trackedGoalDir = path.join(trackedRepo.dir, "artifacts", "demo");
    const trackedRecordsDir = path.join(trackedRepo.dir, "records", "demo");
    fs.mkdirSync(trackedRecordsDir, { recursive: true });
    trackedRepo.writeFile(
      `artifacts/demo/${DASHBOARD_REDIRECT_REL_PATH}`,
      "<html>tracked placeholder</html>\n",
    );
    trackedRepo.commit("accidentally tracked redirect");

    const trackedRange = await freePortRange(2);
    await expect(
      startDashboardServer({
        goal: "demo",
        goalDir: trackedGoalDir,
        recordsDir: trackedRecordsDir,
        config: { host: "127.0.0.1", ...trackedRange },
      }),
    ).rejects.toThrow(/tracked in git/i);
    expect(
      fs.readFileSync(
        path.join(trackedGoalDir, DASHBOARD_REDIRECT_REL_PATH),
        "utf8",
      ),
    ).toBe("<html>tracked placeholder</html>\n");

    const negatedRepo = createTmpRepo();
    cleanups.push(() => negatedRepo.cleanup());
    const negatedGoalDir = path.join(negatedRepo.dir, "artifacts", "demo");
    const negatedRecordsDir = path.join(negatedRepo.dir, "records", "demo");
    fs.mkdirSync(negatedGoalDir, { recursive: true });
    fs.mkdirSync(negatedRecordsDir, { recursive: true });
    negatedRepo.writeFile(
      "artifacts/demo/.gitignore",
      `!${DASHBOARD_REDIRECT_REL_PATH}\n`,
    );
    negatedRepo.commit("negating gitignore");

    const negatedRange = await freePortRange(2);
    await expect(
      startDashboardServer({
        goal: "demo",
        goalDir: negatedGoalDir,
        recordsDir: negatedRecordsDir,
        config: { host: "127.0.0.1", ...negatedRange },
      }),
    ).rejects.toThrow(/not ignored by git/i);
    expect(
      fs.existsSync(path.join(negatedGoalDir, DASHBOARD_REDIRECT_REL_PATH)),
    ).toBe(false);
  });

  it("handles special characters, nested relPaths and concurrent writes in one repo", async () => {
    const repo = createTmpRepo();
    cleanups.push(() => repo.cleanup());
    const goalDirs = [
      path.join(repo.dir, "goals", "goal [a] 1"),
      path.join(repo.dir, "goals", "goal #2"),
      path.join(repo.dir, "goals", "goal-3"),
    ];
    const written = await Promise.all([
      writeRedirectPage(goalDirs[0]!, {
        goal: "a",
        url: "http://127.0.0.1:4340/?token=t1",
        host: "127.0.0.1",
        port: 4340,
      }),
      writeRedirectPage(goalDirs[1]!, {
        goal: "b",
        url: "http://127.0.0.1:4341/?token=t2",
        host: "127.0.0.1",
        port: 4341,
      }),
      writeRedirectPage(
        goalDirs[2]!,
        {
          goal: "c",
          url: "http://127.0.0.1:4342/?token=t3",
          host: "127.0.0.1",
          port: 4342,
        },
        "sub/open.html",
      ),
    ]);
    for (const file of written) {
      expect(fs.existsSync(file)).toBe(true);
    }
    repo.writeFile("goals/sentinel.txt", "ok\n");
    repo.git(["add", "-A"]);
    const staged = repo.git(["diff", "--cached", "--name-only"]).stdout.trim();
    expect(staged).toBe("goals/sentinel.txt");
  });

  it("excludes dashboard-open.html from git-repo and same-repo artifact commits even with a legacy .gitignore", async () => {
    const sameRepo = await makeBackendGoal("same-repo");
    const gitRepo = await makeBackendGoal("git-repo");
    try {
      expect(
        fs.readFileSync(
          path.join(sameRepo.repo.dir, ".factory/artifacts/.gitignore"),
          "utf8",
        ),
      ).toContain(DASHBOARD_REDIRECT_REL_PATH);
      expect(
        fs.readFileSync(path.join(gitRepo.storeRoot!, ".gitignore"), "utf8"),
      ).toContain(DASHBOARD_REDIRECT_REL_PATH);

      // Even if a legacy .gitignore omits dashboard-open.html, the store writer skips it.
      sameRepo.repo.writeFile(
        ".factory/artifacts/.gitignore",
        "sessions/\nlogs/\n",
      );
      sameRepo.repo.writeFile(
        `.factory/artifacts/demo/${DASHBOARD_REDIRECT_REL_PATH}`,
        "<html>secret-token</html>\n",
      );
      const sameStore = createArtifactStore(tempGoalPaths(sameRepo.repo), {});
      await sameStore.writeFile("after.txt", "committed\n");
      expect(tracked(sameRepo.repo)).toContain(
        ".factory/artifacts/demo/after.txt",
      );
      expect(tracked(sameRepo.repo)).not.toContain(
        `.factory/artifacts/demo/${DASHBOARD_REDIRECT_REL_PATH}`,
      );

      fs.writeFileSync(
        path.join(gitRepo.storeRoot!, ".gitignore"),
        "sessions/\nlogs/\n",
        "utf8",
      );
      fs.writeFileSync(
        path.join(gitRepo.storeRoot!, "demo", DASHBOARD_REDIRECT_REL_PATH),
        "<html>secret-token</html>\n",
        "utf8",
      );
      const gitStore = createArtifactStore(tempGoalPaths(gitRepo.repo), {});
      await gitStore.writeFile("after.txt", "committed\n");
      const files = bareFiles(gitRepo.bare!);
      expect(files).toContain("demo/after.txt");
      expect(files).not.toContain(`demo/${DASHBOARD_REDIRECT_REL_PATH}`);
    } finally {
      removeGoal(sameRepo);
      removeGoal(gitRepo);
    }
  });
});
