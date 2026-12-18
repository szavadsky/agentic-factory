import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { recordedConcernId } from "../../src/core/concerns.js";
import { fakeTurnIdentity } from "../../src/harness/fake/index.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { holdsDir } from "../../src/kernel/mailbox.js";
import { noBound } from "../helpers/consult-bound.js";
import { mergedStatuses, scriptTask } from "./concern-fixtures.js";
import { task } from "./helpers.js";
import { cleanupFlowRepo, writeTask } from "./s2-helpers.js";
import {
  raiseSecondSeparateConcern,
  readSeparateHold,
  SEPARATE_CONCERN_B_ID,
  SEPARATE_CONCERN_ID,
  separateFeatureTask,
  separateHoldFixture,
} from "./separate-hold-fixtures.js";

describe("separate holds on two tester concerns", () => {
  it("lets two separate reds each dispatch their matching fix while unrelated work stays held", async () => {
    const { repo, runtime, harness } = await separateHoldFixture();
    try {
      await raiseSecondSeparateConcern(runtime, harness);
      await writeTask(runtime, separateFeatureTask("feat-a"));
      await writeTask(
        runtime,
        task("fix-a", {
          fixes: [SEPARATE_CONCERN_ID],
          body: "Fix it.\nDone when: fix-a works.",
        }),
      );
      await writeTask(
        runtime,
        task("fix-b", {
          fixes: [SEPARATE_CONCERN_B_ID],
          body: "Fix it.\nDone when: fix-b works.",
        }),
      );
      const unrelatedConcernId = recordedConcernId({
        kind: "risk" as const,
        text: "an unrelated failure no tester raised",
      });
      await writeTask(
        runtime,
        task("fix-c", {
          fixes: [unrelatedConcernId],
          body: "Fix it.\nDone when: fix-c works.",
        }),
      );
      scriptTask(harness, "fix-a");
      scriptTask(harness, "fix-b");
      const dispatched = await runDispatch(runtime, {
        ...noBound,
        iteration: 1,
      });

      expect(await mergedStatuses(runtime)).toEqual([
        "feat-a:ready",
        "fix-a:merged",
        "fix-b:merged",
        "fix-c:ready",
      ]);
      expect(dispatched.reason).toBe("boundary");
      expect(dispatched.allReadyHeld).toBe(true);
      expect(dispatched.cause?.detail).toContain("feat-a");
      expect(dispatched.cause?.detail).toContain("fix-c");
      expect(dispatched.cause?.detail).not.toContain("fix-a");
      expect(dispatched.cause?.detail).not.toContain("fix-b");
      expect(readSeparateHold(runtime, SEPARATE_CONCERN_ID).slugs).toEqual([
        "feat-a",
        "fix-c",
      ]);
      expect(readSeparateHold(runtime, SEPARATE_CONCERN_B_ID).slugs).toEqual([
        "feat-a",
        "fix-c",
      ]);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 120_000);

  it("reaches PM disposition in the same dispatch for a red with no eligible fix, while the other red's fix runs", async () => {
    const { repo, runtime, harness } = await separateHoldFixture();
    try {
      await raiseSecondSeparateConcern(runtime, harness);
      await writeTask(runtime, separateFeatureTask("feat-a"));
      await writeTask(
        runtime,
        task("fix-a", {
          fixes: [SEPARATE_CONCERN_ID],
          body: "Fix it.\nDone when: fix-a works.",
        }),
      );
      scriptTask(harness, "fix-a");
      const dispatched = await runDispatch(runtime, {
        ...noBound,
        iteration: 1,
      });

      expect(await mergedStatuses(runtime)).toEqual([
        "feat-a:ready",
        "fix-a:merged",
      ]);
      expect(dispatched.reason).toBe("boundary");
      expect(dispatched.allReadyHeld).toBe(true);
      const pmCalls = harness.calls.filter(
        (call) => fakeTurnIdentity(call).step === "pm",
      );
      expect(pmCalls.length).toBeGreaterThanOrEqual(1);
      expect(readSeparateHold(runtime, SEPARATE_CONCERN_ID).slugs).toEqual([
        "feat-a",
      ]);
      expect(readSeparateHold(runtime, SEPARATE_CONCERN_B_ID).slugs).toEqual([
        "feat-a",
      ]);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 120_000);

  it("judges a lone red with no fix task in the same dispatch instead of idling", async () => {
    const { repo, runtime, harness } = await separateHoldFixture();
    try {
      await writeTask(runtime, separateFeatureTask("feat-a"));
      const dispatched = await runDispatch(runtime, {
        ...noBound,
        iteration: 1,
      });

      expect(dispatched.reason).toBe("boundary");
      expect(dispatched.allReadyHeld).toBe(true);
      expect(await mergedStatuses(runtime)).toEqual(["feat-a:ready"]);
      const pmCalls = harness.calls.filter(
        (call) => fakeTurnIdentity(call).step === "pm",
      );
      expect(pmCalls.length).toBeGreaterThanOrEqual(1);
      expect(
        fs.existsSync(
          path.join(holdsDir(runtime.store), `${SEPARATE_CONCERN_ID}.yaml`),
        ),
      ).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});
