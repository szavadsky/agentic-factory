import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { makeFinding } from "../../src/core/checks/findings.js";
import type { CheckResult } from "../../src/core/checks/types.js";
import { FakeHarness } from "../../src/harness/fake/index.js";
import {
  baselineVerdictNote,
  formatBaseGates,
  preexistingRed,
  recordedBaseGates,
} from "../../src/kernel/baseline.js";
import { cutPreexisting } from "../../src/kernel/cut-gates.js";
import { executeTaskAction } from "../../src/kernel/flow.js";
import { DEFAULT_FLOWS } from "../../src/kernel/derive-task.js";
import { promptVars } from "../../src/kernel/flow-context-vars.js";
import { newGateFailures } from "../../src/kernel/gates.js";
import {
  evaluateTesterChecks,
  readGateLedger,
} from "../../src/kernel/gate-identity-ledger.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import {
  checksRecord,
  deriveState,
  promptVarsRuntime,
  script,
  task,
} from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";

function redCheck(name: string, output: string): CheckResult {
  return {
    name,
    ok: false,
    summary: "exit 1",
    output,
    fingerprint: `${name}:${output}`,
    details: { findingSource: "log" },
  };
}

function infraCheck(name: string): CheckResult {
  return {
    ...redCheck(name, "could not run"),
    details: { infra: { cause: "could not run: exit 127" } },
  } as CheckResult;
}

/** A red check as a report run records it: stable identity + drifting label. */
function reportCheck(
  name: string,
  failures: [identity: string, rule?: string][],
): CheckResult {
  const findings = failures.map(([identity, rule]) =>
    makeFinding(
      {
        check: name,
        tool: "vitest",
        file: "src/a.test.ts",
        rule: rule ?? identity,
        severity: "error",
        message: "expected 1",
      },
      identity,
    ),
  );
  return {
    name,
    ok: false,
    summary: `${findings.length} failing`,
    output: "",
    fingerprint: `fp-${name}`,
    details: { findings, findingSource: "report" },
  };
}

function baselineRecord(seq: number, patch: Parameters<typeof script>[1]) {
  return script(seq, { step: "baseline", actor: "script", ...patch });
}

describe("trusted baseline fallback (option off)", () => {
  it("keeps the last trusted per-repo set after an infra run, naming its commit", () => {
    const trusted = redCheck("unit", "boom");
    const base = recordedBaseGates([
      baselineRecord(1, {
        base: "a-portal-commit",
        ok: false,
        checks: [trusted],
      }),
      baselineRecord(2, {
        step: "baseline-infra",
        base: "b-newer-commit",
        ok: false,
        checks: [infraCheck("unit")],
      }),
    ])!;
    expect(base.commit).toBe("a-portal-commit");
    expect(formatBaseGates(base)).toContain("a-portal-");
    expect(
      newGateFailures([redCheck("unit", "boom")], preexistingRed(base)),
    ).toEqual([]);
    // A red outside the trusted set still fails.
    expect(
      newGateFailures([redCheck("unit", "other")], preexistingRed(base)).map(
        (c) => c.name,
      ),
    ).toEqual(["unit"]);
  });

  it("keeps each repo's trusted set independently and omits never-trusted repos", () => {
    const base = recordedBaseGates([
      baselineRecord(1, {
        base: "a1",
        repo: "r1",
        ok: false,
        checks: [redCheck("g", "one")],
      }),
      baselineRecord(2, {
        base: "b1",
        repo: "r2",
        ok: false,
        checks: [redCheck("g", "two")],
      }),
      baselineRecord(3, {
        step: "baseline-infra",
        base: "b2",
        repo: "r2",
        ok: false,
        checks: [infraCheck("g")],
      }),
      baselineRecord(4, {
        step: "baseline-infra",
        base: "c1",
        repo: "r3",
        ok: false,
        checks: [infraCheck("g")],
      }),
    ])!;
    expect(base.repos?.map((r) => r.repo)).toEqual(["r1", "r2"]);
    expect(base.repos?.map((r) => r.commit)).toEqual(["a1", "b1"]);
  });

  it("is baseline unknown with no trusted record ever, and notes it on a charged red", () => {
    const records = [
      baselineRecord(1, {
        step: "baseline-infra",
        base: "b1",
        ok: false,
        checks: [infraCheck("unit")],
      }),
    ];
    expect(recordedBaseGates(records)).toBeUndefined();
    const red = redCheck("unit", "boom");
    expect(
      baselineVerdictNote(undefined, [red], [red], new Set(), new Set()),
    ).toContain("baseline unknown");
    // The trusted-commit bypass note appears only beside a charged red.
    const inherited = redCheck("unit", "boom");
    const fresh = redCheck("unit", "bang");
    const baseSet = preexistingRed({
      commit: "trustedcommit",
      ok: false,
      checks: [inherited],
    });
    expect(
      baselineVerdictNote(
        { commit: "trustedcommit", ok: false, checks: [inherited] },
        [inherited, fresh],
        [fresh],
        baseSet,
        new Set(),
      ),
    ).toContain("trusted baseline trustedcom");
  });
});

