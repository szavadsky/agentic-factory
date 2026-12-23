/**
 * Epic attribution edges: a steer attributed to several epics keeps every
 * epic's architect when a sibling PM cannot answer it, an attributed epic PM's
 * `task` and `spike` routes land under that epic, and depth 1 refuses it.
 */

import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  type FakeTurnHandler,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import {
  partitionSteers,
  prepareBoundary,
} from "../../src/kernel/boundary-stage.js";
import { derive } from "../../src/kernel/derive.js";
import { scanInbox } from "../../src/kernel/mailbox.js";
import { runSteerPm } from "../../src/kernel/pm.js";
import type { KernelRuntime, SteerRoute } from "../../src/kernel/types.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";
import { ALPHA_PLAN, BETA_PLAN, GOAL_PLAN } from "./saga-helpers.js";
import { pmScope } from "./saga-turns.js";
import { writeHold } from "./steer-helpers.js";
import { outcome } from "./test-env.js";
import { promptWithFolder } from "./launch-folder-helpers.js";

const S3 = "s3";
const S3_TEXT = "tighten the shared API";

interface Ctx {
  repo: ReturnType<typeof setupFlowRepo>["repo"];
  runtime: KernelRuntime;
  harness: FakeHarness;
}

async function makeCtx(depth: 1 | 2): Promise<Ctx> {
  const { repo, goal } = setupFlowRepo({
    process: { hierarchy: { depth } },
    limits: { steerDebounceSeconds: 0.02 },
  });
  const harness = new FakeHarness({ id: "fake" });
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  const goalDir = runtime.store.goalDir;
  fs.mkdirSync(path.join(goalDir, "epics"), { recursive: true });
  fs.writeFileSync(path.join(goalDir, "plan.md"), GOAL_PLAN, "utf8");
  fs.writeFileSync(path.join(goalDir, "epics/alpha.md"), ALPHA_PLAN, "utf8");
  fs.writeFileSync(path.join(goalDir, "epics/beta.md"), BETA_PLAN, "utf8");
  await writeTask(
    runtime,
    task("alpha.build", { epic: "alpha", body: "Create alpha.txt." }),
  );
  await writeTask(
    runtime,
    task("beta.build", { epic: "beta", body: "Create beta.txt." }),
  );
  await runtime.store.mailbox.publish(`${S3}.md`, `${S3_TEXT}.\n`);
  return { repo, runtime, harness };
}

/** Scripts one PM turn for a scope that routes S3 and runs `before` first. */
function scriptPm(
  ctx: Ctx,
  scope: string,
  route: {
    route: SteerRoute;
    answer?: string;
    epics?: string[];
  },
  before?: () => void,
): void {
  const handler: FakeTurnHandler = (req, turnedCtx) => {
    before?.();
    turnedCtx.writeOutcome(
      outcome({
        summary: `${scope} routes the shared steer`,
        steerRoutes: [{ steer: S3, ...route }],
      }),
    );
    return fakeTurnResult(req);
  };
  ctx.harness.script(handler, {
    when: (req) =>
      pmScope(req) === scope && promptWithFolder(req).includes(S3_TEXT),
  });
}

async function runTop(ctx: Ctx, scope?: { kind: "epic"; epic: string }) {
  const tasks = await ctx.runtime.store.listTasks();
  const steer = (await scanInbox(ctx.runtime.store, { settleMs: 0 })).find(
    (entry) => entry.id === S3,
  );
  if (!steer) throw new Error("s3 is not in the inbox");
  return runSteerPm(ctx.runtime, {
    iteration: 1,
    state: derive(tasks, []),
    tasks,
    steers: [steer],
    ...(scope ? { scope } : {}),
    cwd: ctx.runtime.paths.goalCheckout,
  });
}

/** The in-place amendment a `task` route must make to a pending task. */
function amendTask(ctx: Ctx, slug: string): void {
  const file = path.join(ctx.runtime.store.tasksDir, `${slug}.md`);
  fs.appendFileSync(file, `\nAmended for ${S3}.\n`, "utf8");
}

function writeSteerTask(ctx: Ctx, epic: string, slug: string): void {
  fs.writeFileSync(
    path.join(ctx.runtime.store.tasksDir, `${slug}.md`),
    [
      "---",
      `slug: ${slug}`,
      `title: probe ${slug}`,
      "kind: spike",
      "flow: spike",
      `epic: ${epic}`,
      "deps: []",
      `source: 'steer: ${S3}'`,
      "---",
      "",
      "Probe the shared API.",
      "Done when: finding reported.",
      "",
    ].join("\n"),
    "utf8",
  );
}

