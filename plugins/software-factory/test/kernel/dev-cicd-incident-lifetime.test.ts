import { describe, expect, it } from "bun:test";
import { recordedConcernId } from "../../src/core/concerns.js";
import { derive } from "../../src/kernel/derive.js";
import { devCicdGateCatalog } from "../../src/kernel/dev-cicd-gates.js";
import type { StepRecord } from "../../src/kernel/types.js";
import {
  escalation,
  pipeline,
  raise,
  SUMMARY,
} from "./dev-cicd-raise-helpers.js";
import { script, task } from "./helpers.js";

const TASKS = [task("dev-1"), task("dev-2")];
const ESCALATED_CONCERN = {
  kind: "risk" as const,
  text: `failing CI/CD concern still open after repair cicd-repair-1 closed parked: ${SUMMARY}`,
};

function settledGreen(seq: number, checks: StepRecord["checks"]): StepRecord {
  return script(seq, {
    slug: "dev-2",
    step: "merge-checks",
    ok: true,
    checks,
  });
}

describe("dev CI/CD incident evidence lifetime", () => {
  it("a matching settled green on a non-tester record ends an advisory incident so a fresh failure reopens", () => {
    const records = [
      raise(1, "dev-1"),
      pipeline(2, 1),
      settledGreen(3, [
        {
          name: "tests",
          ok: true,
          summary: "green",
          output: "",
          fingerprint: "tests:green",
        },
      ]),
      raise(4, "dev-2"),
    ];

    expect(derive(TASKS, records.slice(0, 3)).cicdConcern).toBeUndefined();
    const state = derive(TASKS, records);
    expect(state.cicdConcern?.concernSeq).toBe(4);
    expect(state.cicdConcern?.repeatOf).toBeUndefined();
    expect(state.cicdConcern?.pipelineSeq).toBeUndefined();
  });

  it("a matching settled green ends an escalation-owned incident so the next raise is a recurrence", () => {
    const records = [
      raise(1, "dev-1"),
      pipeline(2, 1),
      escalation(3),
      settledGreen(4, [
        {
          name: "tests",
          ok: true,
          summary: "green",
          output: "",
          fingerprint: "tests:green",
        },
      ]),
      raise(5, "dev-2"),
    ];
    const state = derive(TASKS, records);

    expect(state.cicdConcern?.concernSeq).toBe(5);
    expect(state.cicdConcern?.repeatOf).toBeUndefined();
  });

  it("a cleanup-unresolved pass does not end an advisory incident", () => {
    const records = [
      raise(1, "dev-1"),
      pipeline(2, 1),
      settledGreen(3, [
        {
          name: "tests",
          ok: true,
          summary: "green",
          output: "",
          fingerprint: "tests:green",
          details: {
            kind: "infra",
            cleanup: {
              cause: "seam cleanup unresolved: process table read failed",
            },
          },
        },
      ]),
      raise(4, "dev-2"),
    ];
    const state = derive(TASKS, records);

    expect(state.cicdConcern?.concernSeq).toBe(1);
    expect(state.cicdConcern?.pipelineSeq).toBe(2);
  });

  it("a green for a different gate than the one named does not end the incident", () => {
    const named = {
      summary: "typecheck gate wrapper cannot start",
      evidence: "typecheck: tsc missing",
    };
    const records = [
      raise(1, "dev-1", named),
      pipeline(2, 1),
      settledGreen(3, [
        {
          name: "typecheck",
          ok: false,
          summary: "red",
          output: "",
          fingerprint: "typecheck:red",
        },
        {
          name: "tests",
          ok: true,
          summary: "green",
          output: "",
          fingerprint: "tests:green",
        },
      ]),
      raise(4, "dev-2", named),
    ];
    const state = derive(TASKS, records);

    expect(state.cicdConcern?.concernSeq).toBe(1);
    expect(state.cicdConcern?.pipelineSeq).toBe(2);
  });

  it("a replay of the same timed-out observation with new timestamps and durations stays coalesced", () => {
    const records = [
      raise(1, "dev-1", {
        evidence: "tests gate timed out after 120s at 2026-01-01T00:00:00Z",
      }),
      pipeline(2, 1),
      escalation(3),
      raise(4, "dev-2", {
        evidence: "tests gate timed out after 95s at 2026-01-02T03:04:05Z",
      }),
    ];
    const state = derive(TASKS, records);

    expect(state.cicdConcern?.concernSeq).toBe(4);
    expect(state.cicdConcern?.repeatOf).toMatchObject({
      seq: 2,
      resolvedSeq: 3,
    });
  });

  it("an unrelated landing does not end an advisory incident's lifetime", () => {
    const records = [
      raise(1, "dev-1"),
      pipeline(2, 1),
      script(3, { slug: "dev-2", step: "merge", ok: true }),
      raise(4, "dev-2"),
    ];
    const state = derive(TASKS, records);

    expect(state.cicdConcern?.concernSeq).toBe(1);
    expect(state.cicdConcern?.pipelineSeq).toBe(2);
  });

  it("a linked funnel fix task landing after escalation ends the incident", () => {
    const records = [
      raise(1, "dev-1"),
      pipeline(2, 1),
      escalation(3, 1, ESCALATED_CONCERN),
      script(4, { slug: "fix-tests", step: "merge", ok: true }),
      raise(5, "dev-2"),
    ];
    const tasks = [
      ...TASKS,
      task("fix-tests", { concerns: [recordedConcernId(ESCALATED_CONCERN)] }),
    ];
    const state = derive(tasks, records);

    expect(state.cicdConcern?.concernSeq).toBe(5);
    expect(state.cicdConcern?.repeatOf).toBeUndefined();
  });

  it("an unlinked funnel fix task landing after escalation leaves the repeat coalesced", () => {
    const records = [
      raise(1, "dev-1"),
      pipeline(2, 1),
      escalation(3, 1, ESCALATED_CONCERN),
      script(4, { slug: "fix-tests", step: "merge", ok: true }),
      raise(5, "dev-2"),
    ];
    const tasks = [...TASKS, task("fix-tests")];
    const state = derive(tasks, records);

    expect(state.cicdConcern?.concernSeq).toBe(5);
    expect(state.cicdConcern?.repeatOf).toMatchObject({
      kind: "escalation",
      seq: 2,
      resolvedSeq: 3,
    });
  });
});

