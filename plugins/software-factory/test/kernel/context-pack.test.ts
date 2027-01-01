import { describe, expect, it } from "bun:test";
import {
  forwardedConcerns,
  renderContextData,
  renderContextPack,
  shallowCodeMap,
} from "../../src/kernel/context-pack.js";
import { derive } from "../../src/kernel/derive.js";
import { cause, rec, script, task } from "./helpers.js";

const tasks = [task("a"), task("b", { deps: ["a"] })];

function rendersIdenticalBytesIdenticalPart1() {
  const records = [
    rec(1, {
      step: "review",
      outcome: {
        ending: { ending: "integrate" },
        summary: "r",
        concerns: [],
        forward: ["watch it"],
        verdict: "approve",
      },
    }),
    script(2, {
      step: "park",
      ok: true,
      cause: cause("round limit"),
      slug: "b",
    }),
  ];

  return { records };
}

function rendersIdenticalBytesIdenticalPart2(
  scope: ReturnType<typeof rendersIdenticalBytesIdenticalPart1>,
) {
  const { records } = scope;
  const input = {
    goal: "demo",
    iteration: 2,
    intentPath: "/goal/intent.md",
    planPath: "/goal/plan.md",
    checkout: "/wt/demo",
    integrationBranch: "factory/demo",
    headHash: "abcdef1234567890",
    tasksDir: "/goal/tasks",
    previousSummary: "/goal/iterations/1/summary.md",
    digestPath: "/goal/iterations/2/digest.md",
    dataPath: "/goal/iterations/2/context-data.json",
    codeMap: ["src/kernel/ — 8 files", "test/kernel/ — 6 files"],
    tasks,
    state: derive(tasks, records),
    steers: [],
    setup: [],
    gates: [
      {
        id: "test",
        command: "bun test",
        source: "configured" as const,
        tier: "fast" as const,
      },
    ],
    baseGates: {
      commit: "feedfacecafebeef",
      ok: false,
      checks: [
        {
          name: "lint",
          ok: false,
          summary: "exit 1",
          output: "2 errors",
          fingerprint: "f",
        },
      ],
    },
    forwarded: [
      {
        id: "c-watchit",
        source: "a review r1",
        kind: "risk",
        text: "watch it",
      },
    ],
    debts: [],
  };
  const first = renderContextPack(input);

  return { ...scope, input, first };
}

function rendersIdenticalBytesIdenticalPart3(
  scope: ReturnType<typeof rendersIdenticalBytesIdenticalPart2>,
) {
  const { input, first } = scope;
  const second = renderContextPack(input);
  expect(first).toBe(second);
  expect(first).toContain("1 parked task: b");
  expect(first).toContain("abcdef1234");
  expect(first).toContain("0 setup commands, 1 gate");
  expect(first).toContain("base feedfaceca: 1 pre-existing failure");
  expect(first).not.toContain("bun test");
  expect(first).toContain(
    "- full: /goal/iterations/2/context-data.json (#tasks)",
  );
}

function registerContextPackPart1(): void {
  it("renders identical bytes for identical derived state", () => {
    const scope1 = rendersIdenticalBytesIdenticalPart1();
    const scope2 = rendersIdenticalBytesIdenticalPart2(scope1);
    rendersIdenticalBytesIdenticalPart3(scope2);
  });
}

function bulkChainTasks() {
  return Array.from({ length: 120 }, (_, i) =>
    task(`bulk-${String(i).padStart(3, "0")}`, {
      deps: i === 0 ? [] : [`bulk-${String(i - 1).padStart(3, "0")}`],
    }),
  );
}

function bulkPointerPathsFragment() {
  return {
    goal: "demo",
    iteration: 4,
    intentPath: "/goal/intent.md",
    planPath: "/goal/plan.md",
    checkout: "/wt/demo",
    integrationBranch: "factory/demo",
    headHash: "abcdef1234567890",
    tasksDir: "/goal/tasks",
    dataPath: "/goal/iterations/4/context-data.json",
    previousSummary: "/goal/iterations/3/summary.md",
    digestPath: "/goal/iterations/4/digest.md",
    runConfigPath: "/repo/bootstrap/run/self.yaml",
    openRecords: [
      "/goal/records/00007-i4-bulk-003-implement-r1",
      "/goal/records/00008-i4-bulk-004-implement-r1",
    ],
  };
}

