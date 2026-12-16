import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  CICD_ESCALATION_STEP,
  CICD_REPAIR_TYPE,
} from "../../src/kernel/cicd-repair-types.js";
import { repoConfigSchema } from "../../src/kernel/config/repo-schema.js";
import { derive } from "../../src/kernel/derive.js";
import { namedTestFiles } from "../../src/kernel/dev-cicd-flaky.js";
import { DEV_PIPELINE_STEP } from "../../src/kernel/dev-cicd-types.js";
import { next } from "../../src/kernel/next.js";
import { parseOutcome } from "../../src/kernel/outcome.js";
import { OUTCOME_SCHEMAS } from "../../src/kernel/outcome-schemas.js";
import type {
  FlowDefinition,
  Limits,
  OpenDevCicdConcern,
  StepRecord,
} from "../../src/kernel/types.js";
import { devPipelineOutcomeSchema } from "../../src/kernel/types/outcome.js";
import { makeTmp } from "../helpers/tmp.js";
import { cause, rec, script, task } from "./helpers.js";
import { outcome } from "./test-env.js";

function makeFlow(): FlowDefinition {
  return {
    steps: [
      { id: "implement", prompt: "implementer", alias: "implementer" },
      {
        id: "review",
        prompt: "reviewer",
        alias: "reviewer",
        review: true,
        changeRequests: 2,
      },
    ],
  };
}

function makeLimits(flows: Record<string, FlowDefinition>): Limits {
  return {
    flows,
    iterations: 2,
    planCheckRounds: 2,
  };
}

describe("dev CI/CD concern schemas", () => {
  it("parses devPipeline as single string or list in repoConfigSchema", () => {
    const base = { baseBranch: "main" };
    expect(repoConfigSchema.parse(base).devPipeline).toBeUndefined();
    expect(
      repoConfigSchema.parse({ ...base, devPipeline: "bin/fix-ci.sh" })
        .devPipeline,
    ).toEqual(["bin/fix-ci.sh"]);
    expect(
      repoConfigSchema.parse({
        ...base,
        devPipeline: ["bin/check-ci.sh", "bin/fix-ci.sh"],
      }).devPipeline,
    ).toEqual(["bin/check-ci.sh", "bin/fix-ci.sh"]);
  });

  it("validates structured cicdConcern kinds and rejects resolveCicdConcern", () => {
    const tooSlow = parseOutcome(
      `status: done\nsummary: slowed\nconcerns: []\ncicdConcern:\n  kind: "too slow"\n  summary: CI takes 45 minutes\n`,
    );
    expect(tooSlow.cicdConcern).toEqual({
      kind: "too-slow",
      summary: "CI takes 45 minutes",
    });
    const slowAlias = parseOutcome(
      `status: done\nsummary: slow\nconcerns: []\ncicdConcern:\n  kind: slow\n  summary: CI queued too long\n`,
    );
    expect(slowAlias.cicdConcern?.kind).toBe("too-slow");

    expect(() =>
      parseOutcome(
        `status: done\nsummary: bad\nconcerns: []\ncicdConcern:\n  kind: broken-free-text\n  summary: bad\n`,
      ),
    ).toThrow();

    expect(() =>
      parseOutcome(
        `status: done\nsummary: arch\nconcerns: []\ndecision: continue\nresolveCicdConcern: false\n`,
        OUTCOME_SCHEMAS.architect,
      ),
    ).toThrow(/resolveCicdConcern/);
    expect(() =>
      parseOutcome(
        `status: done\nsummary: rev\nconcerns: []\nverdict: approve\nresolveCicdConcern: false\n`,
        OUTCOME_SCHEMAS.review,
      ),
    ).toThrow(/resolveCicdConcern/);
  });

  it("never raises a CI/CD concern from free-text summaries or concerns[]", () => {
    const tasks = [task("dev-1")];
    const records: StepRecord[] = [
      rec(1, {
        slug: "dev-1",
        step: "implement",
        outcome: outcome({
          summary: "goal-branch CI/CD is failing and flaky and too slow",
          concerns: [
            {
              kind: "risk",
              calibration: "architect",
              text: "CI/CD workflow is failing on main",
            },
          ],
          forward: ["ci/cd failing on main"],
        }),
      }),
    ];
    const state = derive(tasks, records);
    expect(state.cicdConcern).toBeUndefined();
  });
});

