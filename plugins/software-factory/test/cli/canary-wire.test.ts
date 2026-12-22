import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { runDispatch } from "./capture-helpers.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { createTmpRepo, type TmpRepo } from "../helpers/tmp-repo.js";

function canaryRepo(): TmpRepo {
  const repo = createTmpRepo();
  const base = path.basename(repo.dir);
  repo.writeFile(
    ".factory/repo.yaml",
    yaml.stringify({ baseBranch: "main", artifactRoot: ".factory/artifacts" }),
  );
  repo.writeFile(
    ".factory/run.yaml",
    [
      "aliases:",
      "  implementer: { harness: fake, model: fake-impl }",
      "harnesses:",
      "  fake:",
      "    binary: /bin/true",
      '    compaction: { enabled: false, reason: "the fake keeps no sessions" }',
      "semaphores: [{ name: overall, max: 1 }]",
      "limits: { iterations: 1, overallSemaphore: overall }",
      `worktreeRoot: ../${base}-wt`,
      `sessions: { dir: ../${base}-sessions, keepRuns: 1, retention: short }`,
      "",
    ].join("\n"),
  );
  repo.commit("factory config");
  return repo;
}

function stagedPaths(cwd: string): { task: string; map: string } {
  const root = path.dirname(cwd);
  return {
    task: path.join(root, "artifacts", "tasks", "canary.md"),
    map: path.join(root, "records", "canary", "outcome", "context-map.md"),
  };
}

describe("factory canary wire", () => {
  it("stages the task file and context map outside the worktree and passes the wire outcome path", async () => {
    const repo = canaryRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      let taskText = "";
      let mapText = "";
      harness.script(
        (req) => {
          if (req.outcomePath !== undefined) {
            const root = path.dirname(req.cwd);
            const staged = stagedPaths(req.cwd);
            expect(path.relative(req.cwd, staged.task)).toMatch(/^\.\./);
            expect(path.relative(req.cwd, staged.map)).toMatch(/^\.\./);
            expect(path.relative(req.cwd, req.outcomePath)).toMatch(/^\.\./);
            expect(req.outcomePath).toBe(
              path.join(root, "records", "canary", "outcome", "canary.yaml"),
            );
            expect(req.records?.root).toBe(path.join(root, "records"));
            taskText = fs.readFileSync(staged.task, "utf8");
            mapText = fs.readFileSync(staged.map, "utf8");
            return fakeTurnResult(req, { text: `${taskText}\n${mapText}` });
          }
          return fakeTurnResult(req);
        },
        { fallback: true },
      );
      const result = await runDispatch(
        ["canary", "--repo", repo.dir, "fake/fake-impl"],
        {
          harnesses: { fake: harness },
        },
      );
      expect(result.code).toBe(0);
      expect(taskText).toMatch(/^token: [0-9a-f]{12}\n$/);
      expect(mapText).toMatch(/^token: [0-9a-f]{12}\n$/);
      expect(taskText).not.toBe(mapText);
      const task = harness.calls[1]!;
      const staged = stagedPaths(task.cwd);
      expect(fs.existsSync(staged.task)).toBe(false);
      expect(fs.existsSync(staged.map)).toBe(false);
    } finally {
      repo.cleanup();
    }
  }, 30_000);

  it("fails the task leg when the reply does not carry the staged file tokens", async () => {
    const repo = canaryRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script((req) => fakeTurnResult(req, { text: "no tokens here" }), {
        when: (req) => req.outcomePath !== undefined,
      });
      harness.script((req) => fakeTurnResult(req), { fallback: true });
      const result = await runDispatch(
        ["canary", "--repo", repo.dir, "fake/fake-impl"],
        {
          harnesses: { fake: harness },
        },
      );
      expect(result.code).toBe(1);
      expect(result.err).toContain("canary fake/fake-impl: fail");
      expect(result.err).toContain(
        "canary task reply did not carry the staged file tokens",
      );
    } finally {
      repo.cleanup();
    }
  }, 30_000);
});
