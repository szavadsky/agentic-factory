import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { hostOs } from "../../src/core/os/index.js";
import { CICD_REPAIR_TYPE } from "../../src/kernel/cicd-repair-types.js";
import { readSkips } from "../../src/kernel/cicd-skip.js";
import { recoverCicdConcern } from "../../src/kernel/dev-cicd-flaky.js";
import { runDeclaredTestsGate } from "../../src/kernel/dev-cicd-ledger.js";
import { taskWorktreePath } from "../../src/kernel/worktree/names.js";
import {
  cleanupFallbackRepos,
  concern,
  readLines,
  runDeadlineScenario,
  setup,
} from "./dev-cicd-concern-flaky-fallback-helpers.js";
afterEach(() => {
  cleanupFallbackRepos();
});

describe("dev CI/CD concern infrastructure classification", () => {
  it("classifies a test-slot refusal as advisory infrastructure, not a red test", async () => {
    const { runtime, res, runnerLog, summary } = await runDeadlineScenario({
      kind: "failing",
      sleepMs: 0,
      runnerExit: 126,
      runnerStderr: ["tests gate: test slot wait exceeded: holder pid 42"],
      summary: "pkg/test/a.test.ts fails",
    });

    expect(res.ok).toBe(true);
    expect(res.outcome).toBe("cannot close");
    expect(res.record.cicdPipeline?.couldNotStart).toBe(true);
    expect(summary).toContain("test slot wait exceeded: holder pid 42");
    expect(summary).toContain("could not run");
    expect(summary).not.toContain("skipping");
    expect(summary).not.toContain("also red");
    expect(readLines(runnerLog)).toHaveLength(1);
    expect(readSkips(runtime.store.goalDir)).toEqual([]);
    const tasks = await runtime.store.listTasks();
    expect(tasks.filter((t) => t.type === CICD_REPAIR_TYPE)).toHaveLength(0);
  }, 60_000);

  it("classifies a launch failure as advisory infrastructure without retrying as red", async () => {
    const { runtime, res, runnerLog, summary } = await runDeadlineScenario({
      kind: "flaky",
      sleepMs: 0,
      runnerExit: 127,
      runnerStderr: ["command not found: turbo"],
      summary: "pkg/test/a.test.ts flakes",
    });

    expect(res.ok).toBe(true);
    expect(res.outcome).toBe("cannot close");
    expect(res.record.cicdPipeline?.couldNotStart).toBe(true);
    expect(summary).toContain("could not run");
    expect(summary).toContain("exit 127");
    expect(summary).toContain("also red: command not found: turbo");
    expect(summary).not.toContain("skipping");
    expect(readLines(runnerLog)).toHaveLength(1);
    expect(readSkips(runtime.store.goalDir)).toEqual([]);
    const tasks = await runtime.store.listTasks();
    expect(tasks.filter((t) => t.type === CICD_REPAIR_TYPE)).toHaveLength(0);
  }, 60_000);

  it("surfaces sweep settlement after the slow threshold as infrastructure, with the actual red separately", async () => {
    const { runtime, runnerLog } = await setup({
      runnerExit: 126,
      runnerSleepMs: 3_150,
      runnerStderr: [
        "actual test red: pkg/test/a.test.ts > boom",
        "tests gate: sweep settlement unresolved: seam cleanup unresolved for seam s",
      ],
    });
    const gate = runtime.configs.repo.gates.find((g) => g.id === "tests")!;
    gate.timeoutSec = 3;

    const recovered = await recoverCicdConcern(
      runtime,
      {
        concernSeq: 1,
        slug: "dev-1",
        step: "implement",
        kind: "too-slow",
        summary: "pkg/test/a.test.ts is slow",
      },
      taskWorktreePath(runtime, "dev-1"),
      10,
      { iteration: 1 },
    );
    expect("error" in recovered).toBe(true);
    if ("error" in recovered) {
      expect(recovered.couldNotStart).toBe(true);
      expect(recovered.error).toContain(
        "sweep settlement unresolved: seam cleanup unresolved for seam s",
      );
      expect(recovered.error).toContain(
        "also red: actual test red: pkg/test/a.test.ts > boom",
      );
    }
    expect(readLines(runnerLog)).toHaveLength(1);
  }, 60_000);

  it.skipIf(process.platform === "win32")(
    "classifies an unverified termination after the slow threshold as infrastructure",
    async () => {
      const { runtime, runnerLog } = await setup({
        runnerExit: 0,
        runnerSleepMs: 30_000,
        runnerIgnoreSigterm: true,
      });
      const gate = runtime.configs.repo.gates.find((g) => g.id === "tests")!;
      gate.timeoutSec = 3;

      const recovered = await recoverCicdConcern(
        runtime,
        {
          concernSeq: 1,
          slug: "dev-1",
          step: "implement",
          kind: "too-slow",
          summary: "pkg/test/a.test.ts is slow",
        },
        taskWorktreePath(runtime, "dev-1"),
        10,
        { iteration: 1 },
      );
      expect("error" in recovered).toBe(true);
      if ("error" in recovered) {
        expect(recovered.couldNotStart).toBe(true);
        expect(recovered.error).toContain("unverified");
        expect(recovered.error).not.toContain("exceeded suite bound");
      }
      expect(readLines(runnerLog)).toHaveLength(1);

      await Bun.sleep(2_000);
    },
    60_000,
  );

  it("keeps a settled actual red as a temporary workaround with a skip and a repair task", async () => {
    const { runtime, res, summary } = await runDeadlineScenario({
      kind: "failing",
      sleepMs: 0,
      runnerExit: 1,
      runnerStderr: ["actual test red: pkg/test/a.test.ts > boom"],
      summary: "pkg/test/a.test.ts fails",
    });

    expect(res.outcome).toBe("temporary workaround");
    expect(summary).toContain("still red");
    expect(readSkips(runtime.store.goalDir)).toHaveLength(1);
    const tasks = await runtime.store.listTasks();
    expect(tasks.filter((t) => t.type === CICD_REPAIR_TYPE)).toHaveLength(1);
  }, 60_000);
});

