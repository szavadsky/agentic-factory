import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import { postSteer } from "../../src/kernel/mailbox.js";
import { architectCalled, boundaryFixture } from "./boundary-gate-helpers.js";
import {
  codereviewCalls,
  configureCodereviewFlow,
  configureShippedShapeFlow,
  EMPTY_FINDINGS,
  headOf,
  scriptFlow,
  seedBaseline,
  seedCodereview,
  seedLanding,
  skipRecords,
} from "./codereview-skip-helpers.js";
import { cleanupFlowRepo, whenTurn } from "./s2-helpers.js";
import { outcome } from "./test-env.js";

describe("codereview skip rule", () => {
  it("records a skip step instead of a codereview turn when nothing landed since goal start", async () => {
    const fx = await boundaryFixture({ tasks: [] });
    try {
      configureCodereviewFlow(fx.runtime);
      scriptFlow(fx);
      await seedBaseline(fx, headOf(fx));

      const boundary = await runBoundary(fx.runtime, {
        relaunch: false,
        launchReason: "relaunch",
      });

      expect(boundary.decision).toBe("continue");
      expect(codereviewCalls(fx.harness)).toBe(0);
      const skips = await skipRecords(fx);
      expect(skips).toHaveLength(1);
      expect(skips[0]?.ok).toBe(true);
      expect(skips[0]?.cause?.kind).toBe("note");
      expect(skips[0]?.cause?.detail).toContain(
        "no task landing since goal start",
      );
      expect(
        (await fx.runtime.store.listRecords()).some(
          (record) => record.step === "codereview",
        ),
      ).toBe(false);
      expect(
        fx.harness.calls.some((call) => fakeTurnIdentity(call).step === "pm"),
      ).toBe(true);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  }, 120_000);

  it("skips after a successful codereview even when landings preceded it", async () => {
    const fx = await boundaryFixture({ tasks: [] });
    try {
      configureCodereviewFlow(fx.runtime);
      scriptFlow(fx);
      const head = headOf(fx);
      await seedBaseline(fx, head);
      await seedLanding(fx, head);
      await seedCodereview(fx, "done");

      await runBoundary(fx.runtime, {
        relaunch: false,
        launchReason: "relaunch",
      });

      expect(codereviewCalls(fx.harness)).toBe(0);
      const skips = await skipRecords(fx);
      expect(skips).toHaveLength(1);
      expect(skips[0]?.cause?.detail).toContain(
        "the last successful codereview",
      );
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  }, 120_000);

  it("runs the review when a landing after the last review was later reverted", async () => {
    const fx = await boundaryFixture({ tasks: [] });
    try {
      configureCodereviewFlow(fx.runtime);
      scriptFlow(fx);
      const baseline = headOf(fx);
      const baselineTree = fx.repo.git(["rev-parse", "HEAD^{tree}"]).stdout;
      fx.repo.writeFile("landed.txt", "landed\n");
      fx.repo.git(["add", "landed.txt"]);
      fx.repo.git(["commit", "-m", "factory: merge alpha"]);
      const landedCommit = headOf(fx);
      fs.rmSync(path.join(fx.repo.dir, "landed.txt"));
      fx.repo.git(["add", "landed.txt"]);
      fx.repo.git(["commit", "-m", "revert alpha"]);
      expect(fx.repo.git(["rev-parse", "HEAD^{tree}"]).stdout).toBe(
        baselineTree,
      );
      await seedBaseline(fx, baseline);
      await seedCodereview(fx, "done");
      await seedLanding(fx, landedCommit);

      await runBoundary(fx.runtime, {
        relaunch: false,
        launchReason: "relaunch",
      });

      expect(codereviewCalls(fx.harness)).toBe(1);
      expect(await skipRecords(fx)).toHaveLength(0);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  }, 120_000);

  it("runs the review after a landing following a failed review", async () => {
    const fx = await boundaryFixture({ tasks: [] });
    try {
      configureCodereviewFlow(fx.runtime);
      scriptFlow(fx);
      const head = headOf(fx);
      await seedBaseline(fx, head);
      await seedCodereview(fx, "failed");
      await seedLanding(fx, head);

      await runBoundary(fx.runtime, {
        relaunch: false,
        launchReason: "relaunch",
      });

      expect(codereviewCalls(fx.harness)).toBe(1);
      expect(await skipRecords(fx)).toHaveLength(0);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  }, 120_000);

  it("runs the review after a landing when no review has succeeded", async () => {
    const fx = await boundaryFixture({ tasks: [] });
    try {
      configureCodereviewFlow(fx.runtime);
      scriptFlow(fx);
      const head = headOf(fx);
      await seedBaseline(fx, head);
      await seedLanding(fx, head);

      await runBoundary(fx.runtime, {
        relaunch: false,
        launchReason: "relaunch",
      });

      expect(codereviewCalls(fx.harness)).toBe(1);
      expect(await skipRecords(fx)).toHaveLength(0);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  }, 120_000);

  it("runs the review on a steer-triggered consult with nothing landed", async () => {
    const fx = await boundaryFixture({ tasks: [] });
    try {
      configureCodereviewFlow(fx.runtime);
      scriptFlow(fx, { steer: "s1" });
      await seedBaseline(fx, headOf(fx));
      await postSteer(
        fx.runtime.store,
        "s1",
        "---\nurgent: true\n---\nReview the merged code.\n",
      );

      const boundary = await runBoundary(fx.runtime, { relaunch: false });

      expect(boundary.stop).toBeUndefined();
      expect(architectCalled(fx.harness)).toBe(true);
      expect(codereviewCalls(fx.harness)).toBe(1);
      expect(await skipRecords(fx)).toHaveLength(0);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  }, 120_000);

  it("skips after a failed review when nothing landed since goal start", async () => {
    const fx = await boundaryFixture({ tasks: [] });
    try {
      configureCodereviewFlow(fx.runtime);
      scriptFlow(fx);
      await seedBaseline(fx, headOf(fx));
      await seedCodereview(fx, "failed");

      await runBoundary(fx.runtime, {
        relaunch: false,
        launchReason: "relaunch",
      });

      expect(codereviewCalls(fx.harness)).toBe(0);
      const skips = await skipRecords(fx);
      expect(skips).toHaveLength(1);
      expect(skips[0]?.cause?.detail).toContain(
        "no task landing since goal start",
      );
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  }, 120_000);

  it("runs the review on an explicitly steer-launched consult with nothing landed", async () => {
    const fx = await boundaryFixture({ tasks: [] });
    try {
      configureCodereviewFlow(fx.runtime);
      scriptFlow(fx);
      await seedBaseline(fx, headOf(fx));

      await runBoundary(fx.runtime, {
        relaunch: false,
        launchReason: "steer",
      });

      expect(codereviewCalls(fx.harness)).toBe(1);
      expect(await skipRecords(fx)).toHaveLength(0);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  }, 120_000);

  it("runs the review when the review baseline cannot be resolved", async () => {
    const fx = await boundaryFixture({ tasks: [] });
    try {
      configureCodereviewFlow(fx.runtime);
      scriptFlow(fx);
      await seedBaseline(fx, "f".repeat(40));

      await runBoundary(fx.runtime, {
        relaunch: false,
        launchReason: "relaunch",
      });

      expect(codereviewCalls(fx.harness)).toBe(1);
      expect(await skipRecords(fx)).toHaveLength(0);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  }, 120_000);

  it("runs the review when no baseline was recorded", async () => {
    const fx = await boundaryFixture({ tasks: [] });
    try {
      configureCodereviewFlow(fx.runtime);
      scriptFlow(fx);

      await runBoundary(fx.runtime, {
        relaunch: false,
        launchReason: "relaunch",
      });

      expect(codereviewCalls(fx.harness)).toBe(1);
      expect(await skipRecords(fx)).toHaveLength(0);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  }, 120_000);

  it("keeps the shipped planreview and pm steps running after a skip", async () => {
    const fx = await boundaryFixture({ tasks: [] });
    try {
      configureShippedShapeFlow(fx.runtime);
      scriptFlow(fx);
      fx.harness.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({ summary: "plan reviewed", planReview: EMPTY_FINDINGS }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "planreview" }) },
      );
      await seedBaseline(fx, headOf(fx));

      const boundary = await runBoundary(fx.runtime, {
        relaunch: false,
        launchReason: "relaunch",
      });

      expect(boundary.decision).toBe("continue");
      expect(boundary.stop).toBeUndefined();
      expect(codereviewCalls(fx.harness)).toBe(0);
      expect(await skipRecords(fx)).toHaveLength(1);
      expect(
        fx.harness.calls.some(
          (call) => fakeTurnIdentity(call).step === "planreview",
        ),
      ).toBe(true);
      expect(
        fx.harness.calls.some((call) => fakeTurnIdentity(call).step === "pm"),
      ).toBe(true);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  }, 120_000);

  it("runs the review when the baseline resolves off the integration branch", async () => {
    const fx = await boundaryFixture({ tasks: [] });
    try {
      configureCodereviewFlow(fx.runtime);
      scriptFlow(fx);
      const tree = fx.repo.git(["rev-parse", "HEAD^{tree}"]).stdout;
      const side = fx.repo
        .git(["commit-tree", tree, "-m", "side branch"])
        .stdout.trim();
      await seedBaseline(fx, side);

      await runBoundary(fx.runtime, {
        relaunch: false,
        launchReason: "relaunch",
      });

      expect(codereviewCalls(fx.harness)).toBe(1);
      expect(await skipRecords(fx)).toHaveLength(0);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  }, 120_000);
});
