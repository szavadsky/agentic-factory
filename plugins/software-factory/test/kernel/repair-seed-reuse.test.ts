import { afterEach, describe, expect, it } from "bun:test";
import {
  openCicdRepair,
  settleCicdSkips,
  skipAndOpenRepair,
} from "../../src/kernel/cicd-repair.js";
import { readSkips } from "../../src/kernel/cicd-skip.js";
import { scriptMeta } from "../../src/kernel/record.js";
import { FakeHarness } from "../../src/harness/fake/index.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";
import { CICD_REPAIR_TYPE } from "../../src/kernel/cicd-repair-types.js";
import { derive } from "../../src/kernel/derive.js";
import { settleDevPipelineLedger } from "../../src/kernel/dev-cicd-ledger.js";
import { settleGateAdjudications } from "../../src/kernel/gate-adjudication-settle.js";
import { STOPPED_TASK_SETTLER_STEP } from "../../src/kernel/pending-signal.js";
import type {
  FlowDefinition,
  GateAdjudication,
  KernelRuntime,
  OpenDevCicdConcern,
  StepRecord,
  TaskFile,
} from "../../src/kernel/types.js";
import { implement } from "./derive-builders.js";
import { parked, rec, script, task } from "./helpers.js";

const TEST_FILE = "suite/a.test.ts";

const FLOWS: Record<string, FlowDefinition> = {
  "implement-review": {
    steps: [
      { id: "implement", prompt: "implementer", alias: "implementer" },
      {
        id: "review",
        prompt: "reviewer",
        alias: "reviewer",
        review: true,
        deliverable: "verdict",
      },
    ],
  },
};

function approveWith(
  seq: number,
  gateAdjudications: GateAdjudication[],
): StepRecord {
  return rec(seq, {
    slug: "a",
    step: STOPPED_TASK_SETTLER_STEP,
    outcome: {
      ending: { ending: "integrate" },
      summary: "decided approve",
      concerns: [],
      forward: [],
      verdict: "approve",
      gateAdjudications,
    },
  });
}

function fakeRuntime(
  records: StepRecord[],
  shared: { tasks: TaskFile[]; files: Map<string, string> },
) {
  const written: TaskFile[] = [];
  const runtime = {
    store: {
      goalDir: "/repair-seed-reuse-goal",
      recordsDir: "/repair-seed-reuse-records",
      listTasks: async () => [...shared.tasks],
      listRecords: async () => [...records],
      readFile: async (name: string) => shared.files.get(name) ?? null,
      writeFile: async (name: string, text: string) => {
        shared.files.set(name, text);
      },
      tasks: {
        write: async (file: TaskFile) => {
          const index = shared.tasks.findIndex(
            (item) => item.slug === file.slug,
          );
          if (index >= 0) shared.tasks[index] = file;
          else shared.tasks.push(file);
          written.push(file);
        },
      },
    },
    configs: {
      repo: { gates: [] },
      process: {
        flows: FLOWS,
        taskTypes: {
          [CICD_REPAIR_TYPE]: { flow: "implement-review", kind: "development" },
        },
      },
    },
  } as unknown as KernelRuntime;
  return { runtime, written };
}

function sharedState(): { tasks: TaskFile[]; files: Map<string, string> } {
  return { tasks: [task("a"), task("b")], files: new Map() };
}

function deriveFor(tasks: TaskFile[], records: StepRecord[]) {
  return derive(tasks, records, FLOWS);
}

describe("repair seeding after index loss", () => {
  it("reuses a fingerprint-keyed pipeline repair after index loss", async () => {
    const records = [implement(1)];
    const shared = sharedState();
    const first = fakeRuntime(records, shared);
    const concern = {
      concernSeq: 1,
      slug: "a",
      step: "implement",
      kind: "failing" as const,
      summary: "cannot close",
    };
    const pipeline = {
      outcome: "cannot close" as const,
      summary: "tests still red",
      routedIdentities: [
        {
          gate: "tests",
          fingerprint: "fp-finding",
          unstructured: false,
          label: TEST_FILE,
        },
      ],
      resolvedIdentities: [],
      flippedIdentities: [],
    };
    const before = await settleDevPipelineLedger(
      first.runtime,
      1,
      2,
      concern,
      pipeline,
    );
    expect(before).toContain("cicd-repair-1");
    expect(
      shared.tasks.filter((file) => file.type === CICD_REPAIR_TYPE),
    ).toHaveLength(1);

    const repair = shared.tasks.find((file) => file.type === CICD_REPAIR_TYPE)!;
    await first.runtime.store.tasks.write({
      ...repair,
      body: repair.body.replace(/^<!-- cicd-repair-keys:.*-->\r?\n?/gm, ""),
    });
    shared.files.delete("cicd-repair-index.json");
    const restarted = fakeRuntime(records, shared);
    const after = await settleDevPipelineLedger(
      restarted.runtime,
      1,
      3,
      concern,
      pipeline,
    );
    expect(after).toContain("cicd-repair-1");
    expect(
      shared.tasks.filter((file) => file.type === CICD_REPAIR_TYPE),
    ).toHaveLength(1);
  });

  it("does not seed a broken-by-task adjudication for a marker-less repair", async () => {
    const mixed = script(2, {
      step: "checks",
      ok: false,
      checks: [
        {
          name: "unit",
          ok: false,
          summary: "2 failing",
          output: `${TEST_FILE} times out\nsuite/b.test.ts breaks`,
          fingerprint: "fp-unit",
          details: {
            findings: [
              {
                check: "unit",
                tool: "ctrf",
                file: TEST_FILE,
                rule: "times out",
                severity: "error",
                message: "times out",
                fingerprint: "fp-a",
              },
              {
                check: "unit",
                tool: "ctrf",
                file: "suite/b.test.ts",
                rule: "breaks",
                severity: "error",
                message: "breaks",
                fingerprint: "fp-b",
              },
            ],
          },
        },
      ],
    });
    const records = [
      implement(1),
      mixed,
      approveWith(3, [
        {
          gate: "unit",
          test: TEST_FILE,
          disposition: "flaky",
          evidence: "passed on retry under no load",
        },
        {
          gate: "unit",
          test: "suite/b.test.ts",
          disposition: "broken-by-task",
          evidence: "task breaks b",
        },
      ]),
    ];
    const shared = sharedState();
    const first = fakeRuntime(records, shared);
    await settleGateAdjudications(
      first.runtime,
      deriveFor(shared.tasks, records),
    );
    expect(first.written.map((file) => file.slug)).toEqual(["cicd-repair-1"]);
    const repair = shared.tasks.find((file) => file.type === CICD_REPAIR_TYPE)!;
    await first.runtime.store.tasks.write({
      ...repair,
      body: repair.body.replace(/^<!-- cicd-repair-keys:.*-->\r?\n?/gm, ""),
    });
    shared.files.delete("cicd-repair-index.json");
    const restarted = fakeRuntime(records, shared);
    const slug = await openCicdRepair(restarted.runtime, {
      concernSeq: 6,
      kind: "failing",
      cause: "suite/b.test.ts breaks",
      failures: [{ gate: "unit", test: "suite/b.test.ts" }],
    });
    expect(slug).toBe("cicd-repair-2");
  });
});

