/**
 * A depth-2 steer whose epic is not the live PM's stays out of that turn: the
 * live sink refuses it, the loop wakes, and its own epic's PM routes it. A
 * claim that still carries a foreign steer is rejected by the steer validation.
 */

import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeFileSync } from "../../src/core/fs-retry.js";
import {
  FakeHarness,
  type FakeTurnHandler,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import type { LiveTurn } from "../../src/harness/types.js";
import {
  partitionSteers,
  prepareBoundary,
} from "../../src/kernel/boundary-stage.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { scanInbox } from "../../src/kernel/mailbox.js";
import type { PmScope } from "../../src/kernel/pm/types.js";
import { runSteerPm } from "../../src/kernel/pm.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { noBound } from "../helpers/consult-bound.js";
import { pmScopeOf } from "./e2e-helpers.js";
import { task } from "./helpers.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import {
  ALPHA_PLAN,
  approver,
  BETA_PLAN,
  GOAL_PLAN,
  implementer,
} from "./saga-helpers.js";
import {
  jumpableClock,
  type SteerWatchObserver,
  steerWatchObserver,
} from "./steer-watch-helpers.js";
import { outcome } from "./test-env.js";

const WATCH_TICK_MS = 20;
const DEBOUNCE_SECONDS = 0.02;
const S1 = "s1";
const S1_TEXT = "keep alpha's interface small";
const S2 = "s2";
const S2_TEXT = "late beta change";
const S3 = "s3";
const S3_TEXT = "tighten the shared API";

const S1_STEER = `---\nepic: alpha\n---\n\n${S1_TEXT}.\n`;
const S2_STEER = `---\nepic: beta\n---\n\n${S2_TEXT}.\n`;
const S3_STEER = `${S3_TEXT}.\n`;

interface ScopeCtx {
  repo: ReturnType<typeof setupFlowRepo>["repo"];
  runtime: KernelRuntime;
  harness: FakeHarness;
  injected: string[];
}

/** A two-epic goal with one dispatchable alpha task and an optional live sink. */
async function scopeCtx(live: boolean): Promise<ScopeCtx> {
  const { repo, goal } = setupFlowRepo({
    process: { hierarchy: { depth: 2 } },
    limits: {
      steerDebounceSeconds: DEBOUNCE_SECONDS,
    },
  });
  const injected: string[] = [];
  const agents: LiveTurn = {
    steer: async (message) => {
      injected.push(message);
    },
  };
  const harness = new FakeHarness({
    id: "fake",
    ...(live ? { live: () => agents } : {}),
  });
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  fs.mkdirSync(path.join(runtime.store.goalDir, "epics"), { recursive: true });
  fs.writeFileSync(
    path.join(runtime.store.goalDir, "plan.md"),
    GOAL_PLAN,
    "utf8",
  );
  fs.writeFileSync(
    path.join(runtime.store.goalDir, "epics/alpha.md"),
    ALPHA_PLAN,
    "utf8",
  );
  fs.writeFileSync(
    path.join(runtime.store.goalDir, "epics/beta.md"),
    BETA_PLAN,
    "utf8",
  );
  await writeTask(
    runtime,
    task("alpha.build", { epic: "alpha", body: "Create alpha.txt." }),
  );
  return { repo, runtime, harness, injected };
}

/** One steer at the live PM turn: alpha's PM posts a beta steer and routes s1. */
function scriptAlphaPm(
  ctx: ScopeCtx,
  watch: SteerWatchObserver,
  advanceClock: (ms: number) => number,
): void {
  ctx.harness.script(
    async (req, turnedCtx) => {
      expect(pmScopeOf(req)).toBe("alpha");
      expect(promptWithFolder(req)).toContain(S1_TEXT);
      expect(promptWithFolder(req)).not.toContain(S2_TEXT);
      await ctx.runtime.store.mailbox.publish(`${S2}.md`, S2_STEER);
      const afterPost = performance.now();
      // Sight s2, advance past debounce, and wait for the watch to evaluate it:
      // a scope-blind sink would inject s2 before announcing.
      await watch.waitForTick(
        (t) => t.startedAt > afterPost,
        "beta steer sighted by watch",
      );
      advanceClock(DEBOUNCE_SECONDS * 1000 + 1);
      await watch.waitForTick(
        (t) => t.announcedIds.includes(S2),
        "beta steer evaluated and refused live injection",
      );
      expect(ctx.injected).toEqual([]);
      expect(promptWithFolder(req)).not.toContain(S2_TEXT);
      turnedCtx.writeOutcome(
        outcome({
          summary: "alpha holds its interface",
          steerRoutes: [{ steer: S1, route: "architect" }],
        }),
      );
      return fakeTurnResult(req);
    },
    {
      when: (req) =>
        pmScopeOf(req) === "alpha" && promptWithFolder(req).includes(S1_TEXT),
    },
  );
}

