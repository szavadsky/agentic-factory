/**
 * A failed epic consult records under `subarchitect-parallel`; a failed scoped
 * PM derive records under `subarchitect-parallel-pm`, one case per PM status
 * and one for a throw.
 */
import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import { spawnEpicConsults } from "../../src/kernel/dispatch-epic-consult.js";
import { postSteer, scanInbox } from "../../src/kernel/mailbox.js";
import {
  decided,
  drainedState,
  goal,
  isPm,
  isSubarchitect,
  settle,
} from "./epic-consult-helpers.js";
import { task } from "./helpers.js";
import { cleanupFlowRepo, whenTurn } from "./s2-helpers.js";
import { epicTask } from "./saga-helpers.js";
import { outcome } from "./test-env.js";

type Ctx = Awaited<ReturnType<typeof goal>>;

const CONSULT_STEP = "subarchitect-parallel";
const PM_STEP = "subarchitect-parallel-pm";
const URGENT_ALPHA =
  "---\nepic: alpha\nurgent: true\n---\nStop the alpha rollout and consult me.\n";

/** Runs one epic's consult and PM to their end; returns the failure records by step. */
async function runEpic(ctx: Ctx) {
  const state = drainedState(ctx.runtime, ["alpha"]);
  spawnEpicConsults(state);
  await settle(state);
  const records = await ctx.runtime.store.listRecords();
  const failures = (step: string) =>
    records.filter((record) => record.step === step);
  return { state, failures };
}

function expectPmFailure(
  run: Awaited<ReturnType<typeof runEpic>>,
  causeText: string[],
) {
  expect(run.state.epicDrains.has("alpha")).toBe(true);
  expect(run.failures(CONSULT_STEP)).toHaveLength(0);
  const [record, ...rest] = run.failures(PM_STEP);
  expect(rest).toHaveLength(0);
  expect(record?.actor).toBe("script");
  expect(record?.architect).toBe("alpha");
  expect(record?.ok).toBe(false);
  const text = JSON.stringify(record);
  for (const part of causeText) expect(text).toContain(part);
}

const failedTurn = (summary: string) =>
  ((req, turned) => {
    turned.writeOutcome(outcome({ status: "failed", summary }));
    return fakeTurnResult(req);
  }) satisfies Parameters<Ctx["harness"]["script"]>[0];