describe("merged repair skip retention", () => {
  const reposToClean: ReturnType<typeof setupFlowRepo>["repo"][] = [];

  afterEach(() => {
    while (reposToClean.length > 0) cleanupFlowRepo(reposToClean.pop()!);
  });

  it("keeps skips requested when reusing a merged repair across settle", async () => {
    const { repo, goal } = setupFlowRepo({
      semaphores: [{ name: "overall", max: 2 }],
      limits: { overallSemaphore: "overall" },
    });
    reposToClean.push(repo);
    const runtime = await makeRuntime(repo, goal, {
      fake: new FakeHarness({ id: "fake" }),
    });
    await writeTask(runtime, task("dev-1"));

    function concern(seq: number): OpenDevCicdConcern {
      return {
        concernSeq: seq,
        slug: "dev-1",
        step: "implement",
        kind: "flaky",
        summary: "flaky",
      };
    }

    const first = await skipAndOpenRepair(
      runtime,
      concern(1),
      ["a.test.ts"],
      "a flakes",
    );
    await runtime.store.appendRecord(scriptMeta(1, "merge", { slug: first }), {
      ok: true,
    });
    const state = derive(
      await runtime.store.listTasks(),
      await runtime.store.listRecords(),
      runtime.configs.process.flows,
    );
    await settleCicdSkips(runtime, state);
    expect(readSkips(runtime.store.goalDir)).toEqual([]);

    const again = await skipAndOpenRepair(
      runtime,
      concern(2),
      ["a.test.ts"],
      "a flakes again",
    );
    expect(again).toBe(first);
    const nextState = derive(
      await runtime.store.listTasks(),
      await runtime.store.listRecords(),
      runtime.configs.process.flows,
    );
    await settleCicdSkips(runtime, nextState);
    const skips = readSkips(runtime.store.goalDir);
    expect(skips).toHaveLength(1);
    expect(skips[0]?.tests).toEqual(["a.test.ts"]);
    expect(skips[0]?.repairSlug).toBe(first);
  });
});

describe("repair seed ownership", () => {
  const reposToClean: ReturnType<typeof setupFlowRepo>["repo"][] = [];

  afterEach(() => {
    while (reposToClean.length > 0) cleanupFlowRepo(reposToClean.pop()!);
  });

  it("supersedes a parked repair once and keeps reusing the live repair", async () => {
    const { repo, goal } = setupFlowRepo({
      semaphores: [{ name: "overall", max: 2 }],
      limits: { overallSemaphore: "overall" },
    });
    reposToClean.push(repo);
    const runtime = await makeRuntime(repo, goal, {
      fake: new FakeHarness({ id: "fake" }),
    });
    await writeTask(runtime, task("dev-1"));

    function concern(seq: number): OpenDevCicdConcern {
      return {
        concernSeq: seq,
        slug: "dev-1",
        step: "implement",
        kind: "flaky",
        summary: "flaky",
      };
    }

    const first = await skipAndOpenRepair(
      runtime,
      concern(1),
      ["a.test.ts"],
      "a flakes",
    );
    await parked(runtime, first, "gates: still red");

    const superseding = await skipAndOpenRepair(
      runtime,
      concern(3),
      ["a.test.ts"],
      "a flakes again",
    );
    expect(superseding).not.toBe(first);
    expect(superseding).toBe("cicd-repair-2");

    const again = await skipAndOpenRepair(
      runtime,
      concern(4),
      ["a.test.ts"],
      "a flakes a third time",
    );
    expect(again).toBe(superseding);
    const repairSlugs = (await runtime.store.listTasks())
      .filter((file) => file.type === CICD_REPAIR_TYPE)
      .map((file) => file.slug)
      .sort();
    expect(repairSlugs).toEqual(["cicd-repair-1", "cicd-repair-2"]);
    const index = JSON.parse(
      (await runtime.store.readFile("cicd-repair-index.json")) ?? "{}",
    ) as { repairs?: Array<{ repairSlug: string }> };
    expect(index.repairs?.map((entry) => entry.repairSlug)).toEqual([
      superseding,
    ]);
  });
});
