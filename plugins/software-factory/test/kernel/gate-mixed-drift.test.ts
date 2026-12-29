import { describe, expect, it } from "bun:test";
import type { CheckResult } from "../../src/core/checks/types.js";
import {
  baselineVerdictNote,
  preexistingRed,
} from "../../src/kernel/baseline.js";
import { cutPreexisting } from "../../src/kernel/cut-gates.js";
import { DEFAULT_FLOWS } from "../../src/kernel/derive-task.js";
import { promptVars } from "../../src/kernel/flow-context-vars.js";
import { newGateFailures } from "../../src/kernel/gates.js";
import type { StepRecord, TaskState } from "../../src/kernel/types.js";
import {
  checksRecord,
  promptVarsRuntime,
  rec,
  script,
  task,
} from "./helpers.js";

const redCheck = (name: string, output: string): CheckResult => ({
  name,
  ok: false,
  summary: "exit 1",
  output,
  fingerprint: `${name}:${output}`,
  details: { findingSource: "log" },
});

const varsFor = (records: StepRecord[], state?: TaskState) =>
  promptVars(
    promptVarsRuntime(),
    task("a"),
    "/worktree",
    records,
    1,
    DEFAULT_FLOWS["implement-review"]!,
    state,
    "implement",
  );

describe("mixed gate handoff with ledger drift", () => {
  it("drifted cut-mixed log gate names the new line against the cut baseline", () => {
    const cut = script(1, {
      step: "cut-gates",
      slug: "alpha",
      tree: "tree-1",
      ok: false,
      checks: [redCheck("unit", "(fail) old case [0.1ms]")],
    });
    const cutSet = cutPreexisting([cut], "alpha");
    const mixed = redCheck(
      "unit",
      "(fail) old case [0.2ms]\n(fail) new case [0.2ms]",
    );
    const charged = newGateFailures([mixed], cutSet);
    expect(charged.map((c) => c.name)).toEqual(["unit"]);
    const note = baselineVerdictNote(
      undefined,
      [mixed],
      charged,
      new Set(),
      cutSet,
    );
    expect(note).toContain("new case");
    expect(note).toMatch(/cut[ -]baseline/i);
    expect(note).toMatch(/charged/i);
    expect(note).not.toContain("baseline unknown");
    expect(note).not.toContain("inherited red bypassed");
    // Wholly drifted-inherited stays inherited with the bypass wording.
    const drifted = redCheck("unit", "(fail) old case [0.9ms]");
    const fresh = redCheck("lint", "bang");
    expect(newGateFailures([drifted], cutSet)).toEqual([]);
    const bypassNote = baselineVerdictNote(
      undefined,
      [drifted, fresh],
      [fresh],
      new Set(),
      cutSet,
    );
    expect(bypassNote).toMatch(/cut[ -]baseline/i);
    expect(bypassNote).toMatch(/bypass/i);
    expect(bypassNote).not.toMatch(/mixes inherited/i);
    // No overlap at all keeps the baseline-unknown wording.
    expect(
      baselineVerdictNote(undefined, [mixed], [mixed], new Set(), new Set()),
    ).toContain("baseline unknown");
  });

  it("drifted base-mixed log gate names the new line against the trusted baseline", () => {
    const base = {
      commit: "trustedcommit",
      ok: false,
      checks: [redCheck("unit", "(fail) old case [0.1ms]")],
    };
    const baseSet = preexistingRed(base);
    const mixed = redCheck(
      "unit",
      "(fail) old case [0.2ms]\n(fail) new case [0.2ms]",
    );
    const charged = newGateFailures([mixed], baseSet);
    expect(charged.map((c) => c.name)).toEqual(["unit"]);
    const note = baselineVerdictNote(
      base,
      [mixed],
      charged,
      baseSet,
      new Set(),
    );
    expect(note).toContain("new case");
    expect(note).toContain("trusted baseline trustedcom");
    expect(note).toMatch(/charged/i);
    expect(note).not.toContain("inherited red bypassed");
    const drifted = redCheck("unit", "(fail) old case [0.3ms]");
    const fresh = redCheck("lint", "bang");
    expect(newGateFailures([drifted], baseSet)).toEqual([]);
    const bypassNote = baselineVerdictNote(
      base,
      [drifted, fresh],
      [fresh],
      baseSet,
      new Set(),
    );
    expect(bypassNote).toContain("trusted baseline trustedcom");
    expect(bypassNote).toMatch(/bypass/i);
    expect(bypassNote).not.toMatch(/mixes inherited/i);
  });

  it("promptVars names the drifted cut-mixed new case, not baseline unknown", () => {
    const records = [
      script(1, {
        step: "cut-gates",
        slug: "a",
        tree: "tree-1",
        ok: false,
        checks: [redCheck("unit", "(fail) old case [0.1ms]")],
      }),
      // Legacy record: no close-time attribution stamp.
      checksRecord(2, [
        redCheck("unit", "(fail) old case [0.2ms]\n(fail) new case [0.2ms]"),
      ]),
    ];
    const vars = promptVars(
      promptVarsRuntime(),
      task("a"),
      "/worktree",
      records,
      1,
      DEFAULT_FLOWS["implement-review"]!,
      undefined,
      "implement",
    );
    expect(vars.findings).toContain("new case");
    expect(vars.findings).toMatch(/cut baseline/i);
    expect(vars.findings).toMatch(/charged/i);
    expect(vars.findings).not.toContain("baseline unknown");
    expect(vars.findings).not.toContain("inherited red bypassed");
    expect(vars.checks_result).toContain("new case");
    expect(vars.checks_result).toMatch(/cut baseline/i);
    expect(vars.checks_result).toMatch(/charged/i);
    expect(vars.checks_result).not.toContain("baseline unknown");
  });

  it("timestamp-drifted cut-mixed log gate names the new line against the cut baseline", () => {
    const cut = script(1, {
      step: "cut-gates",
      slug: "alpha",
      tree: "tree-1",
      ok: false,
      checks: [
        redCheck("unit", "2026-01-01T00:00:00.000Z (fail) old case [0.1ms]"),
      ],
    });
    const cutSet = cutPreexisting([cut], "alpha");
    const mixed = redCheck(
      "unit",
      "2026-01-02T03:04:05.000Z (fail) old case [0.2ms]\n" +
        "2026-01-02T03:04:05.000Z (fail) new case [0.2ms]",
    );
    const charged = newGateFailures([mixed], cutSet);
    expect(charged.map((c) => c.name)).toEqual(["unit"]);
    const note = baselineVerdictNote(
      undefined,
      [mixed],
      charged,
      new Set(),
      cutSet,
    );
    expect(note).toContain("new case");
    expect(note).toMatch(/cut[ -]baseline/i);
    expect(note).toMatch(/charged/i);
    expect(note).not.toContain("baseline unknown");
    expect(note).not.toContain("inherited red bypassed");
  });
});

