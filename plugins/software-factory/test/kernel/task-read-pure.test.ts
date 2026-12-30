import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runGoal } from "../../src/kernel/launch.js";
import { createFolderStore } from "../../src/kernel/store.js";
import { testPriceSource } from "../helpers/price-source.js";
import { makeTmp } from "../helpers/tmp.js";
import { cleanup, doneHarness, makeGoal, storeOf } from "./e2e-helpers.js";
import { withKernelRoleFallbacks } from "./fake-defaults.js";
import { outcome } from "./test-env.js";

describe("task read pure", () => {
  registerTaskReadPurePart1();
  registerTaskReadPurePart2();
  registerTaskReadPurePart3();
  registerTaskReadPurePart4();
});

async function sweepTasksQuarantinesMalformedPart1(
  goal: ReturnType<typeof makeGoal>,
) {
  fs.mkdirSync(goal.tasksDir, { recursive: true });
  fs.writeFileSync(
    path.join(goal.tasksDir, "malformed.md"),
    "broken\n",
    "utf8",
  );
  // Valid task to prevent preflight refusal
  fs.writeFileSync(
    path.join(goal.tasksDir, "valid.md"),
    "---\nslug: valid\ntitle: Valid\ntype: test-type\n---\nDone when: test.\n",
    "utf8",
  );
  // Unconfigured type, should remain untouched
  fs.writeFileSync(
    path.join(goal.tasksDir, "unconfigured.md"),
    "---\nslug: unconfigured\ntitle: Unconfigured\ntype: unknown\n---\nDone when: test.\n",
    "utf8",
  );

  const harness = withKernelRoleFallbacks(new FakeHarness({ id: "fake" }));
  harness.script((req, ctx) => {
    ctx.writeOutcome(
      outcome({
        summary: "the plan needs nothing yet",
        decision: "done",
      }),
    );
    return fakeTurnResult(req);
  });

  await runGoal({
    repo: goal.repo.dir,
    goal: "demo",
    iterations: 1,
    harnesses: { fake: harness },
    baseGates: false,
    priceSource: testPriceSource(goal.repo.dir),
  });

  const quarantined = path.join(goal.tasksDir, "quarantine", "malformed.md");
  expect(fs.existsSync(quarantined)).toBe(true);
}

async function sweepTasksQuarantinesMalformedPart2(
  goal: ReturnType<typeof makeGoal>,
) {
  expect(fs.existsSync(path.join(goal.tasksDir, "unconfigured.md"))).toBe(true);

  const records = await storeOf(goal).listRecords();
  const quarantineRecord = records.find((r) => r.step === "task-quarantine");
  expect(quarantineRecord).toBeDefined();
  expect(quarantineRecord?.iteration).toBeGreaterThanOrEqual(1);
}

function registerTaskReadPurePart1(): void {
  it("listTasks is pure and does not write", async () => {
    const root = makeTmp("factory-task-read-pure-");
    try {
      const store = createFolderStore(path.join(root, "goal"), undefined, {});
      await store.ensureLayout();

      // Create unconfigured type task
      fs.writeFileSync(
        path.join(store.tasksDir, "unconfigured.md"),
        "---\nslug: unconfigured\ntitle: Unconfigured\ntype: unknown\n---\nDone when: test.\n",
        "utf8",
      );

      // Create malformed task
      fs.writeFileSync(
        path.join(store.tasksDir, "malformed.md"),
        "broken\n",
        "utf8",
      );

      const beforeFiles = fs.readdirSync(store.tasksDir, { recursive: true });

      // This should NOT write anything
      await store.listTasks();

      const afterFiles = fs.readdirSync(store.tasksDir, { recursive: true });

      // Verify no quarantine directory created, no new files
      expect(afterFiles).toEqual(beforeFiles);

      // Verify records are empty
      expect(await store.listRecords()).toEqual([]);
    } finally {
      removeTreeSync(root);
    }
  });
}

function registerTaskReadPurePart2(): void {
  it("scanTaskFindings identifies unconfigured and malformed tasks", async () => {
    const root = makeTmp("factory-task-scan-");
    try {
      const store = createFolderStore(path.join(root, "goal"), undefined, {});
      await store.ensureLayout();

      // Create unconfigured type task
      fs.writeFileSync(
        path.join(store.tasksDir, "unconfigured.md"),
        "---\nslug: unconfigured\ntitle: Unconfigured\ntype: unknown\n---\nDone when: test.\n",
        "utf8",
      );

      // Create malformed task
      fs.writeFileSync(
        path.join(store.tasksDir, "malformed.md"),
        "broken\n",
        "utf8",
      );

      const findings = await store.scanTaskFindings();
      expect(findings).toHaveLength(2);
      expect(findings.find((f) => f.slug === "unconfigured")?.kind).toBe(
        "unconfigured-type",
      );
      expect(findings.find((f) => f.slug === "malformed")?.kind).toBe(
        "malformed",
      );
    } finally {
      removeTreeSync(root);
    }
  });
}

function registerTaskReadPurePart3(): void {
  it("warns and launches with an unconfigured task type", async () => {
    const goal = makeGoal();
    try {
      fs.mkdirSync(goal.tasksDir, { recursive: true });
      fs.writeFileSync(
        path.join(goal.tasksDir, "unconfigured.md"),
        "---\nslug: unconfigured\ntitle: Unconfigured\ntype: unknown\n---\nDone when: test.\n",
        "utf8",
      );
      fs.writeFileSync(
        path.join(goal.tasksDir, "malformed.md"),
        "broken\n",
        "utf8",
      );

      const result = await runGoal({
        repo: goal.repo.dir,
        goal: "demo",
        iterations: 1,
        harnesses: { fake: doneHarness() },
        baseGates: false,
        priceSource: testPriceSource(goal.repo.dir),
      });
      expect(result.stop).toBe("done");

      const warned = (await storeOf(goal).listRecords()).some(
        (record) =>
          record.step === "preflight-warning" &&
          record.cause?.detail.includes(
            'task "unconfigured" has type "unknown"',
          ),
      );
      expect(warned).toBe(true);
      expect(fs.existsSync(path.join(goal.tasksDir, "unconfigured.md"))).toBe(
        true,
      );
    } finally {
      cleanup(goal);
    }
  });
}

function registerTaskReadPurePart4(): void {
  it("sweepTasks quarantines malformed tasks after launch lock", async () => {
    const goal = makeGoal({
      processYaml: `
taskTypes:
  unknown:
    flow: implement-review
    kind: development
    schema: outcome
    group: delivery
    useWhen: fixture work
  test-type:
    flow: implement-review
    kind: development
    schema: outcome
    group: delivery
    useWhen: fixture work
`,
    });
    try {
      await sweepTasksQuarantinesMalformedPart1(goal);
      await sweepTasksQuarantinesMalformedPart2(goal);
    } finally {
      cleanup(goal);
    }
  });
}
