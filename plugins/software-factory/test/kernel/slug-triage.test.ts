import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  type FakeTurnHandler,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { runFront } from "../../src/kernel/front.js";
import { triageIntentSlugs } from "../../src/kernel/intent.js";
import { intentProse } from "../../src/kernel/intent-slugs.js";
import type { Outcome } from "../../src/kernel/types.js";
import {
  cleanup,
  type E2EGoal,
  expectLaunch,
  makeGoal,
  recordsOf,
  stateOf,
  writePlan,
} from "./e2e-helpers.js";
import { cleanupFlowRepo, makeRuntime, setupFlowRepo } from "./s2-helpers.js";
import { outcome } from "./test-env.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
const ANNOTATED = "# Goal\n\n[[TestGoal]] Test goal.\n";
function intentPath(goalDir: string): string {
  return path.join(goalDir, "intent.md");
}
/** The front's bigger classification: class and pack, never the intent. */
function classifyBigger(goal: E2EGoal): FakeTurnHandler {
  return (req, ctx) => {
    const pack = path.join(goal.goalDir, "iterations/1/context-pack.md");
    fs.mkdirSync(path.dirname(pack), { recursive: true });
    fs.writeFileSync(
      pack,
      "# Front pack\n\n- the intent has no `[[Slug]]` annotations\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(goal.goalDir, "class.yaml"),
      "class: bigger\n",
      "utf8",
    );
    ctx.writeOutcome(outcome({ summary: "classified bigger" }));
    return fakeTurnResult(req);
  };
}
/** The architect's turn: prove the annotations landed, then plan and stop. */
function planAfterTriage(goal: E2EGoal, slug = "BuildDemo"): FakeTurnHandler {
  return (req, ctx) => {
    expect(fakeTurnIdentity(req).step).toBe("architect");
    expect(fs.readFileSync(intentPath(goal.goalDir), "utf8")).toContain(
      `[[${slug}]]`,
    );
    writePlan(goal.goalDir, "# Plan\n\n## demo\nBuild the demo.\n");
    ctx.writeOutcome(
      outcome({
        summary: "planned",
        decision: "done",
      }),
    );
    return fakeTurnResult(req);
  };
}