describe("dev CI/CD concern pure state", () => {
  it("dispatches dev-pipeline ahead of base: continuations, blocks development tasks while allowing spikes, and closes permanently", () => {
    const flows = { "implement-review": makeFlow(), spike: makeFlow() };
    const tasks = [
      task("prev"),
      task("cont", { base: "prev" }),
      task("dev-1"),
      task("dev-2"),
      task("spk", { kind: "spike", flow: "spike" }),
    ];

    const records: StepRecord[] = [
      script(1, {
        slug: "prev",
        step: "park",
        ok: true,
        cause: cause("empty-diff: parked prev"),
      }),
      rec(2, {
        slug: "dev-1",
        step: "implement",
        outcome: outcome({
          summary: "done",
          cicdConcern: {
            kind: "failing",
            summary: "goal-branch tests gate fails on Linux",
            evidence: "gh run view 42",
          },
        }),
      }),
    ];

    const raised = derive(tasks, records, flows);
    expect(raised.cicdConcern).toEqual({
      concernSeq: 2,
      slug: "dev-1",
      step: "implement",
      kind: "failing",
      summary: "goal-branch tests gate fails on Linux",
      evidence: "gh run view 42",
    });

    const actionsBeforePipeline = next(raised, makeLimits(flows), new Set());
    expect(actionsBeforePipeline[0]).toEqual({
      kind: "dev-pipeline",
      slug: "dev-1",
      concernSeq: 2,
    });
    expect(
      actionsBeforePipeline
        .filter((a): a is Extract<typeof a, { slug: string }> => "slug" in a)
        .map((a) => a.slug),
    ).toEqual(["dev-1", "spk"]);

    // While dev-pipeline is in flight, development tasks stay blocked and spikes dispatch.
    const whileRunning = next(
      raised,
      makeLimits(flows),
      new Set(["__dev_pipeline__"]),
    );
    expect(whileRunning).toEqual([
      { kind: "step", slug: "spk", step: "implement", round: 1 },
    ]);

    // Closing outcomes unblock development and never re-block for the same concernSeq.
    for (const closing of ["ok", "fixed", "temporary workaround"] as const) {
      const closedRecords: StepRecord[] = [
        ...records,
        script(3, {
          slug: "dev-1",
          step: DEV_PIPELINE_STEP,
          ok: true,
          cicdPipeline: {
            concernSeq: 2,
            kind: "failing",
            outcome: closing,
            summary: `pipeline ${closing}`,
            worktree: "/tmp/wt/dev-1",
          },
        }),
      ];
      const closed = derive(tasks, closedRecords, flows);
      expect(closed.cicdConcern).toBeUndefined();
      const resumed = next(closed, makeLimits(flows), new Set());
      const slugs = resumed
        .filter((a): a is Extract<typeof a, { slug: string }> => "slug" in a)
        .map((a) => a.slug);
      expect(slugs).toEqual(["dev-1", "cont", "dev-2", "spk"]);
    }
  });

  it("failing cannot close opens one repair, blocks development except the repair, and its merge addresses the incident", () => {
    const flows = { "implement-review": makeFlow(), spike: makeFlow() };
    const tasks = [
      task("dev-1"),
      task("dev-2"),
      task("spk", { kind: "spike", flow: "spike" }),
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
          summary: "still red; repair task cicd-repair-1",
          worktree: "/tmp/wt/dev-1",
        },
      }),
    ];

    const raised = derive(tasks, records, flows);
    expect(raised.cicdConcern).toMatchObject({
      concernSeq: 1,
      kind: "failing",
      pipelineOutcome: "cannot close",
      repairSlug: "cicd-repair-1",
    });
    expect(raised.cicdConcern?.blocking).toBeUndefined();
    expect(
      next(raised, makeLimits(flows), new Set()).map((a) =>
        "slug" in a ? a.slug : a.kind,
      ),
    ).toEqual(["cicd-repair-1", "spk"]);

    const merged = derive(
      tasks,
      [
        ...records,
        script(3, { slug: "cicd-repair-1", step: "merge", ok: true }),
      ],
      flows,
    );
    expect(merged.cicdConcern).toBeUndefined();
    expect(merged.cicdEscalationsDue).toBeUndefined();
    expect(
      next(merged, makeLimits(flows), new Set()).map((a) =>
        "slug" in a ? a.slug : a.kind,
      ),
    ).toContain("dev-2");
  });

  it("a parked cannot-close repair makes the incident due for escalation, and a cicd-escalation record owns it", () => {
    const flows = { "implement-review": makeFlow(), spike: makeFlow() };
    const tasks = [
      task("dev-1"),
      task("dev-2"),
      task("spk", { kind: "spike", flow: "spike" }),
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
          summary: "still red; repair task cicd-repair-1",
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
    expect(parked.cicdConcern).toMatchObject({
      concernSeq: 1,
      kind: "failing",
      repairSlug: "cicd-repair-1",
    });
    expect(parked.cicdEscalationsDue).toEqual([
      {
        concernSeq: 1,
        slug: "dev-1",
        kind: "failing",
        summary: "goal-branch suite is red",
        pipelineSummary: "still red; repair task cicd-repair-1",
        repairSlug: "cicd-repair-1",
        repairStatus: "parked",
        gating: true,
      },
    ]);

    const escalatedRecords: StepRecord[] = [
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
          concerns: [
            {
              kind: "risk",
              calibration: "architect",
              text: "CI failure needs architectural investigation",
            },
          ],
        }),
      }),
    ];
    const escalated = derive(tasks, escalatedRecords, flows);
    expect(escalated.cicdConcern).toBeUndefined();
    expect(escalated.cicdEscalationsDue).toBeUndefined();
    expect(
      next(escalated, makeLimits(flows), new Set()).map((a) =>
        "slug" in a ? a.slug : a.kind,
      ),
    ).toContain("dev-2");

    const repeated = derive(
      tasks,
      [
        ...escalatedRecords,
        rec(5, {
          slug: "dev-2",
          step: "implement",
          outcome: outcome({
            summary: "done",
            cicdConcern: {
              kind: "failing",
              summary: "goal-branch suite is red",
            },
          }),
        }),
      ],
      flows,
    );
    expect(repeated.cicdConcern?.concernSeq).toBe(5);
    expect(repeated.cicdConcern?.repeatOf).toMatchObject({
      kind: "escalation",
      seq: 2,
      resolvedSeq: 4,
    });
  });
});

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
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { force: true });
    }
  });
});
