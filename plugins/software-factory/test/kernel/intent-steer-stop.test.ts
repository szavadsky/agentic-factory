import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { postSteer } from "../../src/kernel/mailbox.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { noBound } from "../helpers/consult-bound.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import {
  approver,
  editPlan,
  implementer,
  writeHold,
  writePlan,
} from "./steer-helpers.js";
import { outcome } from "./test-env.js";

const BEFORE = "# Goal\n\nTest goal.\nDrop the export requirement.\n";
const EXPORT = "# Goal\n\nTest goal.\nExport is in scope.\n";

function intentPath(runtime: KernelRuntime): string {
  return path.join(runtime.store.goalDir, "intent.md");
}

function readIntent(runtime: KernelRuntime): string {
  return fs.readFileSync(intentPath(runtime), "utf8");
}

function scriptRelaunchArchitect(
  harness: FakeHarness,
  runtime: KernelRuntime,
): void {
  harness.script(
    (req, ctx) => {
      editPlan(runtime);
      ctx.writeOutcome(
        outcome({
          summary: "intent carried on relaunch",
          decision: "continue",
          steerAnswers: [{ steer: "s1", answer: "intent applied on relaunch" }],
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "architect" }), fallback: true },
  );
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(outcome({ summary: "tasks unchanged" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "pm" }), fallback: true },
  );
}

async function relaunchCarriesStopCancelledIntent(): Promise<void> {
  const { repo, goal } = setupFlowRepo({});
  try {
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    writePlan(runtime);
    await writeTask(runtime, task("alpha", { scope: ["alpha.txt"] }));
    await writeTask(runtime, task("beta", { scope: ["beta.txt"] }));
    fs.writeFileSync(intentPath(runtime), BEFORE, "utf8");

    harness.script(
      implementer("alpha.txt", async () => {
        await postSteer(
          runtime.store,
          "s1",
          "Amend intent: export is in scope.",
        );
      }),
    );
    harness.script((req, ctx) => {
      writeHold(runtime, "s1", ["beta"]);
      fs.writeFileSync(
        path.join(runtime.store.goalDir, "STOP"),
        "stop\n",
        "utf8",
      );
      ctx.writeOutcome(
        outcome({
          summary: "s1 amends intent",
          steerRoutes: [{ steer: "s1", route: "intent" }],
        }),
      );
      return fakeTurnResult(req);
    });
    harness.script(approver("alpha is correct"), {
      when: whenTurn({ slug: "alpha", step: "review" }),
      fallback: true,
    });

    const first = await runDispatch(runtime, { ...noBound, iteration: 1 });
    expect(first.reason).toBe("stop-file");
    expect(readIntent(runtime)).toBe(BEFORE);
    const stopped = await runtime.store.listRecords();
    const cancelled = stopped.find(
      (record) => record.step === "intent" && record.slug === "s1",
    );
    expect(cancelled?.stop).toEqual({ kind: "cancelled" });
    expect(cancelled?.outcome).toBeUndefined();
    expect(
      stopped.find((record) => record.step === "steer-routes")?.outcome
        ?.steerRoutes,
    ).toEqual([{ steer: "s1", route: "intent" }]);

    fs.rmSync(path.join(runtime.store.goalDir, "STOP"));
    harness.script(
      (req, ctx) => {
        expect(req.model.id).toBe("fake-intent");
        fs.writeFileSync(intentPath(runtime), EXPORT, "utf8");
        ctx.writeOutcome(outcome({ summary: "intent now covers export" }));
        return fakeTurnResult(req);
      },
      { when: whenTurn({ slug: "s1", step: "intent" }) },
    );
    scriptRelaunchArchitect(harness, runtime);

    await runBoundary(runtime, {
      iteration: 1,
      relaunch: false,
      digest: false,
    });

    expect(readIntent(runtime)).toBe(EXPORT);
    const records = await runtime.store.listRecords();
    const intents = records.filter(
      (record) => record.step === "intent" && record.slug === "s1",
    );
    expect(intents).toHaveLength(2);
    expect(intents[0]?.stop).toEqual({ kind: "cancelled" });
    expect(intents[1]?.outcome?.status).toBe("done");
    expect(
      harness.calls.filter((call) => fakeTurnIdentity(call).step === "intent"),
    ).toHaveLength(1);
  } finally {
    cleanupFlowRepo(repo);
  }
}

describe("STOP during steer PM intent carry", () => {
  it(
    "retries the STOP-cancelled intent carry on the relaunch boundary",
    relaunchCarriesStopCancelledIntent,
    60_000,
  );
});