function bulkPointerMailFragment() {
  return {
    steers: [
      {
        id: "steer-i20-wiring-gap",
        file: "steer-i20-wiring-gap.md",
        relPath: "mailbox/inbox/steer-i20-wiring-gap.md",
        text: "name the run config",
        hash: "abc123",
        urgent: false,
      },
    ],
    setup: ["bun install"],
    gates: [
      {
        id: "test",
        command: "bun test",
        source: "configured" as const,
        tier: "fast" as const,
      },
    ],
    forwarded: [
      {
        id: "c-bulk003",
        source: "bulk-003 review r1",
        kind: "debt",
        text: "retry window drops head names",
        evidence: "src/kernel/baseline.ts:175",
      },
      {
        id: "c-bulk004",
        source: "bulk-004 review r1",
        kind: "risk",
        text: "flaky gate on macOS",
      },
    ],
    debts: [],
  };
}

function bulkPointerInput(many: ReturnType<typeof task>[]) {
  return {
    ...bulkPointerPathsFragment(),
    tasks: many,
    state: derive(many, []),
    codeMap: shallowCodeMap(
      Array.from({ length: 200 }, (_, i) => `src/mod${i % 12}/file${i}.ts`),
    ),
    ...bulkPointerMailFragment(),
  };
}

function assertBulkPointerPack(pack: string): void {
  expect(Buffer.byteLength(pack, "utf8")).toBeLessThan(32 * 1024);
  expect(pack).toContain(
    "- full: /goal/iterations/4/context-data.json (#paths)",
  );
  expect(pack).toContain("1 pending steer: steer-i20-wiring-gap");
  expect(pack).toContain("c-bulk003");
  expect(pack).toContain("retry window drops head names");
  expect(pack).toContain(
    "- full: /goal/iterations/4/context-data.json (#tasks)",
  );
  expect(pack).toContain(
    "- full: /goal/iterations/4/context-data.json (#openRecords)",
  );
  expect(pack).toContain("context-data.json (#codeMap)");
  expect(pack).not.toContain("| bulk-000 |");
  expect(pack).not.toContain("bulk-119");
}

function registerContextPackPart2(): void {
  it("names every pointer and collapses an oversized status table with reachable detail", () => {
    const many = bulkChainTasks();
    const input = bulkPointerInput(many);
    const pack = renderContextPack(input);
    assertBulkPointerPack(pack);
    const data = JSON.parse(renderContextData(input));
    expect(data.tasks.map((t: { slug: string }) => t.slug)).toEqual(
      many.map((t) => t.slug),
    );
    expect(data.codeMap).toContain("src/mod0/ — 17 files");
  });
}

function contextDataPathsFragment() {
  return {
    goal: "demo",
    iteration: 4,
    intentPath: "/goal/intent.md",
    planPath: "/goal/plan.md",
    checkout: "/wt/demo",
    integrationBranch: "factory/demo",
    headHash: "abcdef1234567890",
    tasksDir: "/goal/tasks",
    previousSummary: "/goal/iterations/3/summary.md",
    digestPath: "/goal/iterations/4/digest.md",
    runConfigPath: "/repo/bootstrap/run/self.yaml",
  };
}

function contextDataSteersFragment() {
  return {
    steers: [
      {
        id: "s1",
        file: "s1.md",
        relPath: "mailbox/inbox/s1.md",
        text: "keep the API",
        hash: "abc",
        urgent: true,
      },
      {
        id: "s2",
        file: "s2.md",
        relPath: "mailbox/inbox/s2.md",
        text: "hold the area",
        hash: "def",
        urgent: false,
      },
    ],
    holds: [
      { steer: "s1", slugs: [], goal: true },
      { steer: "s2", slugs: ["bulk-050"], goal: false },
    ],
    setup: ["bun install"],
    gates: [
      {
        id: "test",
        command: "bun test",
        source: "configured" as const,
        tier: "fast" as const,
      },
    ],
    forwarded: [],
    debts: [],
  };
}

function bulkContextDataRecords() {
  return [
    script(1, {
      step: "park",
      slug: "bulk-003",
      cause: cause("round limit"),
    }),
  ];
}

function renderBulkContextData(
  many: ReturnType<typeof task>[],
  records: ReturnType<typeof rec>[],
  codeMap: ReturnType<typeof shallowCodeMap>,
): string {
  return renderContextData({
    ...contextDataPathsFragment(),
    tasks: many,
    state: derive(many, records),
    codeMap,
    ...contextDataSteersFragment(),
  });
}