/** The beta steer gets beta's own PM turn and no other PM answers it. */
function scriptBetaPm(ctx: ScopeCtx): void {
  ctx.harness.script(
    (req, turnedCtx) => {
      expect(pmScopeOf(req)).toBe("beta");
      expect(promptWithFolder(req)).not.toContain(S1_TEXT);
      expect(promptWithFolder(req)).toContain(S2_TEXT);
      turnedCtx.writeOutcome(
        outcome({
          summary: "beta sees its own steer",
          steerRoutes: [{ steer: S2, route: "architect" }],
        }),
      );
      return fakeTurnResult(req);
    },
    {
      when: (req) =>
        pmScopeOf(req) === "beta" && promptWithFolder(req).includes(S2_TEXT),
    },
  );
}

/** Alpha's task turn posts s1; both epic PM handlers are bound. */
function scriptLiveScope(
  ctx: ScopeCtx,
  watch: SteerWatchObserver,
  advanceClock: (ms: number) => number,
): void {
  ctx.harness.script(
    implementer("alpha.txt", () =>
      ctx.runtime.store.mailbox.publish(`${S1}.md`, S1_STEER),
    ),
    { when: whenTurn({ slug: "alpha.build", step: "implement" }) },
  );
  ctx.harness.script(approver("alpha is correct"), {
    when: whenTurn({ slug: "alpha.build", step: "review" }),
  });
  scriptAlphaPm(ctx, watch, advanceClock);
  scriptBetaPm(ctx);
}

/** Every committed route with the PM scope that accepted it. */
async function routesOf(
  ctx: ScopeCtx,
): Promise<Array<{ steer: string; architect: string | undefined }>> {
  const records = await ctx.runtime.store.listRecords();
  return records
    .filter((record) => record.step === "steer-routes")
    .flatMap((record) =>
      (record.outcome?.steerRoutes ?? []).map((entry) => ({
        steer: entry.steer,
        architect: record.architect,
      })),
    );
}

