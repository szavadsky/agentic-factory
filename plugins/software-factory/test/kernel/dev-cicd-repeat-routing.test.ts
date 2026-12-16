import { describe, expect, it } from "bun:test";
import { appendInfra } from "../../src/kernel/context-pack/append.js";
import { derive } from "../../src/kernel/derive.js";
import { CICD_ESCALATION_STEP } from "../../src/kernel/cicd-repair-types.js";
import { cicdIncidentIdentity } from "../../src/kernel/dev-cicd-incidents.js";
import { DEV_PIPELINE_STEP } from "../../src/kernel/dev-cicd-types.js";
import { DEFAULT_FLOWS } from "../../src/kernel/derive-task.js";
import { next } from "../../src/kernel/next.js";
import { buildStatus } from "../../src/kernel/status.js";
import { statusSchema } from "../../src/kernel/status-schema.js";
import type {
  CicdIncidentDisposition,
  CoalescedCicdConcern,
  Limits,
  StepRecord,
} from "../../src/kernel/types.js";
import { rec, script, task } from "./helpers.js";
import { sectionPackInput } from "./context-pack-fixtures.js";
import { outcome } from "./test-env.js";

const SUMMARY = "tests gate wrapper cannot start on Windows";
const EVIDENCE = "run-tests-cached.ts: turbo is not installed; exit 1";

function raise(
  seq: number,
  slug: string,
  patch: {
    summary?: string;
    evidence?: string | null;
    kind?: "failing" | "too-slow" | "flaky";
  } = {},
): StepRecord {
  const summary = patch.summary ?? SUMMARY;
  const evidence =
    patch.evidence === null ? undefined : (patch.evidence ?? EVIDENCE);
  return rec(seq, {
    slug,
    step: "implement",
    round: 1,
    outcome: outcome({
      summary: "development turn",
      cicdConcern: {
        kind: patch.kind ?? "failing",
        summary,
        ...(evidence ? { evidence } : {}),
      },
    }),
  });
}

function pipeline(
  seq: number,
  concernSeq: number,
  patch: Partial<NonNullable<StepRecord["cicdPipeline"]>> = {},
): StepRecord {
  return script(seq, {
    slug: "dev-1",
    step: DEV_PIPELINE_STEP,
    ok: true,
    cicdPipeline: {
      concernSeq,
      kind: "failing",
      outcome: "cannot close",
      summary: "dev-pipeline could not run: command timed out",
      worktree: "/tmp/wt/dev-1",
      couldNotStart: true,
      ...patch,
    },
  });
}

function escalation(seq: number, concernSeq = 1): StepRecord {
  return script(seq, {
    slug: "dev-1",
    step: CICD_ESCALATION_STEP,
    ok: true,
    cicdEscalation: {
      concernSeq,
      repairSlug: "plan:cicd-architect",
      gating: false,
    },
    outcome: outcome({
      status: "done",
      summary: "filed into the concerns funnel",
    }),
  });
}

const TASKS = [task("dev-1"), task("dev-2")];
const LIMITS: Limits = {
  flows: DEFAULT_FLOWS,
  iterations: 2,
  planCheckRounds: 2,
};

function dispositionFor(
  seq: number,
  resolvedSeq: number,
): CicdIncidentDisposition {
  return {
    identity: cicdIncidentIdentity({ kind: "failing", summary: SUMMARY }),
    kind: "escalation",
    seq,
    resolvedSeq,
    outcome: "cannot close",
    couldNotStart: true,
    source: "dev-1 implement r1",
    worktree: "/tmp/wt/dev-1",
  };
}

const TASK_DISPOSITION: CicdIncidentDisposition = {
  identity: cicdIncidentIdentity({ kind: "failing", summary: SUMMARY }),
  kind: "task",
  seq: 2,
  outcome: "temporary workaround",
  worktree: "/tmp/wt/dev-1",
  slug: "cicd-repair-1",
  source: "dev-1 implement r1",
};

