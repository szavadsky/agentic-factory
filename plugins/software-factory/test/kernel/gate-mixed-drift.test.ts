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
import { checksRecord, promptVarsRuntime, script, task } from "./helpers.js";

describe("mixed gate handoff with ledger drift", () => {
  const redCheck = (name: string, output: string): CheckResult => ({
    name,
    ok: false,
    summary: "exit 1",
    output,
    fingerprint: `${name}:${output}`,
    details: { findingSource: "log" },
  });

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
});