describe("steer attribution edges", () => {
  it("keeps both architects when one epic PM first answers a shared steer as task", async () => {
    const ctx = await makeCtx(2);
    try {
      scriptPm(ctx, "goal", { route: "architect", epics: ["alpha", "beta"] });
      scriptPm(ctx, "alpha", { route: "architect" });
      // The first beta rung answers; the shared steer refuses that answer.
      scriptPm(ctx, "beta", { route: "task", answer: "beta answers it" }, () =>
        amendTask(ctx, "beta.build"),
      );
      scriptPm(ctx, "beta", { route: "architect" });
      const run = await runTop(ctx);
      expect(run.status).toBe("architect");
      expect(
        await ctx.runtime.store.mailbox.read("outbox", `steer-${S3}.md`),
      ).toBeNull();
      const context = await prepareBoundary(ctx.runtime, {
        relaunch: false,
        iteration: 1,
      });
      await partitionSteers(context);
      expect([...context.forEpicArchitect.keys()].sort()).toEqual([
        "alpha",
        "beta",
      ]);
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);

  it("keeps both architects when one epic PM first routes a shared steer as spike", async () => {
    const ctx = await makeCtx(2);
    try {
      scriptPm(ctx, "goal", { route: "architect", epics: ["alpha", "beta"] });
      scriptPm(ctx, "alpha", { route: "architect" });
      scriptPm(ctx, "beta", { route: "spike" }, () => {
        writeSteerTask(ctx, "beta", "beta.probe-api");
        writeHold(ctx.runtime, S3, []);
      });
      scriptPm(ctx, "beta", { route: "architect" });
      const run = await runTop(ctx);
      expect(run.status).toBe("architect");
      expect(
        await ctx.runtime.store.mailbox.read("outbox", `steer-${S3}.md`),
      ).toBeNull();
      const context = await prepareBoundary(ctx.runtime, {
        relaunch: false,
        iteration: 1,
      });
      await partitionSteers(context);
      expect([...context.forEpicArchitect.keys()].sort()).toEqual([
        "alpha",
        "beta",
      ]);
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);

  it("answers an epic-attributed steer from that epic's PM", async () => {
    const ctx = await makeCtx(2);
    try {
      scriptPm(ctx, "goal", { route: "architect", epics: ["alpha"] });
      scriptPm(ctx, "alpha", { route: "task", answer: "alpha amends it" }, () =>
        amendTask(ctx, "alpha.build"),
      );
      await runTop(ctx);
      const answer = await ctx.runtime.store.mailbox.read(
        "outbox",
        `steer-${S3}.md`,
      );
      expect(answer).toContain("alpha amends it");
      expect(await scanInbox(ctx.runtime.store, { settleMs: 0 })).toEqual([]);
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);

  it("writes an epic-attributed spike task under that epic", async () => {
    const ctx = await makeCtx(2);
    try {
      scriptPm(ctx, "goal", { route: "architect", epics: ["alpha"] });
      scriptPm(ctx, "alpha", { route: "spike" }, () => {
        writeSteerTask(ctx, "alpha", "alpha.probe-api");
        writeHold(ctx.runtime, S3, []);
      });
      const run = await runTop(ctx);
      expect(run.status).toBe("architect");
      const probe = (await ctx.runtime.store.listTasks()).find(
        (entry) => entry.slug === "alpha.probe-api",
      );
      expect(probe?.epic).toBe("alpha");
      expect(probe?.source).toBe(`steer: ${S3}`);
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);

  it("refuses an attribution at depth 1, where no epic PM exists", async () => {
    const ctx = await makeCtx(1);
    try {
      const attribute: FakeTurnHandler = (req, turnedCtx) => {
        turnedCtx.writeOutcome(
          outcome({
            summary: "attributes at depth 1",
            steerRoutes: [{ steer: S3, route: "architect", epics: ["alpha"] }],
          }),
        );
        return fakeTurnResult(req);
      };
      ctx.harness.script(attribute);
      ctx.harness.script(attribute);
      const run = await runTop(ctx);
      if (run.status !== "architect") throw new Error("accepted at depth 1");
      expect(run.findings.join("\n")).toContain("depth 1");
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);

  it("names both attributed epics in each epic PM's steer turn", async () => {
    const ctx = await makeCtx(2);
    try {
      const prompts = new Map<string, string>();
      scriptPm(ctx, "goal", { route: "architect", epics: ["beta", "alpha"] });
      for (const epic of ["alpha", "beta"]) {
        const handler: FakeTurnHandler = (req, turnedCtx) => {
          prompts.set(epic, promptWithFolder(req));
          turnedCtx.writeOutcome(
            outcome({
              summary: `${epic} routes the shared steer`,
              steerRoutes: [{ steer: S3, route: "architect" }],
            }),
          );
          return fakeTurnResult(req);
        };
        ctx.harness.script(handler, {
          when: (req) =>
            pmScope(req) === epic && promptWithFolder(req).includes(S3_TEXT),
        });
      }
      await runTop(ctx);
      for (const epic of ["alpha", "beta"]) {
        const prompt = prompts.get(epic);
        if (prompt === undefined) throw new Error(`no ${epic} PM turn`);
        expect(prompt).toContain("[epics: alpha, beta]");
      }
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);
});