describe("front slug triage", () => {
  it("annotates an unannotated bigger goal's intent before the architect reads it", async () => {
    const goal = makeGoal({ classYaml: null });
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script(classifyBigger(goal));
      harness.script((req, ctx) => {
        expect(fakeTurnIdentity(req).step).toBe("intent");
        expect(req.model.id).toBe("fake-intent");
        expect(promptWithFolder(req)).toContain("## Annotate");
        expect(promptWithFolder(req)).toContain(
          "the goal intent carries no [[Slug]] annotations",
        );
        fs.writeFileSync(
          intentPath(goal.goalDir),
          "# Goal\n\n[[BuildDemo]] Build the demo.\n",
          "utf8",
        );
        ctx.writeOutcome(outcome({ summary: "annotated the intent" }));
        return fakeTurnResult(req);
      });
      harness.script(planAfterTriage(goal));

      await expectLaunch(0, goal.repo, harness);

      expect(fs.readFileSync(intentPath(goal.goalDir), "utf8")).toContain(
        "[[BuildDemo]]",
      );
      // The front's note reached the pack the architect read.
      expect(
        fs.readFileSync(
          path.join(goal.goalDir, "iterations/1/context-pack.md"),
          "utf8",
        ),
      ).toContain("no `[[Slug]]` annotations");
      const records = await recordsOf(goal);
      const front = records.find((record) => record.step === "front");
      const triage = records.find((record) => record.step === "intent");
      expect(triage?.slug).toBeUndefined();
      const architect = records.find((record) => record.step === "architect");
      expect(triage?.outcome?.status).toBe("done");
      expect(triage?.diff).toContain("[[BuildDemo]]");
      expect(front?.seq).toBeLessThan(triage!.seq);
      expect(triage?.seq).toBeLessThan(architect!.seq);
      expect(
        harness.calls
          .map((call) => fakeTurnIdentity(call).step)
          .filter(
            (step) =>
              step === "front" || step === "intent" || step === "architect",
          ),
      ).toEqual(["front", "intent", "architect"]);
    } finally {
      cleanup(goal);
    }
  }, 90_000);

  it("annotates the unannotated slice of a partly annotated intent, keeping the prose", async () => {
    const goal = makeGoal({ classYaml: null });
    try {
      const partial =
        "# Build\n\n[[BuildDemo]] Build the demo.\n\n# Docs\n\nShip the docs.\n";
      fs.writeFileSync(intentPath(goal.goalDir), partial, "utf8");
      const harness = new FakeHarness({ id: "fake" });
      harness.script(classifyBigger(goal));
      harness.script((req, ctx) => {
        expect(fakeTurnIdentity(req).step).toBe("intent");
        expect(promptWithFolder(req)).toContain(
          'without a [[Slug]] annotation: "Docs"',
        );
        expect(promptWithFolder(req)).not.toContain('"Build"');
        fs.writeFileSync(
          intentPath(goal.goalDir),
          "# Build\n\n[[BuildDemo]] Build the demo.\n\n# Docs\n\n[[ShipDocs]] Ship the docs.\n",
          "utf8",
        );
        ctx.writeOutcome(outcome({ summary: "annotated the slice" }));
        return fakeTurnResult(req);
      });
      harness.script(planAfterTriage(goal));

      await expectLaunch(0, goal.repo, harness);

      const records = await recordsOf(goal);
      const triage = records.find((record) => record.step === "intent");
      expect(triage?.slug).toBeUndefined();
      expect(triage?.outcome?.status).toBe("done");
      expect(triage?.diff).toContain("[[ShipDocs]]");
      expect(
        intentProse(fs.readFileSync(intentPath(goal.goalDir), "utf8")),
      ).toBe(intentProse(partial));
    } finally {
      cleanup(goal);
    }
  }, 90_000);

  it.each([
    {
      name: "rewrites the prose",
      before: "# One\n\n[[A]] One.\n\n# Two\n\nTwo.\n",
      bad: "# One\n\n[[A]] One.\n\n# Two\n\n[[B]] Two reworded.\n",
      good: "# One\n\n[[A]] One.\n\n# Two\n\n[[B]] Two.\n",
    },
    {
      name: "adds no annotation to the unannotated section",
      before: "# One\n\n[[A]] One.\n\n# Two\n\nTwo.\n",
      bad: "# One\n\n[[A]] One.\n\n# Two\n\nTwo.\n\n",
      good: "# One\n\n[[A]] One.\n\n# Two\n\n[[B]] Two.\n",
    },
    {
      name: "drops an existing annotation",
      before:
        "# One\n\n[[A]] One.\n\n# Two\n\n[[B]] Two.\n\n# Three\n\nThree.\n",
      bad: "# One\n\n[[A]] One.\n\n# Two\n\nTwo.\n\n# Three\n\n[[C]] Three.\n",
      good: "# One\n\n[[A]] One.\n\n# Two\n\n[[B]] Two.\n\n# Three\n\n[[C]] Three.\n",
    },
    {
      name: "drops a slug while every section stays annotated",
      before:
        "# One\n\n[[A]] One.\n\n# Two\n\n[[B]] Two.\n\n# Three\n\nThree.\n",
      bad: "# One\n\n[[A]] One.\n\n# Two\n\n[[C]] Two.\n\n# Three\n\n[[D]] Three.\n",
      good: "# One\n\n[[A]] One.\n\n# Two\n\n[[B]] Two.\n\n# Three\n\n[[C]] Three.\n",
    },
  ])(
    "rejects a partial-annotation turn that $name, then repairs it",
    async ({ before, bad, good }) => {
      const { repo, goalDir } = setupFlowRepo();
      try {
        fs.writeFileSync(intentPath(goalDir), before, "utf8");
        const harness = new FakeHarness({ id: "fake" });
        for (const text of [bad, good]) {
          harness.script((req, ctx) => {
            fs.writeFileSync(intentPath(goalDir), text, "utf8");
            ctx.writeOutcome(outcome({ summary: "annotated" }));
            return fakeTurnResult(req);
          });
        }
        const runtime = await makeRuntime(repo, "demo", { fake: harness });
        expect(await triageIntentSlugs(runtime, 1)).toBeUndefined();
        expect(harness.calls.length).toBe(2);
        expect(fs.readFileSync(intentPath(goalDir), "utf8")).toBe(good);
      } finally {
        cleanupFlowRepo(repo);
      }
    },
    90_000,
  );

  it("runs no triage turn for an annotated slice beside unannotated context", async () => {
    const goal = makeGoal({ classYaml: null });
    try {
      fs.writeFileSync(
        intentPath(goal.goalDir),
        "# Goal\n\nContext prose.\n\n## Layers\n\n### Store [[StoreLayer]]\n\nStore prose.\n\n## Constraints\n\nNo network.\n",
        "utf8",
      );
      const harness = new FakeHarness({ id: "fake" });
      harness.script(classifyBigger(goal));
      harness.script(planAfterTriage(goal, "StoreLayer"));

      await expectLaunch(0, goal.repo, harness);

      const records = await recordsOf(goal);
      expect(records.filter((record) => record.step === "intent")).toEqual([]);
      expect(
        harness.calls.map((call) => fakeTurnIdentity(call).step),
      ).not.toContain("intent");
    } finally {
      cleanup(goal);
    }
  }, 90_000);
});