describe("dev CI/CD repeat routing", () => {
  it("an exact repeat of an escalation-owned incident carries its disposition", () => {
    const records = [
      raise(1, "dev-1"),
      pipeline(2, 1),
      escalation(3),
      raise(4, "dev-2"),
    ];
    const state = derive(TASKS, records);

    expect(state.cicdConcern?.concernSeq).toBe(4);
    expect(state.cicdConcern?.repeatOf).toEqual(dispositionFor(2, 3));
    expect(state.cicdConcern?.pipelineSeq).toBeUndefined();
  });

  it("a task-flow replay raises the same incident, not a second one", () => {
    const records = [
      raise(1, "dev-1"),
      pipeline(2, 1),
      escalation(3),
      raise(4, "dev-2"),
      raise(5, "dev-2"),
    ];
    const state = derive(TASKS, records);
    expect(state.cicdConcern?.concernSeq).toBe(4);
    expect(state.cicdConcern?.repeatOf).toEqual(dispositionFor(2, 3));
  });

  it("the coalescing record closes the repeat and keeps its source and disposition in status", () => {
    const disposition = dispositionFor(2, 3);
    const records = [
      raise(1, "dev-1"),
      pipeline(2, 1),
      escalation(3),
      raise(4, "dev-2"),
      pipeline(5, 4, { coalesced: disposition }),
    ];
    const state = derive(TASKS, records);

    expect(state.cicdConcern).toBeUndefined();
    expect(state.cicdCoalesced).toEqual([
      {
        seq: 5,
        concernSeq: 4,
        slug: "dev-2",
        step: "implement",
        source: "dev-2 implement r1",
        kind: "failing",
        summary: SUMMARY,
        evidence: EVIDENCE,
        disposition,
      },
    ]);
    const status = buildStatus({ goal: "demo", state, records, tasks: TASKS });
    expect(status.cicdCoalesced).toEqual(state.cicdCoalesced);
    expect(statusSchema.parse(status).cicdCoalesced).toEqual(
      state.cicdCoalesced,
    );
  });

  it("keeps the coalesced source and disposition in the pack", () => {
    const disposition = dispositionFor(2, 3);
    const coalesced: CoalescedCicdConcern = {
      seq: 5,
      concernSeq: 4,
      slug: "dev-2",
      step: "implement",
      source: "dev-2 implement r1",
      kind: "failing",
      summary: SUMMARY,
      evidence: EVIDENCE,
      disposition,
    };
    const input = sectionPackInput();
    input.cicdCoalesced = [coalesced];
    const lines: string[] = [];
    appendInfra(lines, input);
    const text = lines.join("\n");
    expect(text).toContain("Coalesced goal-branch CI/CD repeats");
    expect(text).toContain("dev-2 implement r1");
    expect(text).toContain("coalesced to record #2");
    expect(text).toContain("disposition from `dev-1 implement r1`");
  });

  it("a distinct pending report survives the owned incident resolving", () => {
    const records = [
      raise(1, "dev-1"),
      raise(2, "dev-2", { summary: "a different CI failure" }),
      pipeline(3, 1),
      escalation(4),
    ];
    const state = derive(TASKS, records);
    expect(state.cicdConcern?.concernSeq).toBe(2);
    expect(state.cicdConcern?.summary).toBe("a different CI failure");
    expect(state.cicdConcern?.repeatOf).toBeUndefined();
    expect(
      next(state, LIMITS, new Set()).find(
        (action) => action.kind === "dev-pipeline",
      ),
    ).toEqual({ kind: "dev-pipeline", slug: "dev-2", concernSeq: 2 });
  });

  it("new evidence is not an exact repeat", () => {
    const records = [
      raise(1, "dev-1"),
      pipeline(2, 1),
      escalation(3),
      raise(4, "dev-2", { evidence: "another run with a different log" }),
    ];
    const state = derive(TASKS, records);
    expect(state.cicdConcern?.concernSeq).toBe(4);
    expect(state.cicdConcern?.repeatOf).toBeUndefined();
  });

  it("a different concern kind is an uncertain match, not a repeat", () => {
    const records = [
      raise(1, "dev-1"),
      pipeline(2, 1),
      escalation(3),
      raise(4, "dev-2", { kind: "too-slow" }),
    ];
    const state = derive(TASKS, records);
    expect(state.cicdConcern?.concernSeq).toBe(4);
    expect(state.cicdConcern?.repeatOf).toBeUndefined();
  });

  it("a green verdict makes the next identical report a recurrence", () => {
    const records = [
      raise(1, "dev-1"),
      pipeline(2, 1, {
        outcome: "ok",
        summary: "fast gates green",
        couldNotStart: undefined,
      }),
      raise(3, "dev-2"),
    ];
    const state = derive(TASKS, records);
    expect(state.cicdConcern?.concernSeq).toBe(3);
    expect(state.cicdConcern?.repeatOf).toBeUndefined();
  });

  it("a landed repair makes the next identical report a recurrence", () => {
    const repair = task("cicd-repair-1", {
      type: "cicd-repair",
      source: "cicd-concern 1",
    });
    const records = [
      raise(1, "dev-1"),
      pipeline(2, 1, {
        outcome: "temporary workaround",
        summary: "skipped the flaky file",
        couldNotStart: undefined,
      }),
      script(3, { slug: "cicd-repair-1", step: "merge", ok: true }),
      raise(4, "dev-2"),
    ];
    const state = derive([...TASKS, repair], records);
    expect(state.tasks["cicd-repair-1"]?.status).toBe("merged");
    expect(state.cicdConcern?.concernSeq).toBe(4);
    expect(state.cicdConcern?.repeatOf).toBeUndefined();
  });

  it("a repeat coalesced before its repair lands is a recurrence afterwards", () => {
    const repair = task("cicd-repair-1", {
      type: "cicd-repair",
      source: "cicd-concern 1",
    });
    const records = [
      raise(1, "dev-1"),
      pipeline(2, 1, {
        outcome: "temporary workaround",
        summary: "skipped the flaky file",
        couldNotStart: undefined,
      }),
      raise(4, "dev-2"),
      pipeline(5, 4, { coalesced: TASK_DISPOSITION }),
      script(6, { slug: "cicd-repair-1", step: "merge", ok: true }),
      raise(8, "dev-2"),
    ];
    const state = derive([...TASKS, repair], records);

    expect(state.cicdConcern?.concernSeq).toBe(8);
    expect(state.cicdConcern?.repeatOf).toBeUndefined();
  });

  it("a repeat raised while its repair is pending keeps its disposition", () => {
    const repair = task("cicd-repair-1", {
      type: "cicd-repair",
      source: "cicd-concern 1",
    });
    const records = [
      raise(1, "dev-1"),
      pipeline(2, 1, {
        outcome: "temporary workaround",
        summary: "skipped the flaky file",
        couldNotStart: undefined,
      }),
      raise(3, "dev-2"),
      script(4, { slug: "cicd-repair-1", step: "merge", ok: true }),
    ];
    const state = derive([...TASKS, repair], records);

    expect(state.cicdConcern?.concernSeq).toBe(3);
    expect(state.cicdConcern?.repeatOf).toEqual(TASK_DISPOSITION);
  });

  it("a raise after its repair lands is a recurrence, not the pending repeat", () => {
    const repair = task("cicd-repair-1", {
      type: "cicd-repair",
      source: "cicd-concern 1",
    });
    const records = [
      raise(1, "dev-1"),
      pipeline(2, 1, {
        outcome: "temporary workaround",
        summary: "skipped the flaky file",
        couldNotStart: undefined,
      }),
      raise(3, "dev-2"),
      script(4, { slug: "cicd-repair-1", step: "merge", ok: true }),
      raise(5, "dev-2"),
    ];
    const state = derive([...TASKS, repair], records);

    expect(state.cicdConcern?.concernSeq).toBe(5);
    expect(state.cicdConcern?.repeatOf).toBeUndefined();
  });

  it("a coalescing record after the repair landing cannot re-open the repeat", () => {
    const repair = task("cicd-repair-1", {
      type: "cicd-repair",
      source: "cicd-concern 1",
    });
    const records = [
      raise(1, "dev-1"),
      pipeline(2, 1, {
        outcome: "temporary workaround",
        summary: "skipped the flaky file",
        couldNotStart: undefined,
      }),
      raise(3, "dev-2"),
      script(4, { slug: "cicd-repair-1", step: "merge", ok: true }),
      pipeline(5, 3, { coalesced: TASK_DISPOSITION }),
      raise(6, "dev-2"),
    ];
    const state = derive([...TASKS, repair], records);

    expect(state.cicdConcern?.concernSeq).toBe(6);
    expect(state.cicdConcern?.repeatOf).toBeUndefined();
  });

  it("a finished repair also ends the coalesced repeat's owned scope", () => {
    const repair = task("cicd-repair-1", {
      type: "cicd-repair",
      source: "cicd-concern 1",
    });
    const records = [
      raise(1, "dev-1"),
      pipeline(2, 1, {
        outcome: "temporary workaround",
        summary: "skipped the flaky file",
        couldNotStart: undefined,
      }),
      raise(4, "dev-2"),
      pipeline(5, 4, { coalesced: TASK_DISPOSITION }),
      script(6, { slug: "cicd-repair-1", step: "finish", ok: true }),
      raise(8, "dev-2"),
    ];
    const state = derive([...TASKS, repair], records);

    expect(state.cicdConcern?.concernSeq).toBe(8);
    expect(state.cicdConcern?.repeatOf).toBeUndefined();
  });
});
