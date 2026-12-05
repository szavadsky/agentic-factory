/** Each PM turn renders only its own mode's section of the PM prompt. */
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
} from "./concerns-funnel-helpers.js";
import { cause, task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { writeHold, writePlan } from "./steer-holds-helpers.js";
import { outcome } from "./test-env.js";

const MODE_SECTIONS = [
  "## Derive",
  "## Steer",
  "## Follow-up files",
  "## Stall",
  "## Concerns",
  "## Plan check",
] as const;

function expectSections(prompt: string, present: readonly string[]): void {
  const lines = new Set(prompt.split("\n"));
  for (const section of MODE_SECTIONS) {
    if (present.includes(section)) {
      expect(lines.has(section), `missing ${section}`).toBe(true);
    } else {
      expect(lines.has(section), `leaked ${section}`).toBe(false);
    }
  }
  expect(prompt, "the PM role line stays").toContain("You are the PM:");
}

function expectOnce(prompt: string, phrase: string): void {
  expect(prompt.toLowerCase().split(phrase).length - 1, phrase).toBe(1);
}

describe("PM prompt mode sections", () => {
  it("renders only Derive on a derive turn", async () => {
    const { repo, goal } = setupFlowRepo({});
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    try {
      writePlan(runtime);
      let prompt = "";
      harness.script(
        (req, ctx) => {
          if (prompt === "") prompt = req.prompt;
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
      expectSections(prompt, ["## Derive"]);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("renders only Steer on a steer turn", async () => {
    const { repo, goal } = setupFlowRepo({});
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
          if (prompt === "") prompt = req.prompt;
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
      expectSections(prompt, ["## Steer"]);
      expectOnce(prompt, "write no task file");
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("renders Follow-up files and Stall on a stall turn", async () => {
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
      let prompt = "";
      harness.script(
        (req, ctx) => {
          if (prompt === "") prompt = req.prompt;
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
      expectSections(prompt, ["## Follow-up files", "## Stall"]);
      expectOnce(prompt, "write no hold file");
      expectOnce(prompt, "one route entry per slug, no extras");
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("renders only Concerns on a concerns turn", async () => {
    const { repo, runtime, harness, state } = await stallWithConcern();
    try {
      let prompt = "";
      harness.script(
        (req, ctx) => {
          if (prompt === "") prompt = req.prompt;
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
      expectSections(prompt, ["## Concerns"]);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("renders Stall and Concerns on a stall turn with open concerns", async () => {
    const { repo, runtime, harness, state } = await stallWithConcern();
    try {
      let prompt = "";
      const leave = stallLeave(runtime, { id: CONCERN_ID, slugs: ["gamma"] });
      harness.script(
        (req, ctx) => {
          if (prompt === "") prompt = req.prompt;
          return leave(req, ctx);
        },
        { when: whenTurn({ step: "pm" }) },
      );
      await runStall(runtime, state);
      expectSections(prompt, ["## Follow-up files", "## Stall", "## Concerns"]);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("renders Follow-up files and Plan check on a plan-check turn", async () => {
    const { repo, goal } = setupFlowRepo({});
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
          if (prompt === "") prompt = req.prompt;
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
      expectSections(prompt, ["## Follow-up files", "## Plan check"]);
      expectOnce(prompt, "write no hold file");
      expectOnce(prompt, "one route entry per slug, no extras");
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});