describe("cut identities", () => {
  it("bypasses the same test identity and charges a new failure in the same script", () => {
    const cut = script(1, {
      step: "cut-gates",
      slug: "alpha",
      tree: "tree-1",
      ok: false,
      checks: [reportCheck("unit", [["test-a", "a"]])],
    });
    const inherited = cutPreexisting([cut], "alpha");
    expect(
      newGateFailures(
        [reportCheck("unit", [["test-a", "a renamed"]])],
        inherited,
      ),
    ).toEqual([]);
    expect(
      newGateFailures(
        [reportCheck("unit", [["test-a"], ["test-b"]])],
        inherited,
      ).map((c) => c.name),
    ).toEqual(["unit"]);
    expect(cutPreexisting([cut], "beta").size).toBe(0);
  });

  it("falls back to the script only when the cut report named no identity", () => {
    const cut = script(1, {
      step: "cut-gates",
      slug: "alpha",
      tree: "tree-1",
      ok: false,
      checks: [redCheck("unit", "")],
    });
    const inherited = cutPreexisting([cut], "alpha");
    // Silent red again: the script-level key bypasses it.
    expect(newGateFailures([redCheck("unit", "")], inherited)).toEqual([]);
    // A named new failure is not hidden behind the script-level bypass.
    expect(
      newGateFailures([redCheck("unit", "brand new line")], inherited).map(
        (c) => c.name,
      ),
    ).toEqual(["unit"]);
  });
});

