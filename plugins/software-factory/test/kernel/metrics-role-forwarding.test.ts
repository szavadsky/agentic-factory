import { describe, expect, it } from "bun:test";
import path from "node:path";
import yaml from "yaml";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { type GoalMetrics, writeMetrics } from "../../src/kernel/metrics.js";
import { createFolderStore } from "../../src/kernel/store.js";
import type { StepRecord } from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
import { rec } from "./helpers.js";

describe("metrics role forwarding", () => {
  it("forwards the flow role map through writeMetrics for unconventional step ids", async () => {
    const qaOutcome = (
      verdict: "accept" | "changes",
      findings: string[] = [],
    ): StepRecord["outcome"] =>
      ({
        ending: { ending: "integrate" },
        summary: "qa outcome",
        concerns: [],
        forward: [],
        qa: { verdict, findings },
      }) as unknown as StepRecord["outcome"];
    const reviewOutcome = (
      verdict: "approve" | "changes" | "reject",
      summary = "review outcome",
    ): StepRecord["outcome"] =>
      ({
        ending: { ending: "integrate" },
        summary,
        concerns: [],
        forward: [],
        verdict,
      }) as unknown as StepRecord["outcome"];
    const root = makeTmp("factory-metrics-role-forwarding-");
    const store = createFolderStore(path.join(root, "goal"), undefined, {});
    try {
      await store.ensureLayout();
      const roleByStep = { acceptance: "qa", "deep-review": "reviewer" };
      const earlier = "src/a.ts:10 null deref in the parser fallback";
      const later = "src/a.ts:50 swallowed error in the retry loop";
      const alone = "src/a.ts:90 missing bounds check in decoder";
      const records = [
        rec(1, {
          slug: "task-a",
          round: 1,
          step: "deep-review",
          alias: "codereviewer",
          outcome: reviewOutcome("changes", `1. ${earlier}`),
        }),
        rec(2, {
          slug: "task-a",
          round: 2,
          step: "acceptance",
          alias: "tester",
          outcome: qaOutcome("changes", [earlier, alone]),
        }),
        rec(3, {
          slug: "task-a",
          round: 3,
          step: "acceptance",
          alias: "tester",
          outcome: qaOutcome("changes", [later]),
        }),
        rec(4, {
          slug: "task-a",
          round: 3,
          step: "deep-review",
          alias: "codereviewer",
          outcome: reviewOutcome("changes", `1. ${later}`),
        }),
      ];
      await writeMetrics(store, {
        iteration: 1,
        status: "in-progress",
        records,
        roleByStep,
      });
      const metrics = yaml.parse(
        (await store.readFile("metrics.yaml"))!,
      ) as GoalMetrics;
      const one = metrics.iterations[0]!;
      expect(one.qaCatches).toMatchObject({
        total: 3,
        count: 1,
        byTask: { "task-a": 1 },
      });
      expect(one.qaCatches.sample.map((entry) => entry.alsoCaughtBy)).toEqual([
        "reviewer",
        "none",
        "reviewer-after",
      ]);
      expect(one.roles["qa"]).toMatchObject({ turns: 2 });
      expect(one.roles["reviewer"]).toMatchObject({ turns: 2 });
      expect(one.roles["acceptance"]).toBeUndefined();
      expect(one.roles["deep-review"]).toBeUndefined();
    } finally {
      removeTreeSync(root);
    }
  });
});