describe("epic consult failure steps", () => {
  it("records a PM derive throw under the PM step, the epic drained and its steer pending", async () => {
    const ctx = await goal();
    try {
      await postSteer(ctx.runtime.store, "s1", URGENT_ALPHA);
      ctx.harness.script(decided(), { when: isSubarchitect, fallback: true });
      ctx.harness.script(
        () => {
          throw new Error("the PM harness died mid-derive");
        },
        { when: isPm },
      );
      const run = await runEpic(ctx);

      expectPmFailure(run, ["the PM harness died mid-derive"]);
      const left = await scanInbox(ctx.runtime.store, { settleMs: 0 });
      expect(left.map((steer) => steer.id)).toEqual(["s1"]);
      expect(await ctx.runtime.store.mailbox.files("processed")).not.toContain(
        "s1.md",
      );
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);

  it("records a consult throw under the consult's step", async () => {
    const ctx = await goal();
    try {
      ctx.harness.script(
        () => {
          throw new Error("the consult harness died");
        },
        { when: isSubarchitect },
      );
      const run = await runEpic(ctx);

      expect(ctx.harness.calls.filter(isPm)).toHaveLength(0);
      expect(run.state.epicDrains.has("alpha")).toBe(true);
      expect(run.failures(PM_STEP)).toHaveLength(0);
      const [record, ...rest] = run.failures(CONSULT_STEP);
      expect(rest).toHaveLength(0);
      expect(record?.architect).toBe("alpha");
      expect(record?.ok).toBe(false);
      expect(JSON.stringify(record)).toContain("the consult harness died");
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);

  it("records a consult failure under the consult's step", async () => {
    const ctx = await goal();
    try {
      ctx.harness.script(
        (req) =>
          fakeTurnResult(req, { stop: { kind: "infra", cause: "quota" } }),
        { when: isSubarchitect },
      );
      const run = await runEpic(ctx);

      expect(ctx.harness.calls.filter(isPm)).toHaveLength(0);
      expect(run.failures(PM_STEP)).toHaveLength(0);
      const [record, ...rest] = run.failures(CONSULT_STEP);
      expect(rest).toHaveLength(0);
      expect(record?.architect).toBe("alpha");
      expect(record?.ok).toBe(false);
      expect(JSON.stringify(record)).toContain("quota");
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);

  it("records a PM infra stop under the PM step", async () => {
    const ctx = await goal();
    try {
      ctx.harness.script(decided(), { when: isSubarchitect, fallback: true });
      ctx.harness.script(
        (req) =>
          fakeTurnResult(req, { stop: { kind: "infra", cause: "quota" } }),
        { when: isPm },
      );
      const run = await runEpic(ctx);

      expect(ctx.harness.calls.filter(isPm)).toHaveLength(1);
      expectPmFailure(run, ["PM stopped on infrastructure", "quota"]);
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);

  it("records a config-only PM step's infra stop under the PM step", async () => {
    const ctx = await goal({
      pmSteps: [
        { id: "preassess", prompt: "preassess", alias: "pm" },
        { id: "derive" },
      ],
    });
    try {
      ctx.harness.script(decided(), { when: isSubarchitect, fallback: true });
      ctx.harness.script(
        (req) =>
          fakeTurnResult(req, { stop: { kind: "infra", cause: "quota" } }),
        { when: whenTurn({ step: "preassess" }) },
      );
      const run = await runEpic(ctx);

      expectPmFailure(run, [
        'PM step \\"preassess\\" stopped on infrastructure',
        "quota",
      ]);
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);

  it("records an exhausted PM ladder under the PM step", async () => {
    const ctx = await goal();
    try {
      ctx.harness.script(decided(), { when: isSubarchitect, fallback: true });
      ctx.harness.script(failedTurn("cannot derive alpha"), {
        when: isPm,
        fallback: true,
      });
      const run = await runEpic(ctx);

      expect(ctx.harness.calls.filter(isPm)).toHaveLength(2);
      expectPmFailure(run, ["PM ladder exhausted", "cannot derive alpha"]);
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);

  it("records an escalated PM question under the PM step", async () => {
    const ctx = await goal();
    try {
      const { aliases } = ctx.runtime.configs.run;
      aliases.escalation = { harness: "fake", model: "fake-escalation" };
      aliases.pm!.escalateTo = "escalation";
      ctx.harness.script(decided(), { when: isSubarchitect, fallback: true });
      ctx.harness.script(failedTurn("cannot derive alpha"), {
        when: isPm,
        fallback: true,
      });
      ctx.harness.script(
        (req, turned) => {
          turned.writeOutcome(
            outcome({ status: "blocked", summary: "Which task owns the API?" }),
          );
          return fakeTurnResult(req);
        },
        { when: (req) => req.model.id === "fake-escalation" },
      );
      const run = await runEpic(ctx);

      expectPmFailure(run, [
        "PM escalated and asked",
        "Which task owns the API?",
      ]);
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);

  it("records PM findings routed to the architect under the PM step", async () => {
    const ctx = await goal();
    try {
      // A finding already in the graph that no PM turn can derive away.
      await ctx.runtime.store.writeTask(
        task("orphan", { epic: "alpha", deps: ["missing"] }),
      );
      await ctx.runtime.store.appendRecord(
        {
          iteration: 1,
          slug: "orphan",
          step: "merge",
          round: 1,
          actor: "script",
        },
        { ok: true },
      );
      ctx.harness.script(decided(), { when: isSubarchitect, fallback: true });
      ctx.harness.script(
        (req, turned) => {
          fs.writeFileSync(
            path.join(ctx.runtime.store.tasks.dir, "alpha.next.md"),
            epicTask("alpha.next", "alpha", "next.txt"),
            "utf8",
          );
          turned.writeOutcome(outcome({ summary: "filed alpha.next" }));
          return fakeTurnResult(req);
        },
        { when: isPm },
      );
      const run = await runEpic(ctx);

      expectPmFailure(run, ["PM routed findings to the architect", "missing"]);
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 60_000);
});
