import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { shellQuote } from "../../src/core/shell-quote.js";
import { gateDefinition } from "../../src/kernel/gate-definition.js";
import type { GateEnv } from "../../src/kernel/gates-types.js";
import {
  judgeTree,
  judgedChecks,
  judgedGates,
  judgedReused,
} from "../../src/kernel/gate-tree.js";
import { checkBase } from "../../src/kernel/baseline.js";
import type {
  ConfigBundle,
  GateConfig,
  StepRecord,
} from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
import {
  cleanupProbe,
  gateLines,
  makeProbe,
} from "./multirepo-landing-helpers.js";
import { cleanupFlowRepo, makeRuntime, setupFlowRepo } from "./s2-helpers.js";

function envFor(
  dir: string,
  gates: readonly GateConfig[],
  records: readonly StepRecord[] = [],
): GateEnv {
  return {
    configs: {
      repo: { gates },
      files: { repo: path.join(dir, ".factory/repo.yaml") },
    } as unknown as ConfigBundle,
    paths: { repoRoot: dir },
    store: { goalDir: dir, listRecords: async () => [...records] },
  };
}

function greenRecord(
  tree: string,
  checks: StepRecord["checks"],
  patch: Partial<StepRecord> = {},
): StepRecord {
  return {
    seq: 1,
    iteration: 0,
    step: "baseline",
    round: 1,
    actor: "script",
    startedAt: new Date(0).toISOString(),
    endedAt: new Date(1).toISOString(),
    ok: true,
    tree,
    checks,
    ...patch,
  } as StepRecord;
}

describe("gate definition key", () => {
  it("covers command, env, format and tier, ignoring id, describe and policy", () => {
    const base: GateConfig = { id: "unit", command: "true" };
    expect(
      gateDefinition({ ...base, id: "other", describe: "x", advisory: true }),
    ).toBe(gateDefinition(base));
    expect(gateDefinition({ ...base, command: "false" })).not.toBe(
      gateDefinition(base),
    );
    expect(gateDefinition({ ...base, env: { TMPDIR: ".cache" } })).not.toBe(
      gateDefinition(base),
    );
    expect(
      gateDefinition({ ...base, format: { regex: [{ pattern: "x" }] } }),
    ).not.toBe(gateDefinition(base));
    expect(gateDefinition({ ...base, tier: "slow" })).not.toBe(
      gateDefinition(base),
    );
  });
});

describe("judgeTree sharing", () => {
  it("reuses a recorded verdict for the same tree and definition, and reruns after an edited command", async () => {
    const probe = makeProbe("judge-tree-edit-");
    const dir = makeTmp("judge-tree-edit-dir-");
    try {
      const gate = {
        id: "unit",
        command: `echo A >> ${shellQuote(probe.count)}`,
      };
      const first = await judgeTree({
        env: envFor(dir, [gate]),
        cwd: dir,
        tree: "tree-1",
        gates: [gate],
        reuse: "any",
      });
      expect(first).toHaveLength(1);
      expect(first[0]!.state).toBe("green");
      expect(first[0]!.definition).toBe(gateDefinition(gate));
      expect(gateLines(probe)).toEqual(["A"]);

      const stored = greenRecord("tree-1", judgedChecks(first));
      const reused = await judgeTree({
        env: envFor(dir, [gate], [stored]),
        cwd: dir,
        tree: "tree-1",
        gates: [gate],
        reuse: "any",
      });
      expect(judgedReused(reused)).toBe(true);
      expect(gateLines(probe)).toEqual(["A"]);

      const edited = {
        id: "unit",
        command: `echo B >> ${shellQuote(probe.count)}`,
      };
      const rerun = await judgeTree({
        env: envFor(dir, [edited], [stored]),
        cwd: dir,
        tree: "tree-1",
        gates: [edited],
        reuse: "any",
      });
      expect(judgedReused(rerun)).toBe(false);
      expect(rerun[0]!.definition).toBe(gateDefinition(edited));
      expect(rerun[0]!.state).toBe("green");
      expect(gateLines(probe)).toEqual(["A", "B"]);
    } finally {
      cleanupProbe(probe);
      removeTreeSync(dir);
    }
  });

  it("reruns an edited gate command after a resumed launch", async () => {
    const probe = makeProbe("judge-tree-resume-");
    const { repo, goal } = setupFlowRepo({
      gates: [{ id: "unit", command: `echo A >> ${shellQuote(probe.count)}` }],
    });
    try {
      const first = await makeRuntime(repo, goal, {});
      const commit = repo.git(["rev-parse", "HEAD"]).stdout.trim();
      const one = await checkBase(
        first.configs,
        first.store,
        repo.dir,
        "main",
        commit,
      );
      expect(one.fresh).toBe(true);
      expect(one.ok).toBe(true);
      expect(gateLines(probe)).toEqual(["A"]);

      repo.writeFile(
        ".factory/repo.yaml",
        yaml.stringify({
          baseBranch: "main",
          artifactRoot: ".factory/artifacts",
          setup: [],
          gates: [
            {
              id: "unit",
              command: `echo B >> ${shellQuote(probe.count)}`,
            },
          ],
        }),
      );
      const resumed = await makeRuntime(repo, goal, {});
      const two = await checkBase(
        resumed.configs,
        resumed.store,
        repo.dir,
        "main",
        commit,
      );
      expect(two.fresh).toBe(true);
      expect(two.ok).toBe(true);
      expect(gateLines(probe)).toEqual(["A", "B"]);
    } finally {
      cleanupFlowRepo(repo);
      cleanupProbe(probe);
    }
  });
});