function registerContextPackPart3(): void {
  it("writes every derived fact as data, with no code-map cap", () => {
    const many = bulkChainTasks();
    const codeMap = shallowCodeMap(
      Array.from({ length: 60 }, (_, i) => `mod${i}/file${i}.ts`),
    );
    expect(codeMap).toHaveLength(60);
    const records = bulkContextDataRecords();
    const data = JSON.parse(renderBulkContextData(many, records, codeMap));
    expect(data.tasks).toHaveLength(120);
    expect(data.tasks.at(-1)).toMatchObject({
      slug: "bulk-119",
      status: "pending",
    });
    expect(data.parked).toEqual([
      { slug: "bulk-003", cause: cause("round limit") },
    ]);
    expect(data.codeMap).toEqual(codeMap);
    expect(data.codeMap.join("\n")).not.toContain("more groups");
    expect(data.paths.plan).toBe("/goal/plan.md");
    expect(data.paths.runConfig).toBe("/repo/bootstrap/run/self.yaml");
    expect(data.steers).toEqual([
      { id: "s1", path: "mailbox/inbox/s1.md", urgent: true, holds: "goal" },
      {
        id: "s2",
        path: "mailbox/inbox/s2.md",
        urgent: false,
        holds: ["bulk-050"],
      },
    ]);
    expect(data.infra).toEqual({
      setup: ["bun install"],
      gates: [
        {
          id: "test",
          command: "bun test",
          source: "configured" as const,
          tier: "fast" as const,
        },
      ],
    });
  });
}

function registerContextPackPart4(): void {
  it("deduplicates forwarded concerns by fingerprint and keeps remarkables out", () => {
    const concern = (text: string) => ({
      kind: "risk" as const,
      text,
      evidence: "src/x.ts:1",
    });
    const records = [
      rec(1, {
        step: "review",
        outcome: {
          ending: { ending: "integrate" },
          summary: "r1",
          remarkables: ["naming nit"],
          concerns: [concern("The migration can lose writes")],
          forward: ["Do the small thing first"],
        },
      }),
      rec(2, {
        slug: "b",
        step: "review",
        outcome: {
          ending: { ending: "integrate" },
          summary: "r2",
          concerns: [
            concern("The migration can lose writes"),
            concern("The migration can lose writes"),
          ],
          forward: [],
        },
      }),
    ];
    const forwarded = forwardedConcerns(records);
    const risk = forwarded.find((c) => c.kind === "risk");
    expect(risk?.occurrences).toBe(3);
    expect(forwarded.some((c) => c.text === "naming nit")).toBe(false);
    expect(forwarded.find((c) => c.kind === "forward")?.text).toBe(
      "Do the small thing first",
    );
  });
}

function registerContextPackPart5(): void {
  it("forwards every concern, past the old twenty-line cap", () => {
    const records = Array.from({ length: 25 }, (_, i) =>
      rec(i + 1, {
        step: "review",
        outcome: {
          ending: { ending: "integrate" },
          summary: `r${i + 1}`,
          concerns: [
            {
              kind: "risk" as const,
              text: `distinct risk ${i + 1}`,
            },
          ],
          forward: [],
          verdict: "approve",
        },
      }),
    );
    const forwarded = forwardedConcerns(records);
    expect(forwarded).toHaveLength(25);
    expect(forwarded[0]!.text).toBe("distinct risk 1");
  });
}

function registerContextPackPart6(): void {
  it("renders files without a slash and splits a large package by subdirectory", () => {
    const map = shallowCodeMap([
      "package.json",
      "src/main.ts",
      ...Array.from({ length: 24 }, (_, i) => `plugins/big/src/f${i}.ts`),
      "plugins/big/test/one.test.ts",
      "plugins/big/package.json",
      "plugins/small/src/a.ts",
      "plugins/small/src/b.ts",
    ]);
    expect(map).toEqual([
      "(root) — 1 file",
      "plugins/big/package.json",
      "plugins/big/src/ — 24 files",
      "plugins/big/test/ — 1 file",
      "plugins/small/ — 2 files",
      "src/main.ts",
    ]);
  });
}

describe("context pack", () => {
  registerContextPackPart1();

  registerContextPackPart2();

  registerContextPackPart3();

  registerContextPackPart4();

  registerContextPackPart5();

  registerContextPackPart6();
});