function registerLiveSteerScope(): void {
  it("queues a steer of another epic instead of injecting it into the live PM", async () => {
    const ctx = await scopeCtx(true);
    const watch = steerWatchObserver();
    const clock = jumpableClock();
    try {
      scriptLiveScope(ctx, watch, clock.advanceBy);
      const dispatched = await runDispatch(ctx.runtime, {
        ...noBound,
        iteration: 1,
        steerWatchTickMs: WATCH_TICK_MS,
        now: clock.now,
        onSteerWatchTick: watch.onTick,
      });
      expect(dispatched.reason).toBe("boundary");
      expect(ctx.injected).toEqual([]);
      expect(await routesOf(ctx)).toEqual([
        { steer: S1, architect: "alpha" },
        { steer: S2, architect: "beta" },
      ]);
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  });
}

async function steerFrom(runtime: KernelRuntime, id: string) {
  const steers = await scanInbox(runtime.store, { settleMs: 0 });
  const steer = steers.find((entry) => entry.id === id);
  if (!steer) throw new Error(`steer ${id} is not in the inbox`);
  return steer;
}

/** A PM that routes the foreign steer; bound once per ladder rung. */
const refusingPm: FakeTurnHandler = (req, turnedCtx) => {
  expect(promptWithFolder(req)).toContain(S2_TEXT);
  turnedCtx.writeOutcome(
    outcome({
      summary: "alpha would route beta's steer",
      steerRoutes: [{ steer: S2, route: "architect" }],
    }),
  );
  return fakeTurnResult(req);
};

/** One two-rung ladder that carries the foreign steer in its claim. */
async function foreignClaim(ctx: ScopeCtx, scope?: PmScope) {
  ctx.harness.script(refusingPm);
  ctx.harness.script(refusingPm);
  const tasks = await ctx.runtime.store.listTasks();
  return runSteerPm(ctx.runtime, {
    iteration: 1,
    state: derive(tasks, []),
    tasks,
    steers: [await steerFrom(ctx.runtime, S2)],
    ...(scope ? { scope } : {}),
    cwd: ctx.runtime.paths.goalCheckout,
  });
}

function registerForeignClaimRefusal(): void {
  it("rejects a claim that carries another epic's steer even with a route", async () => {
    const ctx = await scopeCtx(false);
    try {
      await ctx.runtime.store.mailbox.publish(`${S2}.md`, S2_STEER);
      const run = await foreignClaim(ctx, { kind: "epic", epic: "alpha" });
      if (run.status !== "architect")
        throw new Error(`the foreign claim was not refused: ${run.status}`);
      expect(run.findings).toContain(
        `steer "${S2}" is epic beta's; the PM for epic alpha routes only epic alpha steers`,
      );
      const goalRun = await foreignClaim(ctx);
      if (goalRun.status !== "architect")
        throw new Error(`the goal claim was not refused: ${goalRun.status}`);
      expect(goalRun.findings).toContain(
        `steer "${S2}" is epic beta's; the goal PM routes only goal-level steers`,
      );
      expect(await routesOf(ctx)).toEqual([]);
      expect(
        await ctx.runtime.store.mailbox.read("inbox", `${S2}.md`),
      ).not.toBeNull();
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  });
}

function registerSteerAttribution(): void {
  it("delivers an unscoped steer to every attributed epic PM and queues each architect", async () => {
    const ctx = await scopeCtx(false);
    try {
      await ctx.runtime.store.mailbox.publish(`${S3}.md`, S3_STEER);
      // The register still names beta, but its plan has not been written yet.
      removeFileSync(path.join(ctx.runtime.store.goalDir, "epics/beta.md"));
      const epicPmCalls: string[] = [];
      ctx.harness.script(
        (req, turnedCtx) => {
          expect(pmScopeOf(req)).toBe("goal");
          expect(promptWithFolder(req)).toContain(S3_TEXT);
          turnedCtx.writeOutcome(
            outcome({
              summary: "goal attributes the shared steer",
              steerRoutes: [
                { steer: S3, route: "architect", epics: ["beta", "alpha"] },
              ],
            }),
          );
          return fakeTurnResult(req);
        },
        {
          when: (req) =>
            pmScopeOf(req) === "goal" &&
            promptWithFolder(req).includes(S3_TEXT),
        },
      );
      for (const epic of ["alpha", "beta"]) {
        ctx.harness.script(
          (req, turnedCtx) => {
            expect(pmScopeOf(req)).toBe(epic);
            expect(promptWithFolder(req)).toContain(S3_TEXT);
            epicPmCalls.push(epic);
            turnedCtx.writeOutcome(
              outcome({
                summary: `${epic} routes the shared steer`,
                steerRoutes: [{ steer: S3, route: "architect" }],
              }),
            );
            return fakeTurnResult(req);
          },
          {
            when: (req) =>
              pmScopeOf(req) === epic &&
              promptWithFolder(req).includes(S3_TEXT),
          },
        );
      }
      const tasks = await ctx.runtime.store.listTasks();
      await runSteerPm(ctx.runtime, {
        iteration: 1,
        state: derive(tasks, []),
        tasks,
        steers: [await steerFrom(ctx.runtime, S3)],
        cwd: ctx.runtime.paths.goalCheckout,
      });
      expect(epicPmCalls.slice().sort()).toEqual(["alpha", "beta"]);
      const routeRecords = (await ctx.runtime.store.listRecords()).filter(
        (record) => record.step === "steer-routes",
      );
      expect(
        routeRecords.map((record) => ({
          steer: record.outcome?.steerRoutes?.[0]?.steer,
          architect: record.architect,
        })),
      ).toEqual([
        { steer: S3, architect: undefined },
        { steer: S3, architect: "alpha" },
        { steer: S3, architect: "beta" },
      ]);
      expect(routeRecords[0]?.outcome?.steerRoutes?.[0]?.epics).toEqual([
        "beta",
        "alpha",
      ]);
      const context = await prepareBoundary(ctx.runtime, {
        relaunch: false,
        iteration: 1,
      });
      await partitionSteers(context);
      expect([...context.forEpicArchitect.keys()]).toEqual(["alpha", "beta"]);
      for (const epic of ["alpha", "beta"]) {
        expect(
          context.forEpicArchitect.get(epic)?.map((steer) => steer.id),
        ).toEqual([S3]);
      }
      expect(context.forArchitect).toEqual([]);
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  });

  it("rejects an attribution to an unregistered epic", async () => {
    const ctx = await scopeCtx(false);
    try {
      await ctx.runtime.store.mailbox.publish(`${S3}.md`, S3_STEER);
      let goalPmCalls = 0;
      const badAttribution: FakeTurnHandler = (req, turnedCtx) => {
        expect(pmScopeOf(req)).toBe("goal");
        expect(promptWithFolder(req)).toContain(S3_TEXT);
        goalPmCalls++;
        turnedCtx.writeOutcome(
          outcome({
            summary: "goal attributes to an unregistered epic",
            steerRoutes: [{ steer: S3, route: "architect", epics: ["nope"] }],
          }),
        );
        return fakeTurnResult(req);
      };
      ctx.harness.script(badAttribution);
      ctx.harness.script(badAttribution);
      ctx.harness.script(
        (req) => {
          throw new Error(
            `epic PM ${pmScopeOf(req)} answered an invalid attribution`,
          );
        },
        {
          when: (req) =>
            pmScopeOf(req) === "alpha" || pmScopeOf(req) === "beta",
        },
      );
      const tasks = await ctx.runtime.store.listTasks();
      const run = await runSteerPm(ctx.runtime, {
        iteration: 1,
        state: derive(tasks, []),
        tasks,
        steers: [await steerFrom(ctx.runtime, S3)],
        cwd: ctx.runtime.paths.goalCheckout,
      });
      expect(run.status).toBe("architect");
      if (run.status !== "architect")
        throw new Error("the invalid attribution was accepted");
      expect(goalPmCalls).toBeGreaterThan(0);
      expect(run.findings.join("\n")).toContain(S3);
      expect(run.findings.join("\n")).toContain("nope");
      expect(await routesOf(ctx)).toEqual([]);
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  });

  it("rejects attribution from an epic PM", async () => {
    const ctx = await scopeCtx(false);
    try {
      await ctx.runtime.store.mailbox.publish(
        `${S3}.md`,
        `---\nepic: alpha\n---\n\n${S3_TEXT}.\n`,
      );
      const epicAttribution: FakeTurnHandler = (req, turnedCtx) => {
        expect(pmScopeOf(req)).toBe("alpha");
        expect(promptWithFolder(req)).toContain(S3_TEXT);
        turnedCtx.writeOutcome(
          outcome({
            summary: "alpha tries to attribute the steer",
            steerRoutes: [{ steer: S3, route: "architect", epics: ["beta"] }],
          }),
        );
        return fakeTurnResult(req);
      };
      ctx.harness.script(epicAttribution);
      ctx.harness.script(epicAttribution);
      const tasks = await ctx.runtime.store.listTasks();
      const run = await runSteerPm(ctx.runtime, {
        iteration: 1,
        state: derive(tasks, []),
        tasks,
        steers: [await steerFrom(ctx.runtime, S3)],
        scope: { kind: "epic", epic: "alpha" },
        cwd: ctx.runtime.paths.goalCheckout,
      });
      expect(run.status).toBe("architect");
      if (run.status !== "architect")
        throw new Error("the invalid attribution was accepted");
      expect(run.findings.join("\n")).toContain(S3);
      expect(run.findings.join("\n")).toContain("goal");
      expect(await routesOf(ctx)).toEqual([]);
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  });
}

describe("epic steer scope at the live PM", () => {
  registerLiveSteerScope();
  registerForeignClaimRefusal();
  registerSteerAttribution();
});