describe("mixed gate handoff preservation across baseline and cut replacement", () => {
  it("stamped cut-mixed gate keeps its charged difference across a later cut replacement", () => {
    const mixed = redCheck(
      "unit",
      "(fail) old case [0.2ms]\n(fail) new case [0.2ms]",
    );
    const replacements = [
      // Replacement cut already contains both lines.
      [redCheck("unit", "(fail) old case [0.3ms]\n(fail) new case [0.3ms]")],
      // Replacement cut is unrelated to the gated run.
      [redCheck("unit", "(fail) unrelated case [0.3ms]")],
    ];
    for (const replacementChecks of replacements) {
      const records = [
        script(1, {
          step: "cut-gates",
          slug: "a",
          tree: "tree-1",
          ok: false,
          checks: [redCheck("unit", "(fail) old case [0.1ms]")],
        }),
        checksRecord(2, [{ ...mixed, attribution: "new" }]),
        // Later cut replacement must not rewrite the close-time charge.
        script(3, {
          step: "cut-gates",
          slug: "a",
          tree: "tree-2",
          ok: false,
          checks: replacementChecks,
        }),
      ];
      const vars = varsFor(records);
      expect(vars.findings).toContain("new case");
      expect(vars.findings).toMatch(/cut[ -]baseline/i);
      expect(vars.findings).toMatch(/charged/i);
      expect(vars.findings).not.toContain("baseline unknown");
      expect(vars.findings).not.toContain("inherited red bypassed");
      expect(vars.checks_result).toContain("new case");
      expect(vars.checks_result).toMatch(/cut[ -]baseline/i);
      expect(vars.checks_result).toMatch(/charged/i);
      expect(vars.checks_result).not.toContain("baseline unknown");
      expect(vars.checks_result).not.toContain("inherited red bypassed");
    }
  });

  it("stamped base-mixed gate keeps its charged difference and source across a later baseline replacement", () => {
    const mixed = redCheck(
      "unit",
      "(fail) old case [0.2ms]\n(fail) new case [0.2ms]",
    );
    const replacements = [
      {
        commit: "replacedcommit123",
        checks: [
          redCheck("unit", "(fail) old case [0.3ms]\n(fail) new case [0.3ms]"),
        ],
      },
      {
        commit: "replacedcommit123",
        checks: [redCheck("unit", "(fail) unrelated case [0.3ms]")],
      },
    ];
    for (const replacement of replacements) {
      const records = [
        script(1, {
          step: "baseline",
          ok: false,
          base: "trustedcommit",
          checks: [redCheck("unit", "(fail) old case [0.1ms]")],
        }),
        checksRecord(2, [{ ...mixed, attribution: "new" }]),
        // Later trusted-baseline replacement must not rewrite the charge
        // or cite the replacement commit as the source.
        script(3, {
          step: "baseline",
          ok: false,
          base: replacement.commit,
          checks: replacement.checks,
        }),
      ];
      const vars = varsFor(records);
      expect(vars.findings).toContain("new case");
      expect(vars.findings).toContain("trusted baseline trustedcom");
      expect(vars.findings).toMatch(/charged/i);
      expect(vars.findings).not.toContain("replacedco");
      expect(vars.findings).not.toContain("baseline unknown");
      expect(vars.findings).not.toContain("inherited red bypassed");
      expect(vars.checks_result).toContain("new case");
      expect(vars.checks_result).toContain("trusted baseline trustedcom");
      expect(vars.checks_result).toMatch(/charged/i);
      expect(vars.checks_result).not.toContain("replacedco");
      expect(vars.checks_result).not.toContain("inherited red bypassed");
    }
  });

  it("settler-granted gate-fix findings keep the stamped cut-mixed charge across a later cut replacement", () => {
    const mixed = redCheck(
      "unit",
      "(fail) old case [0.2ms]\n(fail) new case [0.2ms]",
    );
    const records = [
      script(1, {
        step: "cut-gates",
        slug: "a",
        tree: "tree-1",
        ok: false,
        checks: [redCheck("unit", "(fail) old case [0.1ms]")],
      }),
      checksRecord(2, [{ ...mixed, attribution: "new" }]),
      script(3, {
        step: "cut-gates",
        slug: "a",
        tree: "tree-2",
        ok: false,
        checks: [
          redCheck("unit", "(fail) old case [0.3ms]\n(fail) new case [0.3ms]"),
        ],
      }),
      rec(4, {
        step: "stopped-task-settler",
        outcome: {
          ending: { ending: "integrate" },
          summary: "the new failure belongs to the task",
          verdict: "changes",
          findings: ["fix the new case"],
          concerns: [],
          forward: [],
        },
      }),
    ];
    const vars = varsFor(records, { gateFix: true } as unknown as TaskState);
    expect(vars.findings).toContain("1. fix the new case");
    expect(vars.findings).toContain("new case");
    expect(vars.findings).toMatch(/cut[ -]baseline/i);
    expect(vars.findings).toMatch(/charged/i);
    expect(vars.findings).not.toContain("baseline unknown");
    expect(vars.findings).not.toContain("inherited red bypassed");
    expect(vars.checks_result).toContain("new case");
    expect(vars.checks_result).toMatch(/cut[ -]baseline/i);
    expect(vars.checks_result).toMatch(/charged/i);
    expect(vars.checks_result).not.toContain("inherited red bypassed");
  });

  it("wholly inherited stamped gate keeps the original bypass source across baseline replacement", () => {
    const records = [
      script(1, {
        step: "baseline",
        ok: false,
        base: "trustedcommit",
        checks: [redCheck("unit", "(fail) old case [0.1ms]")],
      }),
      checksRecord(2, [
        {
          ...redCheck("unit", "(fail) old case [0.2ms]"),
          attribution: "inherited",
        },
        { ...redCheck("lint", "bang"), attribution: "new" },
      ]),
      script(3, {
        step: "baseline",
        ok: false,
        base: "replacedcommit123",
        checks: [redCheck("lint", "bang")],
      }),
    ];
    const vars = varsFor(records);
    expect(vars.findings).toContain("bang");
    expect(vars.findings).not.toContain("old case");
    expect(vars.findings).toContain("trusted baseline trustedcom");
    expect(vars.findings).toMatch(/bypass/i);
    expect(vars.findings).not.toContain("replacedco");
    expect(vars.checks_result).toContain("trusted baseline trustedcom");
    expect(vars.checks_result).toMatch(/bypass/i);
    expect(vars.checks_result).not.toContain("replacedco");
  });

  it("legacy unstamped cut-mixed gate gains no mixed attribution from a later cut replacement", () => {
    const records = [
      script(1, {
        step: "cut-gates",
        slug: "a",
        tree: "tree-1",
        ok: false,
        checks: [redCheck("unit", "(fail) old case [0.1ms]")],
      }),
      // Legacy record: no close-time attribution stamp, so no close-time
      // charge is invented for it; it keeps the current-set reading.
      checksRecord(2, [
        redCheck("unit", "(fail) old case [0.2ms]\n(fail) new case [0.2ms]"),
      ]),
      script(3, {
        step: "cut-gates",
        slug: "a",
        tree: "tree-2",
        ok: false,
        checks: [
          redCheck("unit", "(fail) old case [0.3ms]\n(fail) new case [0.3ms]"),
        ],
      }),
    ];
    const vars = varsFor(records);
    expect(vars.findings ?? "").toBe("");
    expect(vars.checks_result).not.toMatch(/mixes inherited/i);
    expect(vars.checks_result).not.toMatch(/charged/i);
  });

  it("merge-checks stamped cut-mixed settler gate-fix findings keep the charged difference across a later cut replacement", () => {
    const mixed = redCheck(
      "unit",
      "(fail) old case [0.2ms]\n(fail) new case [0.2ms]",
    );
    const records = [
      script(1, {
        step: "cut-gates",
        slug: "a",
        tree: "tree-1",
        ok: false,
        checks: [redCheck("unit", "(fail) old case [0.1ms]")],
      }),
      script(2, {
        step: "merge-checks",
        slug: "a",
        ok: false,
        checks: [{ ...mixed, attribution: "new" }],
      }),
      // Later cut replacement already contains both lines; it must not
      // rewrite the close-time charge recorded on the merge-checks record.
      script(3, {
        step: "cut-gates",
        slug: "a",
        tree: "tree-2",
        ok: false,
        checks: [
          redCheck("unit", "(fail) old case [0.3ms]\n(fail) new case [0.3ms]"),
        ],
      }),
      rec(4, {
        step: "stopped-task-settler",
        outcome: {
          ending: { ending: "integrate" },
          summary: "the new failure belongs to the task",
          verdict: "changes",
          findings: ["fix the new case"],
          concerns: [],
          forward: [],
        },
      }),
    ];
    const vars = varsFor(records, { gateFix: true } as unknown as TaskState);
    expect(vars.findings).toContain("1. fix the new case");
    expect(vars.findings).toContain("new case");
    expect(vars.findings).toMatch(/cut[ -]baseline/i);
    expect(vars.findings).toMatch(/charged/i);
    expect(vars.findings).not.toContain("baseline unknown");
    expect(vars.findings).not.toContain("inherited red bypassed");
  });

  it("wholly inherited stamped cut gate keeps the bypass against the cut baseline across a later cut replacement", () => {
    const records = [
      script(1, {
        step: "cut-gates",
        slug: "a",
        tree: "tree-1",
        ok: false,
        checks: [redCheck("unit", "(fail) old case [0.1ms]")],
      }),
      checksRecord(2, [
        {
          ...redCheck("unit", "(fail) old case [0.2ms]"),
          attribution: "inherited",
        },
        { ...redCheck("lint", "bang"), attribution: "new" },
      ]),
      // Later cut replacement carries only the fresh lint failure; the
      // stamped wholly-inherited reading against the cut baseline stands.
      script(3, {
        step: "cut-gates",
        slug: "a",
        tree: "tree-2",
        ok: false,
        checks: [redCheck("lint", "bang")],
      }),
    ];
    const vars = varsFor(records);
    expect(vars.findings).toContain("bang");
    expect(vars.findings).toMatch(/cut[ -]baseline/i);
    expect(vars.findings).toMatch(/bypass/i);
    expect(vars.findings).not.toMatch(/mixes inherited/i);
    expect(vars.checks_result).toMatch(/cut[ -]baseline/i);
    expect(vars.checks_result).toMatch(/bypass/i);
    expect(vars.checks_result).not.toMatch(/mixes inherited/i);
  });
});