describe("judgeTree incomplete runs", () => {
  it("treats an ended-less, orphaned or missing-check record as no verdict", async () => {
    const probe = makeProbe("judge-tree-incomplete-");
    const dir = makeTmp("judge-tree-incomplete-dir-");
    try {
      const gate = {
        id: "unit",
        command: `echo run >> ${shellQuote(probe.count)}`,
      };
      const definition = gateDefinition(gate);
      const check = {
        name: "unit",
        ok: true,
        summary: "pass",
        output: "",
        fingerprint: "fp",
        details: { gateDefinition: definition },
      };
      const open = greenRecord("tree-1", [check], { endedAt: undefined });
      const orphaned = greenRecord("tree-1", [check], {
        orphan: { reason: "recovered" } as StepRecord["orphan"],
      });
      const noChecks = greenRecord("tree-1", undefined);
      for (const record of [open, orphaned, noChecks]) {
        const judged = await judgeTree({
          env: envFor(dir, [gate], [record]),
          cwd: dir,
          tree: "tree-1",
          gates: [gate],
          reuse: "any",
        });
        expect(judgedReused(judged)).toBe(false);
        expect(judged[0]!.state).toBe("green");
      }
      expect(gateLines(probe)).toHaveLength(3);

      const incompleteCheck = {
        name: "unit",
        ok: false,
        summary: "exit 1",
        output: "boom",
        fingerprint: "fp",
        details: { gateDefinition: definition },
      };
      const incomplete = greenRecord("tree-1", [incompleteCheck], {
        ok: false,
      });
      const rerun = await judgeTree({
        env: envFor(dir, [gate], [incomplete]),
        cwd: dir,
        tree: "tree-1",
        gates: [gate],
        reuse: "any",
      });
      expect(judgedReused(rerun)).toBe(false);
      expect(rerun[0]!.state).toBe("green");
      expect(gateLines(probe)).toHaveLength(4);
    } finally {
      cleanupProbe(probe);
      removeTreeSync(dir);
    }
  });

  it("runs only the gate a complete record did not judge", async () => {
    const a = makeProbe("judge-tree-gate-a-");
    const b = makeProbe("judge-tree-gate-b-");
    const dir = makeTmp("judge-tree-partial-dir-");
    try {
      const gateA = {
        id: "a",
        command: `echo A >> ${shellQuote(a.count)}`,
      };
      const gateB = {
        id: "b",
        command: `echo B >> ${shellQuote(b.count)}`,
      };
      const checkA = {
        name: "a",
        ok: true,
        summary: "pass",
        output: "",
        fingerprint: "fp-a",
        details: { gateDefinition: gateDefinition(gateA) },
      };
      const record = greenRecord("tree-1", [checkA]);
      const judged = await judgeTree({
        env: envFor(dir, [gateA, gateB], [record]),
        cwd: dir,
        tree: "tree-1",
        gates: [gateA, gateB],
        reuse: "any",
      });
      expect(judged.map((entry) => entry.gate)).toEqual(["a", "b"]);
      expect(judged[0]!.reusedFrom).toBe(record);
      expect(judged[1]!.reusedFrom).toBeUndefined();
      expect(gateLines(a)).toEqual([]);
      expect(gateLines(b)).toEqual(["B"]);
    } finally {
      cleanupProbe(a);
      cleanupProbe(b);
      removeTreeSync(dir);
    }
  });

  it("returns pending, not a verdict, for a gate an aborted run never reached", async () => {
    const probe = makeProbe("judge-tree-pending-");
    const dir = makeTmp("judge-tree-pending-dir-");
    try {
      const gate = {
        id: "unit",
        command: `echo run >> ${shellQuote(probe.count)}`,
      };
      const abort = new AbortController();
      abort.abort();
      const judged = await judgeTree({
        env: envFor(dir, [gate]),
        cwd: dir,
        tree: "tree-1",
        gates: [gate],
        reuse: "none",
        signal: abort.signal,
      });
      expect(judged).toEqual([
        {
          tree: "tree-1",
          gate: "unit",
          definition: gateDefinition(gate),
          state: "pending",
          checks: [],
        },
      ]);
      expect(gateLines(probe)).toEqual([]);
    } finally {
      cleanupProbe(probe);
      removeTreeSync(dir);
    }
  });
});

