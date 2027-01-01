import { describe, expect, it } from "bun:test";
import { openCicdRepair } from "../../src/kernel/cicd-repair.js";
import { CICD_REPAIR_TYPE } from "../../src/kernel/cicd-repair-types.js";
import { derive } from "../../src/kernel/derive.js";
import { settleDevPipelineLedger } from "../../src/kernel/dev-cicd-ledger.js";
import { settleGateAdjudications } from "../../src/kernel/gate-adjudication-settle.js";
import { STOPPED_TASK_SETTLER_STEP } from "../../src/kernel/pending-signal.js";
import type {
  FlowDefinition,
  GateAdjudication,
  KernelRuntime,
  StepRecord,
  TaskFile,
} from "../../src/kernel/types.js";
import { implement } from "./derive-builders.js";
import { rec, script, task } from "./helpers.js";
import { redFindingsCheck } from "./repair-fixtures.js";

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

function decideWith(
  seq: number,
  gateAdjudications: GateAdjudication[],
  slug = "a",
): StepRecord {
  return rec(seq, {
    slug,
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

const flakyUnit: GateAdjudication = {
  gate: "unit",
  test: TEST_FILE,
  disposition: "flaky",
  evidence: "passed on retry under no load",
};

function fakeRuntime(
  records: StepRecord[],
  shared: { tasks: TaskFile[]; files: Map<string, string> },
) {
  const written: TaskFile[] = [];
  const runtime = {
    store: {
      goalDir: "/repair-per-failure-goal",
      recordsDir: "/repair-per-failure-records",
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
          [CICD_REPAIR_TYPE]: {
            flow: "implement-review",
            kind: "development",
          },
        },
      },
    },
  } as unknown as KernelRuntime;
  return { runtime, written };
}

function sharedState(): { tasks: TaskFile[]; files: Map<string, string> } {
  return { tasks: [task("a"), task("b")], files: new Map() };
}

describe("CI/CD repairs keyed by failure", () => {
  it("keeps one repair for the same failure from another tree without its landed fix, across a restart", async () => {
    const records = [
      implement(1),
      redFindingsCheck(2),
      decideWith(3, [flakyUnit]),
    ];
    const shared = sharedState();
    const first = fakeRuntime(records, shared);
    await settleGateAdjudications(
      first.runtime,
      deriveFor(shared.tasks, records),
    );
    expect(first.written.map((file) => file.slug)).toEqual(["cicd-repair-1"]);

    records.push(
      {
        ...script(4, {
          step: "merge",
          ok: true,
          checks: [
            {
              name: "unit",
              ok: true,
              summary: "pass",
              output: "",
              fingerprint: "fp-unit",
            },
          ],
        }),
        slug: "cicd-repair-1",
      },
      { ...implement(5), slug: "b" },
      { ...redFindingsCheck(6), slug: "b" },
      { ...decideWith(7, [flakyUnit]), slug: "b" },
    );
    const restarted = fakeRuntime(records, shared);
    await settleGateAdjudications(
      restarted.runtime,
      deriveFor(shared.tasks, records),
    );

    expect(restarted.written).toHaveLength(0);
    expect(
      shared.tasks.filter((file) => file.type === CICD_REPAIR_TYPE),
    ).toHaveLength(1);
  });

  it("attaches a repeated failure's evidence to the open repair and stays idempotent", async () => {
    const records = [
      implement(1),
      redFindingsCheck(2),
      decideWith(3, [flakyUnit]),
      { ...implement(4), slug: "b" },
      { ...redFindingsCheck(5), slug: "b" },
      {
        ...decideWith(6, [
          { ...flakyUnit, evidence: "passed on retry in another tree" },
        ]),
        slug: "b",
      },
    ];
    const shared = sharedState();
    const { runtime, written } = fakeRuntime(records, shared);
    await settleGateAdjudications(runtime, deriveFor(shared.tasks, records));

    expect(written).toHaveLength(2);
    expect(
      shared.tasks.filter((file) => file.type === CICD_REPAIR_TYPE),
    ).toHaveLength(1);
    expect(written[1]!.body).toContain("passed on retry under no load");
    expect(written[1]!.body).toContain("passed on retry in another tree");
    expect(written[1]!.body).toContain(
      "Additional evidence (gate-adjudication 6):",
    );

    const restarted = fakeRuntime(records, shared);
    await settleGateAdjudications(
      restarted.runtime,
      deriveFor(shared.tasks, records),
    );
    expect(restarted.written).toHaveLength(0);
    expect(
      shared.tasks.filter((file) => file.type === CICD_REPAIR_TYPE),
    ).toHaveLength(1);
  });

  it("opens its own brief for a different failure during an open repair", async () => {
    const records = [
      implement(1),
      redFindingsCheck(2),
      decideWith(3, [flakyUnit]),
      { ...implement(4), slug: "b" },
      { ...redFindingsCheck(5, ["lint"]), slug: "b" },
      {
        ...decideWith(6, [
          {
            gate: "lint",
            test: TEST_FILE,
            disposition: "pre-existing",
            evidence: "same lint failure on base",
          },
        ]),
        slug: "b",
      },
    ];
    const shared = sharedState();
    const { runtime, written } = fakeRuntime(records, shared);
    await settleGateAdjudications(runtime, deriveFor(shared.tasks, records));

    expect(written.map((file) => file.slug)).toEqual([
      "cicd-repair-1",
      "cicd-repair-2",
    ]);
    expect(written[0]!.body).toContain("passed on retry under no load");
    expect(written[0]!.body).not.toContain("same lint failure on base");
    expect(written[1]!.body).toContain("same lint failure on base");
    expect(written[1]!.body).not.toContain("passed on retry under no load");
  });

  it("reuses a repair that predates the index", async () => {
    const records = [
      implement(1),
      redFindingsCheck(2),
      decideWith(3, [flakyUnit]),
    ];
    const shared = sharedState();
    const first = fakeRuntime(records, shared);
    await settleGateAdjudications(
      first.runtime,
      deriveFor(shared.tasks, records),
    );
    expect(first.written.map((file) => file.slug)).toEqual(["cicd-repair-1"]);

    shared.files.delete("cicd-repair-index.json");
    records.push(
      { ...implement(4), slug: "b" },
      { ...redFindingsCheck(5), slug: "b" },
      {
        ...decideWith(6, [
          { ...flakyUnit, evidence: "passed on retry in another tree" },
        ]),
        slug: "b",
      },
    );
    const restarted = fakeRuntime(records, shared);
    await settleGateAdjudications(
      restarted.runtime,
      deriveFor(shared.tasks, records),
    );

    expect(restarted.written).toHaveLength(1);
    expect(restarted.written[0]!.body).toContain(
      "passed on retry in another tree",
    );
    expect(
      shared.tasks.filter((file) => file.type === CICD_REPAIR_TYPE),
    ).toHaveLength(1);
    const index = JSON.parse(shared.files.get("cicd-repair-index.json")!) as {
      repairs: unknown[];
    };
    expect(index.repairs).toHaveLength(1);
  });

  it("keeps the same gate and test failure in two repos as two repairs", async () => {
    function recordFor(seq: number, slug: string, repo: string): StepRecord[] {
      return [
        { ...implement(seq), slug, repo },
        { ...redFindingsCheck(seq + 1), slug, repo },
        decideWith(seq + 2, [{ ...flakyUnit, repo }], slug),
      ];
    }
    const records = [...recordFor(1, "a", "r1"), ...recordFor(4, "b", "r2")];
    const shared = sharedState();
    const { runtime, written } = fakeRuntime(records, shared);
    await settleGateAdjudications(runtime, deriveFor(shared.tasks, records));

    expect(written.map((file) => file.slug)).toEqual([
      "cicd-repair-1",
      "cicd-repair-2",
    ]);
    const index = JSON.parse(shared.files.get("cicd-repair-index.json")!) as {
      repairs: { keys: string[] }[];
    };
    expect(index.repairs).toHaveLength(2);
    expect(index.repairs[0]!.keys).toContain(
      "r1\u0000unit\u0000test\u0000suite/a.test.ts",
    );
    expect(index.repairs[0]!.keys).not.toContain(
      "r2\u0000unit\u0000test\u0000suite/a.test.ts",
    );
    expect(index.repairs[1]!.keys).toContain(
      "r2\u0000unit\u0000test\u0000suite/a.test.ts",
    );

    const repeated = await openCicdRepair(runtime, {
      concernSeq: 7,
      kind: "flaky",
      cause: "same failure in r1",
      failures: [
        { repo: "r1", gate: "unit", test: TEST_FILE, fingerprint: "fp-unit" },
      ],
    });

    expect(repeated).toBe("cicd-repair-1");
    expect(
      shared.tasks.filter((file) => file.type === CICD_REPAIR_TYPE),
    ).toHaveLength(2);
  });

  it("records requested skips when reusing a merged repair", async () => {
    const records = [
      implement(1),
      redFindingsCheck(2),
      decideWith(3, [flakyUnit]),
    ];
    const shared = sharedState();
    const { runtime } = fakeRuntime(records, shared);
    await settleGateAdjudications(runtime, deriveFor(shared.tasks, records));

    records.push({
      ...script(4, {
        step: "merge",
        ok: true,
        checks: [
          {
            name: "unit",
            ok: true,
            summary: "pass",
            output: "",
            fingerprint: "fp-unit",
          },
        ],
      }),
      slug: "cicd-repair-1",
    });

    const reopened = await openCicdRepair(runtime, {
      concernSeq: 5,
      kind: "flaky",
      cause: "a flakes again",
      tests: [TEST_FILE],
      skipTests: [TEST_FILE],
      failures: [{ gate: "unit", test: TEST_FILE, fingerprint: "fp-unit" }],
    });

    expect(reopened).toBe("cicd-repair-1");
    expect(JSON.parse(shared.files.get("cicd-skip.json")!)).toEqual([
      {
        tests: [TEST_FILE],
        cause: "a flakes again",
        concernSeq: 5,
        repairSlug: "cicd-repair-1",
        requestedAfterMerge: true,
      },
    ]);
    expect(
      shared.tasks.filter((file) => file.type === CICD_REPAIR_TYPE),
    ).toHaveLength(1);
  });

  it("records pipeline skip tests when reusing a merged repair", async () => {
    const records = [
      implement(1),
      redFindingsCheck(2),
      decideWith(3, [flakyUnit]),
    ];
    const shared = sharedState();
    const { runtime } = fakeRuntime(records, shared);
    await settleGateAdjudications(runtime, deriveFor(shared.tasks, records));

    records.push({
      ...script(4, {
        step: "merge",
        ok: true,
        checks: [
          {
            name: "unit",
            ok: true,
            summary: "pass",
            output: "",
            fingerprint: "fp-unit",
          },
        ],
      }),
      slug: "cicd-repair-1",
    });

    const result = await settleDevPipelineLedger(
      runtime,
      1,
      5,
      {
        concernSeq: 5,
        slug: "b",
        step: "implement",
        kind: "failing",
        summary: "still red",
      },
      {
        outcome: "temporary workaround",
        summary: "skip until fixed",
        skipTests: [TEST_FILE],
        routedIdentities: [
          {
            gate: "unit",
            fingerprint: "fp-unit",
            unstructured: false,
            label: TEST_FILE,
          },
        ],
        resolvedIdentities: [],
        flippedIdentities: [],
      },
    );

    expect(result).toContain("cicd-repair-1");
    expect(JSON.parse(shared.files.get("cicd-skip.json")!)).toContainEqual({
      tests: [TEST_FILE],
      cause: "still red",
      concernSeq: 5,
      repairSlug: "cicd-repair-1",
      requestedAfterMerge: true,
    });
    expect(
      shared.tasks.filter((file) => file.type === CICD_REPAIR_TYPE),
    ).toHaveLength(1);
  });
});

function deriveFor(tasks: TaskFile[], records: StepRecord[]) {
  return derive(tasks, records, FLOWS);
}
