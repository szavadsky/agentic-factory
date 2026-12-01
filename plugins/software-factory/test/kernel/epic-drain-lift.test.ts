/**
 * A drained epic resumes in the same wave when its parallel consult and scoped
 * PM both finish: the task the PM derived dispatches before the goal boundary
 * while the other epics keep dispatching. A failed consult or PM keeps the
 * epic drained, and a spent bound starts no consult.
 */
import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  type FakeTurnHandler,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { makeCause } from "../../src/kernel/cause.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { spawnEpicConsults } from "../../src/kernel/dispatch-epic-consult.js";
import { setEpicDrain } from "../../src/kernel/dispatch-state.js";
import {
  applyUrgentDrain,
  urgentSteers,
} from "../../src/kernel/dispatch-urgent.js";
import { postSteer, scanInbox } from "../../src/kernel/mailbox.js";
import { PLAN_CHECK_STEP } from "../../src/kernel/plan-check.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import {
  decided,
  drainedState,
  goal,
  isPm,
  isSubarchitect,
  settle,
} from "./epic-consult-helpers.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  outcome,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { ALPHA_PLAN, BETA_PLAN, epicTask, GOAL_PLAN } from "./saga-helpers.js";

const URGENT_ALPHA =
  "---\nepic: alpha\nurgent: true\n---\nStop the alpha rollout and consult me.\n";

/** A launch consult bound with `units` left; counts what the consults spend. */
function bound(units: number) {
  const counter = { left: units, spent: 0 };
  return {
    counter,
    consultBound: {
      hasUnit: () => counter.left > 0,
      spend: () => {
        counter.left -= 1;
        counter.spent += 1;
      },
    },
  };
}

function working(): FakeTurnHandler {
  return (req, turned) => {
    const slug = fakeTurnIdentity(req).slug;
    if (slug === undefined) throw new Error("implement turn names no slug");
    fs.writeFileSync(path.join(req.cwd!, `${slug}.txt`), `${slug}\n`, "utf8");
    turned.writeOutcome(outcome({ summary: "implemented" }));
    return fakeTurnResult(req);
  };
}

/** The PM files `alpha.next` for the epic. */
function derivingPm(runtime: KernelRuntime): FakeTurnHandler {
  return (req, turned) => {
    fs.writeFileSync(
      path.join(runtime.store.tasks.dir, "alpha.next.md"),
      epicTask("alpha.next", "alpha", "next.txt"),
      "utf8",
    );
    turned.writeOutcome(outcome({ summary: "filed alpha.next" }));
    return fakeTurnResult(req);
  };
}

/**
 * A flag-on goal where alpha's first task drops an urgent alpha steer mid-wave,
 * so alpha drains while beta keeps dispatching.
 */