describe("dev CI/CD incident gate matching", () => {
  it("a green tests check does not end an incident whose named gate the record omits", () => {
    const named = {
      summary: "e2e gate wrapper cannot start",
      evidence: "e2e: missing browser",
    };
    const records = [
      raise(1, "dev-1", named),
      pipeline(2, 1),
      settledGreen(3, [
        {
          name: "tests",
          ok: true,
          summary: "green",
          output: "",
          fingerprint: "tests:green",
        },
      ]),
      raise(4, "dev-2", named),
    ];
    const state = derive(TASKS, records);

    expect(state.cicdConcern?.concernSeq).toBe(1);
    expect(state.cicdConcern?.pipelineSeq).toBe(2);
  });

  it("falls back to a test gate id when the incident names no gate", () => {
    const named = { summary: "goal gates red", evidence: "CI red" };
    const records = [
      raise(1, "dev-1", named),
      pipeline(2, 1),
      settledGreen(3, [
        {
          name: "test",
          ok: true,
          summary: "green",
          output: "",
          fingerprint: "test:green",
        },
      ]),
      raise(4, "dev-2", named),
    ];
    const state = derive(TASKS, records);

    expect(state.cicdConcern?.concernSeq).toBe(4);
    expect(state.cicdConcern?.repeatOf).toBeUndefined();
  });

  it("the gate catalog fallback ends an incident on a lone JUnit gate green", () => {
    const named = { summary: "goal gates red", evidence: "CI red" };
    const gateSource = {
      store: { goalDir: "/nonexistent-goal" },
      configs: {
        repo: {
          gates: [
            {
              id: "specs",
              command: "bun test",
              format: { junit: "junit.xml" },
            },
          ],
        },
      },
    };
    const records = [
      raise(1, "dev-1", named),
      pipeline(2, 1),
      settledGreen(3, [
        {
          name: "specs",
          ok: true,
          summary: "green",
          output: "",
          fingerprint: "specs:green",
        },
      ]),
      raise(4, "dev-2", named),
    ];
    const state = derive(
      TASKS,
      records,
      undefined,
      devCicdGateCatalog(gateSource),
    );

    expect(state.cicdConcern?.concernSeq).toBe(4);
    expect(state.cicdConcern?.repeatOf).toBeUndefined();
  });
});
