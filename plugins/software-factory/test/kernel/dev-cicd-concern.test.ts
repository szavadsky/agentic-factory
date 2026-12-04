import fs from "node:fs";
import path from "node:path";
import { makeTmp } from "../helpers/tmp.js";
import { describe, expect, it } from "bun:test";
import { repoConfigSchema } from "../../src/kernel/config/repo-schema.js";
import { derive } from "../../src/kernel/derive.js";
import { openDevCicdConcern } from "../../src/kernel/dev-cicd.js";
import { namedTestFiles } from "../../src/kernel/dev-cicd-flaky.js";
import { DEV_PIPELINE_STEP } from "../../src/kernel/dev-cicd-types.js";
import { next } from "../../src/kernel/next.js";
import { parseOutcome, validateExpectation } from "../../src/kernel/outcome.js";
import { OUTCOME_SCHEMAS } from "../../src/kernel/outcome-schemas.js";
import type {
  FlowDefinition,
  Limits,
  OpenDevCicdConcern,
  StepRecord,
} from "../../src/kernel/types.js";
import { cause, rec, script, task } from "./helpers.js";
import { outcome } from "./s2-helpers.js";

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

describe("dev CI/CD concern schemas and pure state", () => {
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

  it("validates structured cicdConcern kinds and architect resolveCicdConcern contract", () => {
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

    const withResolve = parseOutcome(
      `status: done\nsummary: arch\nconcerns: []\ndecision: continue\nresolveCicdConcern: false\n`,
      OUTCOME_SCHEMAS.architect,
    );
    expect(validateExpectation(withResolve, "architect")).toEqual([]);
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
      needsArchitect: false,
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

  it("keeps development blocked on architect design needed until architect resolves it", () => {
    const flows = { "implement-review": makeFlow(), spike: makeFlow() };
    const tasks = [
      task("dev-1"),
      task("dev-2"),
      task("spk", { kind: "spike", flow: "spike" }),
    ];
    const baseRecords: StepRecord[] = [
      rec(1, {
        slug: "dev-1",
        step: "implement",
        outcome: outcome({
          summary: "flaky CI",
          cicdConcern: {
            kind: "flaky",
            summary: "random timeout in CI runner",
          },
        }),
      }),
      script(2, {
        slug: "dev-1",
        step: DEV_PIPELINE_STEP,
        ok: true,
        cicdPipeline: {
          concernSeq: 1,
          kind: "flaky",
          outcome: "architect design needed",
          summary: "runner needs isolation split",
          worktree: "/tmp/wt/dev-1",
        },
      }),
    ];

    const waitingArch = derive(tasks, baseRecords, flows);
    expect(waitingArch.cicdConcern?.needsArchitect).toBe(true);
    expect(
      next(waitingArch, makeLimits(flows), new Set()).map((a) =>
        "slug" in a ? a.slug : a.kind,
      ),
    ).toEqual(["spk"]);

    // Architect holding the block (`resolveCicdConcern: false`) keeps development blocked.
    const stillBlocked = openDevCicdConcern(tasks, [
      ...baseRecords,
      rec(3, {
        slug: undefined,
        step: "architect",
        outcome: outcome({
          decision: "continue",
          resolveCicdConcern: false,
          summary: "waiting for spike data",
        }),
      }),
    ]);
    expect(stillBlocked?.needsArchitect).toBe(true);

    // Architect resolving design closes the concern permanently.
    const resolvedState = derive(
      tasks,
      [
        ...baseRecords,
        rec(4, {
          slug: undefined,
          step: "architect",
          outcome: outcome({
            decision: "continue",
            summary: "updated CI design and plan",
          }),
        }),
      ],
      flows,
    );
    expect(resolvedState.cicdConcern).toBeUndefined();
    const unblockedSlugs = next(
      resolvedState,
      makeLimits(flows),
      new Set(),
    ).map((a) => ("slug" in a ? a.slug : a.kind));
    expect(unblockedSlugs).toContain("dev-2");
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
        needsArchitect: false,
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
