/** Each PM turn renders only its own mode's section of the PM prompt. */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "bun:test";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { scanInbox } from "../../src/kernel/mailbox.js";
import {
  runPlanCheckPm,
  runPm,
  runStallPm,
  runSteerPm,
} from "../../src/kernel/pm.js";
import { scriptMeta } from "../../src/kernel/record.js";
import {
  CONCERN_ID,
  runStall,
  stallLeave,
  stallWithConcern,
} from "./concern-fixtures.js";
import { cause, task } from "./helpers.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { writeHold, writePlan } from "./steer-holds-helpers.js";
import { outcome } from "./test-env.js";

const PM_MODE_TEMPLATE = "PM_MODE={{ pm_mode }}\n";
function writePmModePrompt(repoDir: string): void {
  const file = path.join(repoDir, ".factory/prompts/top/messages/pm-mode.md");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, PM_MODE_TEMPLATE, "utf8");
}
function expectMode(prompt: string, mode: string): void {
  const matches = [...prompt.matchAll(/^PM_MODE=(.+)$/gm)].map(
    (match) => match[1],
  );
  expect(matches).toEqual([mode]);
}

describe("PM prompt mode sections", () => {
  it("renders only Derive on a derive turn", async () => {
    const { repo, goal } = setupFlowRepo({});
    writePmModePrompt(repo.dir);
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    try {
      writePlan(runtime);
      let prompt = "";
      harness.script(
        (req, ctx) => {
          if (prompt === "") prompt = promptWithFolder(req);
          ctx.writeOutcome(outcome({ summary: "derived nothing" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }) },
      );
      const state = derive(
        await runtime.store.listTasks(),
        await runtime.store.listRecords(),
        runtime.configs.process.flows,
      );
      await runPm(runtime, {
        iteration: 1,
        state,
        cwd: runtime.paths.goalCheckout,
      });
      expectMode(prompt, "derive");
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("renders only Steer on a steer turn", async () => {
    const { repo, goal } = setupFlowRepo({});
    writePmModePrompt(repo.dir);
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    try {
      writePlan(runtime);
      await runtime.store.mailbox.publish("s1.md", "tighten the shared API.\n");
      const tasks = await runtime.store.listTasks();
      const state = derive(
        tasks,
        await runtime.store.listRecords(),
        runtime.configs.process.flows,
      );
      const steers = await scanInbox(runtime.store, { settleMs: 0 });
      let prompt = "";
      harness.script(
        (req, ctx) => {
          if (prompt === "") prompt = promptWithFolder(req);
          ctx.writeOutcome(outcome({ summary: "steer reaches the architect" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }) },
      );
      await runSteerPm(runtime, {
        iteration: 1,
        state,
        tasks,
        steers,
        cwd: runtime.paths.goalCheckout,
      });
      expectMode(prompt, "steer");
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("renders Follow-up files and Stall on a stall turn", async () => {
    const { repo, goal } = setupFlowRepo({ limits: {} });
    writePmModePrompt(repo.dir);
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    try {
      writePlan(runtime);
      await writeTask(
        runtime,
        task("alpha", {
          scope: ["alpha.txt"],
          body: "Do alpha.\nDone when: alpha works.",
        }),
      );
      await runtime.store.appendRecord(
        scriptMeta(1, "park", { slug: "alpha", round: 1 }),
        { ok: true, cause: cause("blocked: alpha stuck") },
      );
      const state = derive(
        await runtime.store.listTasks(),
        await runtime.store.listRecords(),
        runtime.configs.process.flows,
      );
      let prompt = "";
      harness.script(
        (req, ctx) => {
          if (prompt === "") prompt = promptWithFolder(req);
          ctx.writeOutcome(
            outcome({
              summary: "left alpha for the architect",
              stallRoutes: [
                { slug: "alpha", action: "leave", reason: "needs a ruling" },
              ],
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }) },
      );
      await runStallPm(runtime, {
        iteration: 1,
        state,
        slugs: ["alpha"],
        cwd: runtime.paths.goalCheckout,
      });
      expectMode(prompt, "stall");
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("renders only Concerns on a concerns turn", async () => {
    const { repo, runtime, harness, state } = await stallWithConcern();
    writePmModePrompt(repo.dir);
    try {
      let prompt = "";
      harness.script(
        (req, ctx) => {
          if (prompt === "") prompt = promptWithFolder(req);
          writeHold(runtime, CONCERN_ID, ["gamma"]);
          ctx.writeOutcome(outcome({ summary: "marked the concern" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }) },
      );
      await runStallPm(runtime, {
        iteration: 1,
        state,
        slugs: [],
        cwd: runtime.paths.goalCheckout,
      });
      expectMode(prompt, "concerns");
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("renders Stall and Concerns on a stall turn with open concerns", async () => {
    const { repo, runtime, harness, state } = await stallWithConcern();
    writePmModePrompt(repo.dir);
    try {
      let prompt = "";
      const leave = stallLeave(runtime, { id: CONCERN_ID, slugs: ["gamma"] });
      harness.script(
        (req, ctx) => {
          if (prompt === "") prompt = promptWithFolder(req);
          return leave(req, ctx);
        },
        { when: whenTurn({ step: "pm" }) },
      );
      await runStall(runtime, state);
      expectMode(prompt, "stall-concerns");
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("renders Follow-up files and Plan check on a plan-check turn", async () => {
    const { repo, goal } = setupFlowRepo({});
    writePmModePrompt(repo.dir);
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    try {
      await writeTask(runtime, task("beta", { scope: ["beta.txt"] }));
      await runtime.store.appendRecord(
        scriptMeta(1, "park", { slug: "beta", round: 1, revision: 0 }),
        { ok: true, cause: cause("failed: runner crashed mid-turn") },
      );
      const state = derive(
        await runtime.store.listTasks(),
        await runtime.store.listRecords(),
        runtime.configs.process.flows,
      );
      let prompt = "";
      harness.script(
        (req, ctx) => {
          if (prompt === "") prompt = promptWithFolder(req);
          ctx.writeOutcome(
            outcome({
              summary: "left beta for the architect",
              planCheckRoutes: [
                {
                  slug: "beta",
                  action: "leave",
                  reason: "the brief needs direction",
                },
              ],
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }) },
      );
      await runPlanCheckPm(runtime, {
        iteration: 1,
        state,
        followUps: [
          {
            kind: "amend",
            slug: "beta",
            reason: "the brief was too vague to retry",
          },
        ],
        cwd: runtime.paths.goalCheckout,
      });
      expectMode(prompt, "plan-check");
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});

describe("rejected PM edits name the rule and restored files", () => {
  it("restores a steer edit and names pm/steer-writes", async () => {
    const { repo, goal } = setupFlowRepo({});
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    try {
      writePlan(runtime);
      await writeTask(runtime, task("beta", { scope: ["beta.txt"] }));
      await runtime.store.mailbox.publish("s1.md", "tighten beta.\n");
      const tasks = await runtime.store.listTasks();
      const state = derive(
        tasks,
        await runtime.store.listRecords(),
        runtime.configs.process.flows,
      );
      const steers = await scanInbox(runtime.store, { settleMs: 0 });
      const betaPath = path.join(runtime.store.tasksDir, "beta.md");
      const before = fs.readFileSync(betaPath, "utf8");
      const prompts: string[] = [];
      harness.script(
        (req, ctx) => {
          prompts.push(promptWithFolder(req));
          if (prompts.length === 1) {
            fs.appendFileSync(betaPath, "\npm was here.\n");
            writeHold(runtime, "s1", []);
            ctx.writeOutcome(
              outcome({
                summary: "handed s1 to the architect",
                steerRoutes: [{ steer: "s1", route: "architect" }],
              }),
            );
          } else {
            expect(fs.readFileSync(betaPath, "utf8")).toBe(before);
            writeHold(runtime, "s1", []);
            ctx.writeOutcome(
              outcome({
                summary: "s1 is done",
                steerRoutes: [{ steer: "s1", route: "architect" }],
              }),
            );
          }
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }), fallback: true },
      );
      await runSteerPm(runtime, {
        iteration: 1,
        state,
        tasks,
        steers,
        cwd: runtime.paths.goalCheckout,
      });
      const prompt2 = prompts[1] ?? "";
      expect(prompt2).toContain("[pm/steer-writes]");
      expect(prompt2).toContain("restored: tasks/beta.md");
      expect(prompts[0]).toContain("[pm/steer-provenance]");
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("restores a stall edit and names pm/amend-edits", async () => {
    const { repo, goal } = setupFlowRepo({ limits: {} });
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    try {
      writePlan(runtime);
      await writeTask(
        runtime,
        task("alpha", {
          scope: ["alpha.txt"],
          body: "Do alpha.\nDone when: alpha works.",
        }),
      );
      await runtime.store.appendRecord(
        scriptMeta(1, "park", { slug: "alpha", round: 1 }),
        { ok: true, cause: cause("blocked: alpha stuck") },
      );
      const state = derive(
        await runtime.store.listTasks(),
        await runtime.store.listRecords(),
        runtime.configs.process.flows,
      );
      const alphaPath = path.join(runtime.store.tasksDir, "alpha.md");
      const before = fs.readFileSync(alphaPath, "utf8");
      const prompts: string[] = [];
      harness.script(
        (req, ctx) => {
          prompts.push(promptWithFolder(req));
          if (prompts.length === 1) {
            fs.appendFileSync(alphaPath, "\npm was here.\n");
            ctx.writeOutcome(
              outcome({
                summary: "asked to amend alpha",
                stallRoutes: [
                  {
                    slug: "alpha",
                    action: "amend",
                    reason: "the brief needs another pass",
                  },
                ],
              }),
            );
          } else {
            expect(fs.readFileSync(alphaPath, "utf8")).toBe(before);
            ctx.writeOutcome(
              outcome({
                summary: "left alpha for the architect",
                stallRoutes: [
                  { slug: "alpha", action: "leave", reason: "needs a ruling" },
                ],
              }),
            );
          }
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }), fallback: true },
      );
      await runStallPm(runtime, {
        iteration: 1,
        state,
        slugs: ["alpha"],
        cwd: runtime.paths.goalCheckout,
      });
      const prompt2 = prompts[1] ?? "";
      expect(prompt2).toContain("[pm/amend-edits]");
      expect(prompt2).toContain("restored: tasks/alpha.md");
      const snapshotsDir = path.join(runtime.store.recordsDir, "pm-snapshots");
      const snapshotFiles = fs.readdirSync(snapshotsDir);
      expect(snapshotFiles.length).toBeGreaterThan(0);
      const snapshotRecords = snapshotFiles.map((name) =>
        JSON.parse(fs.readFileSync(path.join(snapshotsDir, name), "utf8")),
      );
      expect(snapshotRecords.some((record) => record.alpha === before)).toBe(
        true,
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("restores a plan-check edit and names pm/dep-fix", async () => {
    const { repo, goal } = setupFlowRepo({});
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    try {
      writePlan(runtime);
      await writeTask(
        runtime,
        task("beta", { scope: ["beta.txt"], deps: ["ghost"] }),
      );
      await runtime.store.appendRecord(
        scriptMeta(1, "park", { slug: "beta", round: 1, revision: 0 }),
        { ok: true, cause: cause("failed: runner crashed mid-turn") },
      );
      const state = derive(
        await runtime.store.listTasks(),
        await runtime.store.listRecords(),
        runtime.configs.process.flows,
      );
      const betaPath = path.join(runtime.store.tasksDir, "beta.md");
      const before = fs.readFileSync(betaPath, "utf8");
      const prompts: string[] = [];
      harness.script(
        async (req, ctx) => {
          prompts.push(promptWithFolder(req));
          if (prompts.length === 1) {
            await writeTask(
              runtime,
              task("beta", { scope: ["beta.txt"], deps: ["alpha"] }),
            );
            ctx.writeOutcome(
              outcome({
                summary: "fixed beta's dependency",
                planCheckRoutes: [
                  {
                    slug: "beta",
                    action: "continue",
                    reason: "dependency repaired",
                  },
                ],
              }),
            );
          } else {
            expect(fs.readFileSync(betaPath, "utf8")).toBe(before);
            ctx.writeOutcome(
              outcome({
                summary: "left beta for the architect",
                planCheckRoutes: [
                  {
                    slug: "beta",
                    action: "leave",
                    reason: "the brief needs direction",
                  },
                ],
              }),
            );
          }
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }), fallback: true },
      );
      await runPlanCheckPm(runtime, {
        iteration: 1,
        state,
        followUps: [
          {
            kind: "missing-dep",
            slug: "beta",
            dep: "ghost",
            reason: "beta depends on a task that does not exist",
          },
        ],
        cwd: runtime.paths.goalCheckout,
      });
      const prompt2 = prompts[1] ?? "";
      expect(prompt2).toContain("[pm/dep-fix]");
      expect(prompt2).toContain("restored: tasks/beta.md");
      const snapshotsDir = path.join(runtime.store.recordsDir, "pm-snapshots");
      const snapshotFiles = fs.readdirSync(snapshotsDir);
      expect(snapshotFiles.length).toBeGreaterThan(0);
      const snapshotRecords = snapshotFiles.map((name) =>
        JSON.parse(fs.readFileSync(path.join(snapshotsDir, name), "utf8")),
      );
      expect(snapshotRecords.some((record) => record.beta === before)).toBe(
        true,
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});