describe("judgeTree advisory policy", () => {
  it("reapplies the current gate's advisory flag on a reused check", () => {
    const gate = { id: "unit", command: "true" };
    const redCheck = {
      name: "unit",
      ok: false,
      summary: "exit 1",
      output: "boom",
      fingerprint: "fp",
      advisory: true as const,
      details: { findingSource: "log", gateDefinition: gateDefinition(gate) },
    };
    const record = greenRecord("tree-1", [redCheck]);
    const plain = judgedGates([gate], [record], "tree-1", { reuse: "any" });
    expect(plain[0]!.checks[0]!.advisory).toBeUndefined();
    const advisory = judgedGates(
      [{ ...gate, advisory: true }],
      [record],
      "tree-1",
      { reuse: "any" },
    );
    expect(advisory[0]!.checks[0]!.advisory).toBe(true);
  });
});

describe("judgeTree missing installed dependencies", () => {
  it("marks a missing installed package as infra and reruns once it is installed", async () => {
    const probe = makeProbe("judge-tree-missing-dep-");
    const dir = makeTmp("judge-tree-missing-dep-dir-");
    try {
      const script = path.join(
        dir,
        "plugins/software-factory/scripts/dependency-licenses-core.ts",
      );
      const dep = path.join(dir, "node_modules/spdx-expression-parse");
      const message = `error: Cannot find package 'spdx-expression-parse' from '${script}'`;
      const gate = {
        id: "lint",
        command: `if [ -d ${shellQuote(dep)} ]; then echo judged >> ${shellQuote(probe.count)}; else echo ${shellQuote(message)} >&2; exit 1; fi`,
      };
      const missing = await judgeTree({
        env: envFor(dir, [gate]),
        cwd: dir,
        tree: "tree-1",
        gates: [gate],
        reuse: "any",
      });
      expect(missing[0]!.state).toBe("infra");
      expect(missing[0]!.checks[0]!.details).toMatchObject({ kind: "infra" });

      const record = greenRecord("tree-1", judgedChecks(missing), {
        ok: false,
      });
      fs.mkdirSync(dep, { recursive: true });
      const judged = await judgeTree({
        env: envFor(dir, [gate], [record]),
        cwd: dir,
        tree: "tree-1",
        gates: [gate],
        reuse: "any",
      });
      expect(judgedReused(judged)).toBe(false);
      expect(judged[0]!.state).toBe("green");
      expect(judged[0]!.reusedFrom).toBeUndefined();
      expect(gateLines(probe)).toEqual(["judged"]);
    } finally {
      cleanupProbe(probe);
      removeTreeSync(dir);
    }
  });

  it("does not reuse a legacy record whose log reports a missing installed package", async () => {
    const probe = makeProbe("judge-tree-legacy-dep-");
    const dir = makeTmp("judge-tree-legacy-dep-dir-");
    try {
      const gate = {
        id: "lint",
        command: `echo judged >> ${shellQuote(probe.count)}`,
      };
      const message = `error: Cannot find package 'spdx-expression-parse' from '${path.join(dir, "plugins/software-factory/scripts/dependency-licenses-core.ts")}'`;
      const legacy = {
        name: "lint",
        ok: false,
        summary: "exit 1",
        output: message,
        fingerprint: "fp",
        details: {
          roots: [dir],
          findingSource: "log",
          findings: [
            {
              check: "lint",
              tool: "log",
              severity: "error",
              message,
              fingerprint: "f",
            },
          ],
          gateDefinition: gateDefinition(gate),
        },
      };
      const record = greenRecord("tree-1", [legacy], { ok: false });
      expect(judgedGates([gate], [record], "tree-1", { reuse: "any" })).toEqual(
        [],
      );

      const judged = await judgeTree({
        env: envFor(dir, [gate], [record]),
        cwd: dir,
        tree: "tree-1",
        gates: [gate],
        reuse: "any",
      });
      expect(judged[0]!.reusedFrom).toBeUndefined();
      expect(judged[0]!.state).toBe("green");
      expect(gateLines(probe)).toEqual(["judged"]);
    } finally {
      cleanupProbe(probe);
      removeTreeSync(dir);
    }
  });
});