async function midWaveDrain(
  consultBound: ReturnType<typeof bound>["consultBound"],
) {
  const { repo, goal: name } = setupFlowRepo({
    process: { hierarchy: { depth: 2, allowParallelArchitectFlows: true } },
  });
  const harness = new FakeHarness({ id: "fake" });
  const runtime = await makeRuntime(repo, name, { fake: harness });
  const goalDir = runtime.store.goalDir;
  fs.mkdirSync(path.join(goalDir, "epics"), { recursive: true });
  fs.writeFileSync(path.join(goalDir, "plan.md"), GOAL_PLAN, "utf8");
  fs.writeFileSync(path.join(goalDir, "epics/alpha.md"), ALPHA_PLAN, "utf8");
  fs.writeFileSync(path.join(goalDir, "epics/beta.md"), BETA_PLAN, "utf8");
  await writeTask(runtime, task("alpha.build", { epic: "alpha" }));
  await writeTask(runtime, task("beta.build", { epic: "beta" }));
  await writeTask(
    runtime,
    task("beta.later", { epic: "beta", deps: ["beta.build"] }),
  );
  harness.script(
    async (req, turned) => {
      await postSteer(runtime.store, "s1", URGENT_ALPHA);
      return working()(req, turned);
    },
    { when: whenTurn({ slug: "alpha.build", step: "implement" }) },
  );
  harness.script(working(), {
    when: whenTurn({ step: "implement" }),
    fallback: true,
  });
  harness.script(
    (req, turned) => {
      turned.writeOutcome(outcome({ summary: "approved", verdict: "approve" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "review" }), fallback: true },
  );
  harness.script(
    (req, turned) => {
      turned.writeOutcome(
        outcome({
          summary: "plan stands",
          planCheck: { verdict: "architect", evidence: [], followUps: [] },
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: PLAN_CHECK_STEP }), fallback: true },
  );
  harness.script(decided(), { when: isSubarchitect, fallback: true });
  return { repo, runtime, harness, consultBound };
}

const implemented = (harness: FakeHarness) =>
  harness.calls
    .filter(whenTurn({ step: "implement" }))
    .map((call) => fakeTurnIdentity(call).slug);

describe("epic drain lift", () => {
  it("dispatches the PM-derived task in the same wave while other epics keep dispatching", async () => {
    const launch = bound(1);
    const ctx = await midWaveDrain(launch.consultBound);
    try {
      ctx.harness.script(derivingPm(ctx.runtime), {
        when: isPm,
        fallback: true,
      });
      await runDispatch(ctx.runtime, {
        iteration: 1,
        consultBound: ctx.consultBound,
      });

      const slugs = implemented(ctx.harness);
      expect(slugs).toContain("beta.later");
      expect(slugs).toContain("alpha.next");
      expect(ctx.harness.calls.filter(isPm)).toHaveLength(1);
      expect(launch.counter.spent).toBe(1);
      const pack = fs.readFileSync(
        path.join(
          ctx.runtime.store.goalDir,
          "iterations/1/epics/alpha/context-pack.md",
        ),
        "utf8",
      );
      expect(pack).toContain("- s1: mailbox/inbox/s1.md (urgent)");
      expect(await ctx.runtime.store.mailbox.files("processed")).toContain(
        "s1.md",
      );
      expect(await scanInbox(ctx.runtime.store, { settleMs: 0 })).toEqual([]);
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);

  it("consults a re-drained epic again and spends another unit, and a spent bound starts none", async () => {
    const launch = bound(2);
    const ctx = await goal();
    try {
      ctx.harness.script(decided(), { when: isSubarchitect, fallback: true });
      ctx.harness.script(derivingPm(ctx.runtime), {
        when: isPm,
        fallback: true,
      });
      const state = drainedState(ctx.runtime, ["alpha"], launch);
      expect(spawnEpicConsults(state)).toBe(true);
      await settle(state);
      expect(state.epicDrains.has("alpha")).toBe(false);
      expect(state.epicConsultsInFlight.has("alpha")).toBe(false);
      expect(launch.counter.spent).toBe(1);

      setEpicDrain(
        state,
        "alpha",
        makeCause("boundary", "alpha drained again"),
      );
      expect(spawnEpicConsults(state)).toBe(true);
      await settle(state);
      expect(launch.counter.spent).toBe(2);
      expect(ctx.harness.calls.filter(isSubarchitect)).toHaveLength(2);

      setEpicDrain(
        state,
        "alpha",
        makeCause("boundary", "alpha drained third"),
      );
      expect(spawnEpicConsults(state)).toBe(false);
      expect(state.epicDrains.has("alpha")).toBe(true);
      expect(ctx.harness.calls.filter(isSubarchitect)).toHaveLength(2);
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);

  it("keeps the epic drained and in flight when the consult fails", async () => {
    const ctx = await goal();
    try {
      ctx.harness.script(
        (req) =>
          fakeTurnResult(req, { stop: { kind: "infra", cause: "quota" } }),
        { when: isSubarchitect },
      );
      const state = drainedState(ctx.runtime, ["alpha"]);
      spawnEpicConsults(state);
      await settle(state);

      expect(state.epicDrains.has("alpha")).toBe(true);
      expect(state.epicConsultsInFlight.has("alpha")).toBe(true);
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);

  it("keeps the epic drained and in flight when the scoped PM fails", async () => {
    const ctx = await goal();
    try {
      ctx.harness.script(decided(), { when: isSubarchitect, fallback: true });
      ctx.harness.script(
        (req) =>
          fakeTurnResult(req, { stop: { kind: "infra", cause: "quota" } }),
        { when: isPm },
      );
      const state = drainedState(ctx.runtime, ["alpha"]);
      spawnEpicConsults(state);
      await settle(state);

      expect(state.epicDrains.has("alpha")).toBe(true);
      expect(state.epicConsultsInFlight.has("alpha")).toBe(true);
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);

  it("lists the epic's urgent steer in its pack and consumes it before lifting", async () => {
    const ctx = await goal();
    try {
      await postSteer(ctx.runtime.store, "s1", URGENT_ALPHA);
      await postSteer(
        ctx.runtime.store,
        "s2",
        "---\nepic: beta\nurgent: true\n---\nStop the beta rollout.\n",
      );
      await postSteer(
        ctx.runtime.store,
        "s3",
        "---\nepic: alpha\n---\nWait for the next boundary.\n",
      );
      ctx.harness.script(decided(), { when: isSubarchitect, fallback: true });
      ctx.harness.script(derivingPm(ctx.runtime), {
        when: isPm,
        fallback: true,
      });
      const launch = bound(1);
      const state = drainedState(ctx.runtime, ["alpha"], launch);
      const drainAtProcess: boolean[] = [];
      const mailbox = ctx.runtime.store.mailbox;
      const move = mailbox.move.bind(mailbox);
      mailbox.move = async (from, fromName, to, toName) => {
        if (from === "inbox" && to === "processed" && fromName === "s1.md") {
          drainAtProcess.push(state.epicDrains.has("alpha"));
        }
        return move(from, fromName, to, toName);
      };

      expect(spawnEpicConsults(state)).toBe(true);
      await settle(state);

      const pack = fs.readFileSync(
        path.join(
          ctx.runtime.store.goalDir,
          "iterations/1/epics/alpha/context-pack.md",
        ),
        "utf8",
      );
      expect(pack).toContain("- s1: mailbox/inbox/s1.md (urgent)");
      expect(pack).toContain("- s3: mailbox/inbox/s3.md");
      expect(pack).not.toContain("mailbox/inbox/s2.md");
      expect(await ctx.runtime.store.mailbox.files("processed")).toContain(
        "s1.md",
      );
      expect(drainAtProcess).toEqual([true]);
      const left = await scanInbox(ctx.runtime.store, { settleMs: 0 });
      expect(left.map((steer) => steer.id)).toEqual(["s2", "s3"]);
      expect(state.epicDrains.has("alpha")).toBe(false);
      expect(state.epicConsultsInFlight.has("alpha")).toBe(false);
      expect(launch.counter.spent).toBe(1);
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);

  it("keeps the urgent steer in the inbox and the epic drained when the consult fails", async () => {
    const ctx = await goal();
    try {
      await postSteer(ctx.runtime.store, "s1", URGENT_ALPHA);
      ctx.harness.script(
        (req) =>
          fakeTurnResult(req, { stop: { kind: "infra", cause: "quota" } }),
        { when: isSubarchitect },
      );
      const state = drainedState(ctx.runtime, ["alpha"]);
      spawnEpicConsults(state);
      await settle(state);

      expect(state.epicDrains.has("alpha")).toBe(true);
      const left = await scanInbox(ctx.runtime.store, { settleMs: 0 });
      expect(left.map((steer) => steer.id)).toEqual(["s1"]);
      expect(await ctx.runtime.store.mailbox.files("processed")).not.toContain(
        "s1.md",
      );
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);

  it("keeps the urgent steer in the inbox and the epic drained when the scoped PM fails", async () => {
    const ctx = await goal();
    try {
      await postSteer(ctx.runtime.store, "s1", URGENT_ALPHA);
      ctx.harness.script(decided(), { when: isSubarchitect, fallback: true });
      ctx.harness.script(
        (req) =>
          fakeTurnResult(req, { stop: { kind: "infra", cause: "quota" } }),
        { when: isPm },
      );
      const state = drainedState(ctx.runtime, ["alpha"]);
      spawnEpicConsults(state);
      await settle(state);

      expect(state.epicDrains.has("alpha")).toBe(true);
      const left = await scanInbox(ctx.runtime.store, { settleMs: 0 });
      expect(left.map((steer) => steer.id)).toEqual(["s1"]);
      expect(await ctx.runtime.store.mailbox.files("processed")).not.toContain(
        "s1.md",
      );
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);

  it("consumes only the pack-time snapshot: a later urgent steer drains the epic again", async () => {
    const ctx = await goal();
    try {
      await postSteer(ctx.runtime.store, "s1", URGENT_ALPHA);
      ctx.harness.script(
        async (req, turned) => {
          await postSteer(ctx.runtime.store, "s2", URGENT_ALPHA);
          return decided()(req, turned);
        },
        { when: isSubarchitect, fallback: true },
      );
      ctx.harness.script(derivingPm(ctx.runtime), {
        when: isPm,
        fallback: true,
      });
      const launch = bound(2);
      const state = drainedState(ctx.runtime, ["alpha"], launch);

      spawnEpicConsults(state);
      await settle(state);
      expect(state.epicDrains.has("alpha")).toBe(false);
      expect(await ctx.runtime.store.mailbox.files("processed")).toContain(
        "s1.md",
      );
      const left = await scanInbox(ctx.runtime.store, { settleMs: 0 });
      expect(left.map((steer) => steer.id)).toEqual(["s2"]);
      expect(await ctx.runtime.store.mailbox.files("processed")).not.toContain(
        "s2.md",
      );

      const urgent = urgentSteers(ctx.runtime, left);
      expect(urgent?.epics).toEqual([{ id: "s2", epic: "alpha" }]);
      applyUrgentDrain(state, urgent!);
      expect(state.epicDrains.has("alpha")).toBe(true);
      expect(spawnEpicConsults(state)).toBe(true);
      await settle(state);

      expect(launch.counter.spent).toBe(2);
      expect(ctx.harness.calls.filter(isSubarchitect)).toHaveLength(2);
      expect(state.epicDrains.has("alpha")).toBe(false);
      expect(await scanInbox(ctx.runtime.store, { settleMs: 0 })).toEqual([]);
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);
});
