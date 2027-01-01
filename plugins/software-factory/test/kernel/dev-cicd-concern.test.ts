import { describe, expect, it } from "bun:test";
import {
  CICD_ESCALATION_STEP,
  CICD_REPAIR_TYPE,
} from "../../src/kernel/cicd-repair-types.js";
import { repoConfigSchema } from "../../src/kernel/config/repo-schema.js";
import { derive } from "../../src/kernel/derive.js";
import { DEV_PIPELINE_STEP } from "../../src/kernel/dev-cicd-types.js";
import { next } from "../../src/kernel/next.js";
import {
  parseOutcome,
  parseOutcomeDetailed,
} from "../../src/kernel/outcome.js";
import { OUTCOME_SCHEMAS } from "../../src/kernel/outcome-schemas.js";
import type { StepRecord } from "../../src/kernel/types.js";
import { makeFlow, makeLimits } from "./dev-cicd-concern-helpers.js";
import { cause, rec, script, task } from "./helpers.js";
import { outcome } from "./test-env.js";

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

  it("validates structured cicdConcern kinds and drops resolveCicdConcern with a note", () => {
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

    const arch = parseOutcomeDetailed(
      `status: done\nsummary: arch\nconcerns: []\ndecision: continue\nresolveCicdConcern: false\n`,
      OUTCOME_SCHEMAS.architect,
    );
    expect(arch.outcome).not.toHaveProperty("resolveCicdConcern");
    expect(arch.advisories).toEqual([
      "invocation schema: $.resolveCicdConcern: unexpected field",
    ]);
    const rev = parseOutcomeDetailed(
      `ending:\n  ending: integrate\nsummary: rev\nconcerns: []\nverdict: approve\nresolveCicdConcern: false\n`,
      OUTCOME_SCHEMAS.review,
    );
    expect(rev.outcome).not.toHaveProperty("resolveCicdConcern");
    expect(rev.advisories).toEqual([
      "invocation schema: $.resolveCicdConcern: unexpected field",
    ]);
  });

  it("never raises a CI/CD concern from free-text summaries or concerns[]", () => {
    const tasks = [task("dev-1")];
    const records: StepRecord[] = [
      rec(1, {
        slug: "dev-1",
        step: "implement",
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: "goal-branch CI/CD is failing and flaky and too slow",
          concerns: [
            {
              kind: "risk",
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
  it("dispatches dev-pipeline ahead of base: holds new author turns while checks and spikes go, and closes permanently", () => {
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
        repo: "r1",
        slug: "dev-1",
        step: "implement",
        outcome: outcome({
          ending: { ending: "integrate" },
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
      repo: "r1",
      slug: "dev-1",
      step: "implement",
      kind: "failing",
      summary: "goal-branch tests gate fails on Linux",
      evidence: "gh run view 42",
    });

    const actionsBeforePipeline = next(raised, makeLimits(flows), new Set());
    expect(actionsBeforePipeline).toEqual([
      { kind: "dev-pipeline", slug: "dev-1", concernSeq: 2 },
      { kind: "checks", slug: "dev-1" },
      { kind: "step", slug: "spk", step: "implement", round: 1 },
    ]);

    // While dev-pipeline is in flight, the gating red holds new author turns
    // (cont and dev-2) while checks and spikes dispatch.
    const whileRunning = next(
      raised,
      makeLimits(flows),
      new Set(["__dev_pipeline__"]),
    );
    expect(whileRunning).toEqual([
      { kind: "checks", slug: "dev-1" },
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

  it("failing cannot close opens one repair, holds new author turns while checks, repair and spikes go, and its merge addresses the incident", () => {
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
    ).toEqual(["cicd-repair-1", "dev-1", "spk"]);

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
            ending: { ending: "integrate" },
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
