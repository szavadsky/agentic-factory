import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeFileSync, removeTreeSync } from "../../src/core/fs-retry.js";
import {
  CICD_ESCALATION_STEP,
  CICD_REPAIR_TYPE,
} from "../../src/kernel/cicd-repair-types.js";
import { derive } from "../../src/kernel/derive.js";
import { namedTestFiles } from "../../src/kernel/dev-cicd-test-files.js";
import { DEV_PIPELINE_STEP } from "../../src/kernel/dev-cicd-types.js";
import { next } from "../../src/kernel/next.js";
import { devPipelineOutcomeSchema } from "../../src/kernel/types/outcome.js";
import type { OpenDevCicdConcern, StepRecord } from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
import { makeFlow, makeLimits } from "./dev-cicd-concern-helpers.js";
import { cause, rec, script, task } from "./helpers.js";
import { outcome } from "./test-env.js";

describe("dev CI/CD concern blocking and escalation", () => {
  it("flaky and too-slow incidents never block, before or after a cannot-close pipeline", () => {
    const flows = { "implement-review": makeFlow(), spike: makeFlow() };
    for (const kind of ["flaky", "too-slow"] as const) {
      const tasks = [
        task("dev-1"),
        task("dev-2"),
        task("spk", { kind: "spike", flow: "spike" }),
        task("cicd-repair-1", {
          type: CICD_REPAIR_TYPE,
          source: "cicd-concern 1",
        }),
      ];
      const raise: StepRecord[] = [
        rec(1, {
          slug: "dev-1",
          step: "implement",
          outcome: outcome({
            ending: { ending: "integrate" },
            summary: "done",
            cicdConcern: { kind, summary: `${kind} CI incident` },
          }),
        }),
      ];
      const raisedOnly = derive(tasks, raise, flows);
      expect(raisedOnly.cicdConcern?.blocking).toBe(false);
      expect(
        next(raisedOnly, makeLimits(flows), new Set()).map((a) =>
          "slug" in a ? a.slug : a.kind,
        ),
      ).toContain("dev-2");

      const withPipeline = derive(
        tasks,
        [
          ...raise,
          script(2, {
            slug: "dev-1",
            step: DEV_PIPELINE_STEP,
            ok: true,
            cicdPipeline: {
              concernSeq: 1,
              kind,
              outcome: "cannot close",
              summary: "still failing; repair task cicd-repair-1",
              worktree: "/tmp/wt/dev-1",
            },
          }),
        ],
        flows,
      );
      expect(withPipeline.cicdConcern?.blocking).toBe(false);
      expect(withPipeline.cicdConcern?.repairSlug).toBe("cicd-repair-1");
      const slugs = next(withPipeline, makeLimits(flows), new Set()).map((a) =>
        "slug" in a ? a.slug : a.kind,
      );
      expect(slugs).toContain("cicd-repair-1");
      expect(slugs).toContain("dev-2");
    }
  });

  it("a legacy cannot-close incident with no repair stays pending until a cicd-escalation record, and an architect record does not own it", () => {
    const flows = { "implement-review": makeFlow(), spike: makeFlow() };
    const tasks = [
      task("dev-1"),
      task("dev-2"),
      task("spk", { kind: "spike", flow: "spike" }),
    ];
    const records: StepRecord[] = [
      rec(1, {
        slug: "dev-1",
        step: "implement",
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: "done",
          cicdConcern: {
            kind: "failing",
            summary: "goal-branch suite is red",
          },
        }),
      }),
      script(2, {
        slug: "dev-1",
        step: DEV_PIPELINE_STEP,
        ok: true,
        cicdPipeline: {
          concernSeq: 1,
          kind: "failing",
          outcome: "cannot close",
          couldNotStart: true,
          summary: "dev-pipeline could not run: no tests gate",
          worktree: "/tmp/wt/dev-1",
        },
      }),
      rec(3, {
        slug: undefined,
        step: "architect",
        outcome: outcome({
          decision: "continue",
          summary: "architect reviewed the legacy incident",
        }),
      }),
    ];

    const pending = derive(tasks, records, flows);
    expect(pending.cicdConcern).toBeDefined();
    expect(pending.cicdConcern?.repairSlug).toBeUndefined();
    expect(pending.cicdConcern?.blocking).toBe(false);
    expect(pending.cicdEscalationsDue).toBeUndefined();

    const owned = derive(
      tasks,
      [
        ...records,
        script(4, {
          slug: "dev-1",
          step: CICD_ESCALATION_STEP,
          ok: true,
          cicdEscalation: {
            concernSeq: 1,
            repairSlug: "plan:cicd-architect",
            gating: false,
          },
          outcome: outcome({
            status: "done",
            summary: "surgery",
            concerns: [],
          }),
        }),
      ],
      flows,
    );
    expect(owned.cicdConcern).toBeUndefined();
  });

  it("a parked temporary-workaround repair is due for escalation until a cicd-escalation record owns it", () => {
    const flows = { "implement-review": makeFlow(), spike: makeFlow() };
    const tasks = [
      task("dev-1"),
      task("dev-2"),
      task("cicd-repair-1", {
        type: CICD_REPAIR_TYPE,
        source: "cicd-concern 1",
      }),
    ];
    const records: StepRecord[] = [
      rec(1, {
        slug: "dev-1",
        step: "implement",
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: "done",
          cicdConcern: {
            kind: "failing",
            summary: "goal-branch suite is red",
          },
        }),
      }),
      script(2, {
        slug: "dev-1",
        step: DEV_PIPELINE_STEP,
        ok: true,
        cicdPipeline: {
          concernSeq: 1,
          kind: "failing",
          outcome: "temporary workaround",
          summary: "skipped the red file; repair task cicd-repair-1",
          worktree: "/tmp/wt/dev-1",
        },
      }),
      script(3, {
        slug: "cicd-repair-1",
        step: "park",
        ok: true,
        cause: cause("gates: still red"),
      }),
    ];

    const parked = derive(tasks, records, flows);
    expect(parked.cicdConcern).toBeUndefined();
    expect(parked.cicdEscalationsDue).toEqual([
      {
        concernSeq: 1,
        slug: "dev-1",
        kind: "failing",
        summary: "goal-branch suite is red",
        pipelineSummary: "skipped the red file; repair task cicd-repair-1",
        repairSlug: "cicd-repair-1",
        repairStatus: "parked",
        gating: true,
      },
    ]);

    const owned = derive(
      tasks,
      [
        ...records,
        script(4, {
          slug: "dev-1",
          step: CICD_ESCALATION_STEP,
          ok: true,
          cicdEscalation: {
            concernSeq: 1,
            repairSlug: "cicd-repair-1",
            gating: true,
          },
          outcome: outcome({
            status: "done",
            summary: "escalated for architectural surgery",
            concerns: [],
          }),
        }),
      ],
      flows,
    );
    expect(owned.cicdEscalationsDue).toBeUndefined();
  });

  it("the legacy architect-design-needed spelling parses as cannot close", () => {
    const parsed = devPipelineOutcomeSchema.safeParse(
      "architect design needed",
    );
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data).toBe("cannot close");
  });

  it("names only existing worktree-relative test files from a flaky concern", () => {
    const root = makeTmp("factory-named-tests-");
    const outside = path.join(
      root,
      "..",
      `${path.basename(root)}-escape.test.ts`,
    );
    try {
      fs.mkdirSync(path.join(root, "test/kernel"), { recursive: true });
      fs.writeFileSync(path.join(root, "test/kernel/real.test.ts"), "");
      fs.writeFileSync(outside, "");
      const concern = {
        concernSeq: 1,
        slug: "dev-1",
        step: "implement",
        kind: "flaky",
        summary:
          "test/kernel/real.test.ts and test/kernel/gone.test.ts flake under load",
        evidence: `gh run view 42 named ${outside}`,
      } satisfies OpenDevCicdConcern;
      expect(namedTestFiles(concern, root)).toEqual([
        "test/kernel/real.test.ts",
      ]);
    } finally {
      removeTreeSync(root);
      removeFileSync(outside);
    }
  });
});
