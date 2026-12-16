import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { makeFinding } from "../../src/core/checks/findings.js";
import type { CheckResult } from "../../src/core/checks/types.js";
import { recordedConcernId } from "../../src/core/concerns.js";
import { concernIdentitiesForRecord } from "../../src/kernel/concern-dispositions.js";
import {
  preexistingRed,
  recordedBaseGates,
} from "../../src/kernel/baseline.js";
import { CICD_REPAIR_TYPE } from "../../src/kernel/cicd-repair-types.js";
import { runDevPipeline } from "../../src/kernel/dev-cicd.js";
import {
  cicdConcernOwnerId,
  commitGateLedgerRoutes,
  evaluateTesterChecks,
  preexistingWithLedger,
  readGateLedger,
} from "../../src/kernel/gate-identity-ledger.js";
import { newGateFailures } from "../../src/kernel/gates.js";
import { holdsDir } from "../../src/kernel/mailbox.js";
import { scriptMeta } from "../../src/kernel/record.js";
import { syncSeparateHolds } from "../../src/kernel/separate-hold.js";
import { createFolderStore } from "../../src/kernel/store.js";
import type {
  ConfigBundle,
  KernelRuntime,
  OpenDevCicdConcern,
  TaskFile,
} from "../../src/kernel/types.js";
import { taskWorktreePath } from "../../src/kernel/worktree/names.js";
import { makeTmp } from "../helpers/tmp.js";
import { rec, script, task } from "./helpers.js";
import { outcome } from "./test-env.js";

// Per-test budget scaled to this host's spawn latency (~1.3 s idle, ~10 s
// loaded under AV): the dev-cicd scenario spawns `bun scripts/run-tests.ts`
// four times and the separate-hold scenario took 5.3 s alone on the loaded
// host, over bun's 5 s default and at the gate's 20 s bound under parallel
// slots. 120 s stays bounded for a true hang.
const TEST_TIMEOUT_MS = 120_000;

const TEST_TASK_TYPES = {
  [CICD_REPAIR_TYPE]: {
    flow: "implement-review",
    kind: "development" as const,
    schema: "implement",
    group: "default",
    useWhen: "repair",
  },
};

function makeMinimalRuntime(
  root: string,
  goalDir: string,
  recordsDir: string,
  gates: ConfigBundle["repo"]["gates"] = [],
): KernelRuntime {
  const store = createFolderStore(
    goalDir,
    undefined,
    TEST_TASK_TYPES,
    undefined,
    recordsDir,
  );
  const goalCheckout = path.join(root, "checkout");
  fs.mkdirSync(goalCheckout, { recursive: true });
  const repo = {
    kind: "git",
    root: goalCheckout,
  } as unknown as KernelRuntime["repo"];
  const paths: KernelRuntime["paths"] = {
    repoRoot: goalCheckout,
    worktreeRoot: path.join(root, "worktrees"),
    sessionsDir: path.join(root, "sessions"),
    recordsRoot: root,
    goalDir,
    recordsDir,
    goalCheckout,
    integrationBranch: "factory/demo",
    artifacts: { backend: "folder", root: path.dirname(goalDir) },
  };
  return {
    store,
    repo,
    repos: [repo],
    paths,
    repoPaths: [paths],
    exhaustedPools: new Map(),
    configs: {
      repo: {
        baseBranch: "main",
        setup: [],
        gates,
      },
      run: {
        slowFastGate: { mode: "separate" },
      },
      process: {
        flows: {
          "implement-review": {
            steps: [
              { id: "implement", prompt: "implementer", alias: "implementer" },
              {
                id: "review",
                prompt: "reviewer",
                alias: "reviewer",
                review: true,
                changeRequests: 2,
              },
            ],
          },
        },
        taskTypes: TEST_TASK_TYPES,
      },
    } as unknown as ConfigBundle,
    limits: {
      flows: {},
      iterations: 3,
      planCheckRounds: 2,
    } as KernelRuntime["limits"],
    prompts: {} as KernelRuntime["prompts"],
    harnesses: new Map(),
    priceSource: {} as KernelRuntime["priceSource"],
  } as KernelRuntime;
}