describe("slug triage turn", () => {
  it("carries the triage turn's bare infra stop cause for wait-and-retry", async () => {
    const { repo } = setupFlowRepo({ onInfra: "stop" });
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script((req) => {
        expect(fakeTurnIdentity(req).step).toBe("intent");
        return fakeTurnResult(req, {
          stop: { kind: "infra", cause: "auth", details: "token outage" },
        });
      });
      const runtime = await makeRuntime(repo, "demo", { fake: harness });

      const result = await triageIntentSlugs(runtime, 1);

      expect(result?.blocked).toBe(false);
      expect(result?.cause).toContain("stopped on infrastructure");
      expect(result?.stopCause).toBe("auth");
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("adds annotations in place, then skips the annotated intent on a relaunch", async () => {
    const { repo, goalDir } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script((req, ctx) => {
        expect(fakeTurnIdentity(req).step).toBe("intent");
        expect(req.model.id).toBe("fake-intent");
        expect(promptWithFolder(req)).toContain("## Annotate");
        fs.writeFileSync(intentPath(goalDir), ANNOTATED, "utf8");
        ctx.writeOutcome(outcome({ summary: "annotated" }));
        return fakeTurnResult(req);
      });
      const runtime = await makeRuntime(repo, "demo", { fake: harness });

      expect(await triageIntentSlugs(runtime, 1)).toBeUndefined();
      expect(fs.readFileSync(intentPath(goalDir), "utf8")).toBe(ANNOTATED);
      expect(harness.calls).toHaveLength(1);
      // The intent now carries an annotation: a relaunch runs no second turn.
      expect(await triageIntentSlugs(runtime, 1)).toBeUndefined();
      expect(harness.calls).toHaveLength(1);
      const triage = (await runtime.store.listRecords()).filter(
        (record) => record.step === "intent",
      );
      expect(triage).toHaveLength(1);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("retries triage on a relaunch that already carries the front's class", async () => {
    const { repo, goalDir } = setupFlowRepo({ classYaml: "class: bigger\n" });
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script((req, ctx) => {
        fs.writeFileSync(intentPath(goalDir), ANNOTATED, "utf8");
        ctx.writeOutcome(outcome({ summary: "annotated" }));
        return fakeTurnResult(req);
      });
      const runtime = await makeRuntime(repo, "demo", { fake: harness });
      await runtime.store.appendRecord(
        { iteration: 1, step: "front", round: 1, actor: "agent" },
        { outcome: outcome({ summary: "classified bigger" }) as Outcome },
      );

      const result = await runFront(runtime, {
        iteration: 1,
        state: await stateOf(goalDir),
      });

      expect(result.action).toBe("boundary");
      expect(fs.readFileSync(intentPath(goalDir), "utf8")).toBe(ANNOTATED);
      expect(
        harness.calls.filter(
          (call) => fakeTurnIdentity(call).step === "intent",
        ),
      ).toHaveLength(1);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("retries triage on a relaunch whose front turn crashed before sealing its record", async () => {
    const { repo, goalDir } = setupFlowRepo({ classYaml: "class: bigger\n" });
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script((req, ctx) => {
        fs.writeFileSync(intentPath(goalDir), ANNOTATED, "utf8");
        ctx.writeOutcome(outcome({ summary: "annotated" }));
        return fakeTurnResult(req);
      });
      const runtime = await makeRuntime(repo, "demo", { fake: harness });
      // Killed after writing class.yaml and before end.yaml sealed the record.
      await runtime.store.startRecord({
        iteration: 1,
        step: "front",
        round: 1,
        actor: "agent",
      });

      const result = await runFront(runtime, {
        iteration: 1,
        state: await stateOf(goalDir),
      });

      expect(result.action).toBe("boundary");
      expect(fs.readFileSync(intentPath(goalDir), "utf8")).toBe(ANNOTATED);
      expect(
        harness.calls.filter(
          (call) => fakeTurnIdentity(call).step === "intent",
        ),
      ).toHaveLength(1);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("stops the front as blocked with step intent when triage returns blocked", async () => {
    const { repo, goalDir } = setupFlowRepo({ classYaml: "class: bigger\n" });
    try {
      const before = fs.readFileSync(intentPath(goalDir), "utf8");
      const harness = new FakeHarness({ id: "fake" });
      harness.script((req, ctx) => {
        expect(fakeTurnIdentity(req).step).toBe("intent");
        ctx.writeOutcome(
          outcome({
            status: "blocked",
            summary: "no separable slice to annotate",
          }),
        );
        return fakeTurnResult(req);
      });
      const runtime = await makeRuntime(repo, "demo", { fake: harness });
      await runtime.store.appendRecord(
        { iteration: 1, step: "front", round: 1, actor: "agent" },
        { outcome: outcome({ summary: "classified bigger" }) as Outcome },
      );

      const result = await runFront(runtime, {
        iteration: 1,
        state: await stateOf(goalDir),
      });

      expect(result.action).toBe("blocked");
      expect(result.step).toBe("intent");
      expect(result.cause).toContain("no separable slice to annotate");
      expect(fs.readFileSync(intentPath(goalDir), "utf8")).toBe(before);
      expect(
        harness.calls.filter(
          (call) => fakeTurnIdentity(call).step === "architect",
        ),
      ).toHaveLength(0);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("stops the front as infra with step intent and restores the intent when prose repair fails twice", async () => {
    const { repo, goalDir } = setupFlowRepo({ classYaml: "class: bigger\n" });
    try {
      const before = fs.readFileSync(intentPath(goalDir), "utf8");
      const harness = new FakeHarness({ id: "fake" });
      harness.script((req, ctx) => {
        fs.writeFileSync(
          intentPath(goalDir),
          "# Goal\n\n[[TestGoal]] Rewritten once.\n",
          "utf8",
        );
        ctx.writeOutcome(outcome({ summary: "annotated" }));
        return fakeTurnResult(req);
      });
      harness.script((req, ctx) => {
        expect(promptWithFolder(req)).toContain(
          "changed beyond its slug annotations",
        );
        fs.writeFileSync(
          intentPath(goalDir),
          "# Goal\n\n[[TestGoal]] Rewritten twice.\n",
          "utf8",
        );
        ctx.writeOutcome(outcome({ summary: "annotated again" }));
        return fakeTurnResult(req);
      });
      const runtime = await makeRuntime(repo, "demo", { fake: harness });
      await runtime.store.appendRecord(
        { iteration: 1, step: "front", round: 1, actor: "agent" },
        { outcome: outcome({ summary: "classified bigger" }) as Outcome },
      );

      const result = await runFront(runtime, {
        iteration: 1,
        state: await stateOf(goalDir),
      });

      expect(result.action).toBe("infra");
      expect(result.step).toBe("intent");
      expect(result.cause).toContain("slug triage ended failed");
      expect(fs.readFileSync(intentPath(goalDir), "utf8")).toBe(before);
      expect(harness.calls).toHaveLength(2);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("does nothing when the goal has no intent file", async () => {
    const { repo, goalDir } = setupFlowRepo();
    try {
      fs.rmSync(intentPath(goalDir));
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, "demo", { fake: harness });

      expect(await triageIntentSlugs(runtime, 1)).toBeUndefined();
      expect(harness.calls).toHaveLength(0);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("repairs an edit that rewrites the intent, keeping the wording", async () => {
    const { repo, goalDir } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script((req, ctx) => {
        fs.writeFileSync(
          intentPath(goalDir),
          "# Goal\n\n[[TestGoal]] Rewritten goal.\n",
          "utf8",
        );
        ctx.writeOutcome(outcome({ summary: "annotated" }));
        return fakeTurnResult(req);
      });
      harness.script((req, ctx) => {
        expect(promptWithFolder(req)).toContain(
          "changed beyond its slug annotations",
        );
        fs.writeFileSync(intentPath(goalDir), ANNOTATED, "utf8");
        ctx.writeOutcome(outcome({ summary: "kept the wording" }));
        return fakeTurnResult(req);
      });
      const runtime = await makeRuntime(repo, "demo", { fake: harness });

      expect(await triageIntentSlugs(runtime, 1)).toBeUndefined();
      expect(fs.readFileSync(intentPath(goalDir), "utf8")).toBe(ANNOTATED);
      expect(harness.calls).toHaveLength(2);
      const [triage] = (await runtime.store.listRecords()).filter(
        (record) => record.step === "intent",
      );
      expect(triage?.outcome?.status).toBe("done");
      expect(
        triage?.repairFindings?.some((finding) =>
          finding.includes("changed beyond its slug annotations"),
        ),
      ).toBe(true);
      expect(triage?.repairFindingsResolved).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});