describe("runDeclaredTestsGate infra cause append", () => {
  const runDirect = (runtime: Parameters<typeof runDeclaredTestsGate>[0]) =>
    runDeclaredTestsGate(
      runtime,
      concern("dev-1", "pkg/test/a.test.ts flakes"),
      taskWorktreePath(runtime, "dev-1"),
      60_000,
      "tests",
      { iteration: 1 },
    );

  it("appends details.cause to the advisory error when the summary lacks it", async () => {
    const { runtime } = await setup({
      gateExit: 127,
      gateStderr: "turbo: command not found",
    });
    const res = await runDirect(runtime);

    expect("error" in res).toBe(true);
    if ("error" in res) {
      expect(res.couldNotStart).toBe(true);
      expect(res.error).toBe(
        'tests gate "tests" could not run: exit 127; turbo: command not found',
      );
    }
  }, 60_000);

  it("does not duplicate a cause the summary already includes", async () => {
    const { runtime } = await setup({ gateExit: 127, gateStderr: "" });
    const res = await runDirect(runtime);

    expect("error" in res).toBe(true);
    if ("error" in res) {
      expect(res.couldNotStart).toBe(true);
      expect(res.error).toBe('tests gate "tests" could not run: exit 127');
    }
  }, 60_000);

  it("appends the unresolved cleanup cause ahead of the start cause", async () => {
    const { runtime } = await setup({
      gateExit: 127,
      gateStderr: "turbo: command not found",
    });
    const spy = spyOn(hostOs(), "processes").mockReturnValue(undefined);
    try {
      const res = await runDirect(runtime);

      expect("error" in res).toBe(true);
      if ("error" in res) {
        expect(res.couldNotStart).toBe(true);
        expect(res.error).toContain("seam cleanup unresolved");
        expect(res.error).not.toContain("turbo: command not found");
      }
    } finally {
      spy.mockRestore();
    }
  }, 60_000);
});