describe("gate-identity-ledger siblings: separate holds, dev-cicd, and pre-existing fast gates", () => {
  registerSiblingsPart1();
  registerSiblingsPart2();
  registerSiblingsPart3();
});

function registerSiblingsPart1(): void {
  it(
    "separate-hold stops holding once the ledger resolves the slow-gate identity",
    async () => {
      const root = makeTmp("factory-ledger-hold-");
      const goalDir = path.join(root, "goal");
      const recordsDir = path.join(root, "records");
      try {
        const runtime = makeMinimalRuntime(root, goalDir, recordsDir);
        await runtime.store.ensureLayout();
        await runtime.store.plans.write({ kind: "goal" }, "# Plan\n\n- A.\n");
        const feat = task("feat-a", { body: "Do A.\nDone when: A." });
        await runtime.store.writeTask(feat);

        const concern = {
          kind: "risk" as const,
          calibration: "architect" as const,
          text: "slow gate e2e is red",
          evidence: "e2e",
        };
        const concernId = recordedConcernId(concern);
        const redCheck: CheckResult = {
          name: "e2e",
          ok: false,
          summary: "1 failing: case-a",
          output: "",
          fingerprint: "fp-a",
          details: {
            findingSource: "report",
            findings: [
              makeFinding(
                {
                  check: "e2e",
                  tool: "junit",
                  rule: "case-a",
                  severity: "error",
                  message: "boom",
                },
                "case-a",
              ),
            ],
          },
        };
        const toRoute = await evaluateTesterChecks(runtime.store, [redCheck], {
          iteration: 0,
          seq: 1,
        });
        await runtime.store.appendRecord(scriptMeta(0, "slow-fast-mode"), {
          ok: true,
          slowFastMode: "separate",
        });
        await runtime.store.appendRecord(scriptMeta(0, "tester"), {
          ok: false,
          checks: [redCheck],
          outcome: outcome({ summary: "red", concerns: [concern] }),
        });
        const testerRecord = (await runtime.store.listRecords()).find(
          (r) => r.step === "tester",
        )!;
        const firstConcern = testerRecord.outcome?.concerns?.[0];
        const holdIdentity = firstConcern
          ? (concernIdentitiesForRecord(testerRecord, firstConcern)[0] ?? "")
          : "";
        await commitGateLedgerRoutes(
          runtime.store,
          [
            {
              identities: toRoute.get("e2e") ?? [],
              owner: { kind: "concern", id: concernId },
            },
          ],
          { seq: 1, iteration: 0 },
        );

        await syncSeparateHolds(runtime, {
          iteration: 1,
          tasks: await runtime.store.listTasks(),
          records: await runtime.store.listRecords(),
        });
        const holdPath = path.join(
          holdsDir(runtime.store),
          `separate-${holdIdentity}.yaml`,
        );
        expect(fs.existsSync(holdPath)).toBe(true);

        // Gate runs green on a later tester pass -> ledger resolves, hold releases without planCheck.
        await evaluateTesterChecks(
          runtime.store,
          [
            {
              name: "e2e",
              ok: true,
              summary: "pass",
              output: "",
              fingerprint: "ok",
            },
          ],
          { iteration: 1, seq: 2 },
        );
        await syncSeparateHolds(runtime, {
          iteration: 2,
          tasks: await runtime.store.listTasks(),
          records: await runtime.store.listRecords(),
        });
        expect(fs.existsSync(holdPath)).toBe(false);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
    TEST_TIMEOUT_MS,
  );
}

function registerSiblingsPart2(): void {
  it(
    "dev-cicd deduplicates repeated identical flaky/slow/failing reports by identity while allowing new files and regressions",
    async () => {
      const root = makeTmp("factory-ledger-devcicd-");
      const goalDir = path.join(root, "goal");
      const recordsDir = path.join(root, "records");
      try {
        const log = path.join(root, "runs.log");
        const counter = path.join(root, "runs.count");
        const runtime = makeMinimalRuntime(root, goalDir, recordsDir, [
          { id: "tests", command: "bun scripts/run-tests.ts" },
        ]);
        await runtime.store.ensureLayout();
        const wt = taskWorktreePath(runtime, "dev-1");
        const wt2 = taskWorktreePath(runtime, "dev-2");
        const runnerScript = [
          'import fs from "node:fs";',
          `const log = ${JSON.stringify(log)};`,
          `const counter = ${JSON.stringify(counter)};`,
          'const n = Number(fs.existsSync(counter) ? fs.readFileSync(counter, "utf8") : "0") + 1;',
          "fs.writeFileSync(counter, String(n));",
          'fs.appendFileSync(log, process.argv.slice(2).join(",") + "\\n");',
          "process.exit(n === 1 ? 1 : 0);",
        ].join("\n");
        for (const dir of [wt, wt2]) {
          fs.mkdirSync(path.join(dir, "scripts"), { recursive: true });
          fs.mkdirSync(path.join(dir, "test"), { recursive: true });
          fs.writeFileSync(path.join(dir, "test/a.test.ts"), "// a\n");
          fs.writeFileSync(path.join(dir, "test/b.test.ts"), "// b\n");
          fs.writeFileSync(
            path.join(dir, "scripts/run-tests.ts"),
            runnerScript,
          );
        }

        const dev1 = task("dev-1");
        const dev2 = task("dev-2");
        await runtime.store.writeTask(dev1);
        await runtime.store.writeTask(dev2);

        const firstConcern: OpenDevCicdConcern = {
          concernSeq: 1,
          slug: "dev-1",
          step: "implement",
          kind: "flaky",
          summary: "test/a.test.ts timed out under load",
        };
        const firstRun = await runDevPipeline(runtime, 1, firstConcern, [
          dev1,
          dev2,
        ]);
        expect(firstRun.ok).toBe(true);
        expect(firstRun.outcome).toBe("temporary workaround");
        expect(fs.readFileSync(log, "utf8").trim().split("\n")).toEqual([
          "test/a.test.ts",
          "test/a.test.ts",
        ]);

        // Second dev turn reports the same flaky test with different wording -> deduped, 0 test reruns!
        const secondConcern: OpenDevCicdConcern = {
          concernSeq: 2,
          slug: "dev-2",
          step: "implement",
          kind: "flaky",
          summary: "test/a.test.ts flaked intermittently again",
        };
        const secondRun = await runDevPipeline(runtime, 1, secondConcern, [
          dev1,
          dev2,
          ...(await runtime.store.listTasks()),
        ]);
        expect(secondRun.ok).toBe(true);
        expect(secondRun.outcome).toBe("ok");
        expect(secondRun.record.cicdPipeline?.summary).toContain(
          "already owned",
        );
        expect(fs.readFileSync(log, "utf8").trim().split("\n")).toHaveLength(2);

        // A new test file (test/b.test.ts) on the same gate DOES run and route!
        const newFileConcern: OpenDevCicdConcern = {
          concernSeq: 3,
          slug: "dev-2",
          step: "implement",
          kind: "flaky",
          summary: "test/b.test.ts flakes too",
        };
        const newFileRun = await runDevPipeline(
          runtime,
          1,
          newFileConcern,
          await runtime.store.listTasks(),
        );
        expect(newFileRun.ok).toBe(true);
        expect(newFileRun.outcome).toBe("temporary workaround");
        expect(fs.readFileSync(log, "utf8").trim().split("\n")).toEqual([
          "test/a.test.ts",
          "test/a.test.ts",
          "test/b.test.ts",
        ]);

        // Merge the repair task -> ledger resolves; re-reporting test/a.test.ts routes once again.
        const repairTask = (await runtime.store.listTasks()).find(
          (t) => t.type === CICD_REPAIR_TYPE,
        ) as TaskFile;
        await runtime.store.appendRecord(
          scriptMeta(1, "merge", { slug: repairTask.slug }),
          { ok: true },
        );

        const regressedRun = await runDevPipeline(
          runtime,
          2,
          { ...secondConcern, concernSeq: 10 },
          await runtime.store.listTasks(),
        );
        expect(regressedRun.ok).toBe(true);
        expect(regressedRun.outcome).toBe("temporary workaround");
        expect(fs.readFileSync(log, "utf8").trim().split("\n")).toHaveLength(4);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
    TEST_TIMEOUT_MS,
  );
}

function registerSiblingsPart3(): void {
  it(
    "preexistingWithLedger shields unrelated tasks from ledger-owned fast-gate reds while still checking the owning repair task",
    async () => {
      const root = makeTmp("factory-ledger-preexisting-");
      const goalDir = path.join(root, "goal");
      const recordsDir = path.join(root, "records");
      try {
        const store = createFolderStore(
          goalDir,
          undefined,
          TEST_TASK_TYPES,
          undefined,
          recordsDir,
        );
        await store.ensureLayout();

        const featTask = task("feat-a");
        const repairTask = task("cicd-repair-1", {
          type: CICD_REPAIR_TYPE,
          fixes: [cicdConcernOwnerId(1)],
        });
        await store.writeTask(featTask);
        await store.writeTask(repairTask);

        const records = [
          script(1, { step: "baseline", ok: true, base: "abc123", checks: [] }),
          rec(2, {
            slug: "dev-0",
            step: "implement",
            outcome: outcome({
              summary: "hit fast flake",
              cicdConcern: {
                kind: "failing",
                summary: "fast tests gate red",
              },
            }),
          }),
        ];

        const checkWithTs = (ts: string): CheckResult => ({
          name: "tests",
          ok: false,
          summary: "1 failing",
          output: `${ts} FAIL src/shared.test.ts`,
          fingerprint: `fp-${ts}`,
          details: { findingSource: "log" },
        });

        const baseSet = preexistingRed(recordedBaseGates(records));
        // Record the fast-gate failure in the ledger owned by cicd-repair-1.
        const toRoute = await evaluateTesterChecks(
          store,
          [checkWithTs("2026-12-06T06:00:01Z")],
          { iteration: 1, seq: 2 },
        );
        await commitGateLedgerRoutes(
          store,
          [
            {
              identities: toRoute.get("tests") ?? [],
              owner: { kind: "task", id: "cicd-repair-1" },
            },
          ],
          { seq: 2, iteration: 1 },
        );

        // Unrelated task feat-a sees it as pre-existing even with a newer timestamp!
        const featPreexisting = await preexistingWithLedger(
          store,
          records,
          baseSet,
          { base: recordedBaseGates(records), task: featTask },
        );
        expect(
          newGateFailures(
            [checkWithTs("2026-12-06T06:05:00Z")],
            featPreexisting,
          ),
        ).toEqual([]);

        // The owning repair task cicd-repair-1 MUST still be charged with fixing it!
        const repairPreexisting = await preexistingWithLedger(
          store,
          records,
          baseSet,
          { base: recordedBaseGates(records), task: repairTask },
        );
        expect(
          newGateFailures(
            [checkWithTs("2026-12-06T06:05:00Z")],
            repairPreexisting,
          ).map((c) => c.name),
        ).toEqual(["tests"]);

        // A genuinely new failure on feat-a still fails feat-a.
        const unrelatedRed: CheckResult = {
          name: "tests",
          ok: false,
          summary: "1 failing",
          output: "FAIL src/feat-a.test.ts",
          fingerprint: "fp-feat-a",
          details: { findingSource: "log" },
        };
        expect(
          newGateFailures([unrelatedRed], featPreexisting).map((c) => c.name),
        ).toEqual(["tests"]);

        const ledger = await readGateLedger(store);
        expect(ledger.entries[0]?.owner).toEqual({
          kind: "task",
          id: "cicd-repair-1",
        });
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
    TEST_TIMEOUT_MS,
  );
}
