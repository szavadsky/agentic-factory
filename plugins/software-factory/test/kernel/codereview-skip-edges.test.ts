import { describe, expect, it } from "bun:test";
import path from "node:path";
import { runBoundary } from "../../src/kernel/boundary.js";
import { scriptMeta } from "../../src/kernel/record.js";
import { boundaryFixture } from "./boundary-gate-helpers.js";
import {
  addSiblingRepo,
  codereviewCalls,
  configureCodereviewFlow,
  configureSharedStepIdFlows,
  headOf,
  scriptConsult,
  scriptFlow,
  seedBaseline,
  seedCodereview,
  seedLanding,
  skipRecords,
  stepCalls,
} from "./codereview-skip-helpers.js";
import { cleanupFlowRepo } from "./s2-helpers.js";

describe("codereview skip rule: crash windows, reused prompt and sibling baselines", () => {
  it("runs the review when a crashed merge already published its planned commit", async () => {
    const fx = await boundaryFixture({ tasks: [] });
    try {
      configureCodereviewFlow(fx.runtime);
      scriptFlow(fx);
      const baseline = headOf(fx);
      fx.repo.writeFile("landed.txt", "landed\n");
      fx.repo.git(["add", "landed.txt"]);
      fx.repo.git(["commit", "-m", "factory: merge alpha"]);
      const landed = headOf(fx);
      await seedBaseline(fx, baseline);
      const turn = await fx.runtime.store.startRecord({
        ...scriptMeta(1, "merge", { slug: "alpha", architect: "main" }),
        commit: landed,
        refMoves: [
          {
            repoRoot: fx.repo.dir,
            ref: "refs/heads/main",
            from: baseline,
            to: landed,
          },
        ],
      });
      await fx.runtime.store.records.close(path.basename(turn.dir), {
        stop: { kind: "infra", cause: "crash" },
        ok: false,
        orphan: {
          reason: "record left unended by a dead launch",
          closedBy: "recovery",
          checkedAt: new Date().toISOString(),
        },
      });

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

  it("skips when a crashed merge's planned commit was never published", async () => {
    const fx = await boundaryFixture({ tasks: [] });
    try {
      configureCodereviewFlow(fx.runtime);
      scriptFlow(fx);
      const baseline = headOf(fx);
      const tree = fx.repo.git(["rev-parse", "HEAD^{tree}"]).stdout.trim();
      const unpublished = fx.repo
        .git(["commit-tree", tree, "-m", "planned squash"])
        .stdout.trim();
      await seedBaseline(fx, baseline);
      const turn = await fx.runtime.store.startRecord({
        ...scriptMeta(1, "merge", { slug: "alpha", architect: "main" }),
        commit: unpublished,
        refMoves: [
          {
            repoRoot: fx.repo.dir,
            ref: "refs/heads/main",
            from: baseline,
            to: unpublished,
          },
        ],
      });
      await fx.runtime.store.records.close(path.basename(turn.dir), {
        stop: { kind: "infra", cause: "crash" },
        ok: false,
        orphan: {
          reason: "record left unended by a dead launch",
          closedBy: "recovery",
          checkedAt: new Date().toISOString(),
        },
      });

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

  it("does not let a step id reused by another prompt advance the codereview baseline", async () => {
    const fx = await boundaryFixture({ tasks: [] });
    try {
      configureSharedStepIdFlows(fx.runtime);
      const baseline = headOf(fx);
      fx.repo.writeFile("landed.txt", "landed\n");
      fx.repo.git(["add", "landed.txt"]);
      fx.repo.git(["commit", "-m", "factory: merge alpha"]);
      const landed = headOf(fx);
      await seedBaseline(fx, baseline);
      await seedLanding(fx, landed);

      scriptConsult(fx, "other");
      await runBoundary(fx.runtime, {
        relaunch: false,
        launchReason: "initial",
      });
      expect(stepCalls(fx.harness, "shared")).toBe(1);
      expect(
        (await fx.runtime.store.listRecords())
          .filter((record) => record.step === "shared")
          .map((record) => record.prompt),
      ).toEqual(["pack-preparer"]);

      scriptConsult(fx, "codereview");
      await runBoundary(fx.runtime, {
        relaunch: false,
        launchReason: "relaunch",
      });
      expect(stepCalls(fx.harness, "shared")).toBe(2);
      expect(await skipRecords(fx)).toHaveLength(0);
      expect(
        (await fx.runtime.store.listRecords())
          .filter((record) => record.step === "shared")
          .map((record) => record.prompt),
      ).toEqual(["pack-preparer", "codereview"]);

      scriptConsult(fx);
      await runBoundary(fx.runtime, {
        relaunch: false,
        launchReason: "relaunch",
      });
      expect(stepCalls(fx.harness, "shared")).toBe(2);
      const skips = await skipRecords(fx);
      expect(skips).toHaveLength(1);
      expect(skips[0]?.cause?.detail).toContain(
        "the last successful codereview",
      );
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  }, 120_000);

  it("resolves a sibling-only landing baseline in its owning repo and skips", async () => {
    const fx = await boundaryFixture({ tasks: [] });
    const sibling = addSiblingRepo(fx);
    try {
      configureCodereviewFlow(fx.runtime);
      scriptFlow(fx);
      const before = sibling.git(["rev-parse", "HEAD"]).stdout.trim();
      sibling.writeFile("sibling.txt", "sibling\n");
      sibling.git(["add", "sibling.txt"]);
      sibling.git(["commit", "-m", "factory: merge beta"]);
      const landed = sibling.git(["rev-parse", "HEAD"]).stdout.trim();
      await seedBaseline(fx, headOf(fx));
      await fx.runtime.store.appendRecord(
        scriptMeta(1, "merge", { slug: "beta", architect: "main" }),
        {
          ok: true,
          commit: landed,
          refMoves: [
            {
              repoRoot: sibling.dir,
              ref: "refs/heads/main",
              from: before,
              to: landed,
            },
          ],
        },
      );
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
      cleanupFlowRepo(sibling);
      cleanupFlowRepo(fx.repo);
    }
  }, 120_000);

  it("runs the review when a sibling baseline resolves off the sibling integration branch", async () => {
    const fx = await boundaryFixture({ tasks: [] });
    const sibling = addSiblingRepo(fx);
    try {
      configureCodereviewFlow(fx.runtime);
      scriptFlow(fx);
      const before = sibling.git(["rev-parse", "HEAD"]).stdout.trim();
      const tree = sibling.git(["rev-parse", "HEAD^{tree}"]).stdout.trim();
      const side = sibling
        .git(["commit-tree", tree, "-m", "sibling side branch"])
        .stdout.trim();
      await seedBaseline(fx, headOf(fx));
      await fx.runtime.store.appendRecord(
        scriptMeta(1, "merge", { slug: "beta", architect: "main" }),
        {
          ok: true,
          commit: side,
          refMoves: [
            {
              repoRoot: sibling.dir,
              ref: "refs/heads/main",
              from: before,
              to: side,
            },
          ],
        },
      );
      await seedCodereview(fx, "done");

      await runBoundary(fx.runtime, {
        relaunch: false,
        launchReason: "relaunch",
      });

      expect(codereviewCalls(fx.harness)).toBe(1);
      expect(await skipRecords(fx)).toHaveLength(0);
    } finally {
      cleanupFlowRepo(sibling);
      cleanupFlowRepo(fx.repo);
    }
  }, 120_000);
});