describe("mixed gate handoff", () => {
  it("base-mixed log gate: note names the new failure, with no whole-gate bypass, and the verdict is still charged", () => {
    const inherited = redCheck("unit", "pre-existing boom");
    const newLine = "brand-new-failure-line";
    const mixed = redCheck("unit", `pre-existing boom\n${newLine}`);
    const base = { commit: "trustedcommit", ok: false, checks: [inherited] };
    const baseSet = preexistingRed(base);

    // The inherited line does not bypass the whole gate: the new line in
    // the same script still charges the verdict.
    const charged = newGateFailures([mixed], baseSet);
    expect(charged.map((c) => c.name)).toEqual(["unit"]);

    const note = baselineVerdictNote(
      base,
      [mixed],
      charged,
      baseSet,
      new Set(),
    );
    expect(note).toContain(newLine);
    expect(note).toContain("trusted baseline trustedcom");
    expect(note).toMatch(/charged/i);
    expect(note).not.toMatch(/gate bypassed by/i);
  });

  it("cut-mixed report gate: note names new test-b and the cut baseline", () => {
    const cut = script(1, {
      step: "cut-gates",
      slug: "alpha",
      tree: "tree-1",
      ok: false,
      checks: [reportCheck("unit", [["test-a", "a"]])],
    });
    const inherited = cutPreexisting([cut], "alpha");
    const mixed = reportCheck("unit", [
      ["test-a", "a renamed"],
      ["test-b", "test-b"],
    ]);

    // test-a is inherited from the cut, but test-b is new, so the same
    // gate is charged (not bypassed as a whole).
    const charged = newGateFailures([mixed], inherited);
    expect(charged.map((c) => c.name)).toEqual(["unit"]);

    const note = baselineVerdictNote(
      undefined,
      [mixed],
      charged,
      new Set(),
      inherited,
    );
    expect(note).toContain("test-b");
    expect(note).toMatch(/cut[ -]baseline/i);
    expect(note).toMatch(/charged/i);
  });

  it("wholly inherited gate keeps the exact bypass note", () => {
    // Trusted baseline, wholly inherited: the established bypass wording
    // is kept verbatim (beside a charged companion red, as before).
    const inherited = redCheck("unit", "boom");
    const fresh = redCheck("lint", "bang");
    const base = { commit: "trustedcommit", ok: false, checks: [inherited] };
    const baseSet = preexistingRed(base);
    expect(newGateFailures([inherited], baseSet)).toEqual([]);
    const note = baselineVerdictNote(
      base,
      [inherited, fresh],
      [fresh],
      baseSet,
      new Set(),
    );
    expect(note).toContain("trusted baseline trustedcom");

    // Cut baseline, wholly inherited report: same exact bypass handoff.
    const cut = script(1, {
      step: "cut-gates",
      slug: "alpha",
      tree: "tree-1",
      ok: false,
      checks: [reportCheck("unit", [["test-a", "a"]])],
    });
    const cutSet = cutPreexisting([cut], "alpha");
    const inheritedReport = reportCheck("unit", [["test-a", "a renamed"]]);
    expect(newGateFailures([inheritedReport], cutSet)).toEqual([]);
    const cutNote = baselineVerdictNote(
      undefined,
      [inheritedReport, fresh],
      [fresh],
      new Set(),
      cutSet,
    );
    expect(cutNote).toMatch(/cut[ -]baseline/i);
    expect(cutNote).toMatch(/bypass/i);
  });

  it("gate-fix findings and adjudication checks_result identify the charged difference in a stamped mixed gate", () => {
    const records = [
      baselineRecord(1, {
        base: "trustedcommit",
        ok: false,
        checks: [redCheck("unit", "pre-existing boom")],
      }),
      checksRecord(2, [
        {
          ...redCheck("unit", "pre-existing boom\nbrand-new-failure-line"),
          attribution: "new",
        },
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
    // Gate-fix context: the charged new line is identified, and the gate
    // is not presented as wholly bypassed against the base.
    expect(vars.findings).toContain("brand-new-failure-line");
    expect(vars.findings).toMatch(/charged/i);
    expect(vars.findings).not.toContain("inherited red bypassed");
    // Adjudication context: checks_result carries the same identification.
    expect(vars.checks_result).toContain("brand-new-failure-line");
    expect(vars.checks_result).toMatch(/charged/i);
    expect(vars.checks_result).not.toContain("inherited red bypassed");
  });
});

const CUT_GATE_SCRIPT = [
  "mkdir -p .cache/gate",
  "{",
  'echo \'<testsuites><testsuite name="cut" errors="0" failures="1" tests="1">\'',
  'echo \'<testcase classname="cut" name="test_a"><failure message="a">a</failure></testcase>\'',
  'if [ -e task-broken.txt ]; then echo \'<testcase classname="cut" name="test_b"><failure message="b">b</failure></testcase>\'; fi',
  "echo '</testsuite></testsuites>'",
  "} > .cache/gate/junit.xml",
  "exit 1",
  "",
].join("\n");

async function runChecks(runtime: KernelRuntime, slug: string): Promise<void> {
  const state = (await deriveState(runtime)).tasks[slug];
  if (!state) throw new Error(`no derived state for ${slug}`);
  await executeTaskAction(
    runtime,
    (await runtime.store.listTasks()).find((t) => t.slug === slug)!,
    { kind: "checks", slug },
    1,
    state,
  );
}

describe("cut-time gate baseline (gateBaseline on)", () => {
  it("shares one cut run between tasks from one head, bypasses its red, and charges a new test failure", async () => {
    const { repo, goal } = setupFlowRepo({
      gateBaseline: true,
      gates: [
        {
          id: "unit",
          command: "sh cut-gate.sh",
          format: { junit: ".cache/gate/junit.xml" },
          env: { TMPDIR: ".cache/gate" },
        },
      ],
    });
    try {
      repo.writeFile("cut-gate.sh", CUT_GATE_SCRIPT);
      repo.commit("cut gate fixture");
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      await writeTask(runtime, task("alpha"));
      await writeTask(runtime, task("beta"));

      await runChecks(runtime, "alpha");
      await runChecks(runtime, "beta");

      const records = await runtime.store.listRecords();
      const cuts = records.filter((r) => r.step === "cut-gates");
      // One fresh run, shared: beta's cut record reuses a run from its tree.
      expect(cuts.filter((r) => (r.testRuns ?? 0) > 0)).toHaveLength(1);
      const betaCut = cuts.find((r) => r.slug === "beta")!;
      expect(betaCut.testRuns ?? 0).toBe(0);
      // The pointer lands on an alpha record for the same tree, either the
      // cut itself or the checks run it was derived from.
      const alphaOnSameTree = records
        .filter(
          (r) =>
            r.slug === "alpha" &&
            (r.step === "cut-gates" || r.step === "checks") &&
            r.tree === betaCut.tree,
        )
        .map((r) => r.seq);
      if (betaCut.reusedFrom !== undefined) {
        expect(alphaOnSameTree).toContain(betaCut.reusedFrom);
      } else {
        throw new Error("expected beta cut to reuse an alpha record");
      }

      const checksOf = (slug: string) =>
        records
          .filter((r) => r.slug === slug && r.step === "checks")
          .sort((a, b) => b.seq - a.seq)[0]!;
      // test_a red at cut: bypassed in both verdicts.
      expect(checksOf("alpha").ok).toBe(true);
      expect(checksOf("beta").ok).toBe(true);
      expect(
        checksOf("alpha").checks?.find((c) => c.name === "unit")?.attribution,
      ).toBe("inherited");

      // Recorded once in the ledger, linked upstream as a baseline entry.
      const ledger = await readGateLedger(runtime.store);
      const open = ledger.entries.filter((e) => e.state === "open");
      expect(open).toHaveLength(1);
      expect(open[0]?.gate).toBe("unit");
      expect(open[0]?.owner?.kind).toBe("baseline");

      // A known failure seen again adds a count, not a new filing.
      const cutCheck = cuts
        .find((r) => (r.testRuns ?? 0) > 0)!
        .checks!.find((c) => c.name === "unit")!;
      const fresh = await evaluateTesterChecks(runtime.store, [cutCheck], {});
      expect(fresh.size).toBe(0);
      const after = await readGateLedger(runtime.store);
      expect(after.entries.filter((e) => e.state === "open")).toHaveLength(1);
      expect(after.entries[0]?.seenCount).toBeGreaterThan(open[0]!.seenCount);

      // A new failure (test_b) in the same script still fails beta.
      const betaWorktree = path.join(
        runtime.paths.worktreeRoot,
        `${goal}-tasks`,
        "beta",
      );
      fs.writeFileSync(path.join(betaWorktree, "task-broken.txt"), "b\n");
      repo.git(["add", "task-broken.txt"], { cwd: betaWorktree });
      repo.git(["commit", "-m", "break beta"], { cwd: betaWorktree });
      await runChecks(runtime, "beta");
      const latest = await runtime.store.listRecords();
      const betaChecks = latest
        .filter((r) => r.slug === "beta" && r.step === "checks")
        .sort((a, b) => b.seq - a.seq)[0]!;
      expect(betaChecks.ok).toBe(false);
      expect(
        betaChecks.checks?.find((c) => c.name === "unit")?.attribution,
      ).toBe("new");
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});
