import { afterEach, describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { logger } from "../../src/core/logger.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { commitStep } from "../../src/kernel/flow-commit.js";
import { runTaskGates } from "../../src/kernel/flow-gates.js";
import type { StepRun } from "../../src/kernel/flow-state.js";
import { settleAfterTurn } from "../../src/kernel/flow-turn.js";
import type { TaskFile } from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
import { createTmpRepo } from "../helpers/tmp-repo.js";
import {
  implAliases,
  unserializableEnd,
} from "./finish-minimal-end-helpers.js";
import { makeTestEnv, outcome } from "./test-env.js";

const dirs: string[] = [];

function tmpDir(prefix = "factory-finish-minimal-"): string {
  const dir = makeTmp(prefix);
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    removeTreeSync(dirs.pop()!);
  }
});

describe("finish minimal end via caller writers", () => {
  registerAgentFinalizeTest();
  registerScriptStartRecordCallersTest();
});

function registerAgentFinalizeTest(): void {
  it("closes agent turn as infra when settle throws or returns unserializable data, without parking in settleAfterTurn", async () => {
    const repo = createTmpRepo();
    dirs.push(repo.dir);
    const harness = new FakeHarness({ id: "fake" });
    harness.script((req, ctx) => {
      ctx.writeOutcome(
        outcome({
          summary: "agent delivered",
          ending: { ending: "integrate" },
        }),
      );
      return fakeTurnResult(req);
    });
    harness.script((req, ctx) => {
      ctx.writeOutcome(
        outcome({
          summary: "agent delivered 2",
          ending: { ending: "integrate" },
        }),
      );
      return fakeTurnResult(req);
    });
    harness.script((req, ctx) => {
      ctx.writeOutcome(
        outcome({
          summary: "agent delivered 3",
          ending: { ending: "integrate" },
        }),
      );
      return fakeTurnResult(req);
    });
    const runtime = makeTestEnv(repo.dir, {
      fake: harness,
      aliases: implAliases(),
    });
    await runtime.store.ensureLayout();
    const promptDir = path.join(repo.dir, "prompts");
    const implementerPrompt = path.join(
      promptDir,
      "top",
      "initial",
      "implementer.md",
    );
    fs.mkdirSync(path.dirname(implementerPrompt), { recursive: true });
    fs.writeFileSync(implementerPrompt, "Do work", "utf8");
    runtime.configs.process.promptsDir = promptDir;
    const { loadPrompts } = await import("../../src/kernel/prompts.js");
    runtime.prompts = loadPrompts(runtime.configs.process, repo.dir, {});

    const warnSpy = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      // Case A: settle returns unserializable data -> finish minimal infra end, outcome undefined
      const resA = await runAgentTurn(runtime, {
        target: {
          alias: "implementer",
          model: { id: "fake-model" },
          prompt: "implementer",
          harness,
          tiers: [{ model: { id: "fake-model" }, harness }],
          tierOffset: 0,
        },
        cwd: repo.dir,
        meta: { iteration: 1, slug: "t1", step: "implement", round: 1 },
        vars: {},
        expectation: "any",
        settle: async () => unserializableEnd(false),
      });
      expect(resA.record.stop?.kind).toBe("infra");
      expect(resA.outcome).toBeUndefined();
      expect(resA.record.endedAt).toBeDefined();

      // Case B: settle throws -> finalizeTurn closes started with finishWithInfraError
      const resB = await runAgentTurn(runtime, {
        target: {
          alias: "implementer",
          model: { id: "fake-model" },
          prompt: "implementer",
          harness,
          tiers: [{ model: { id: "fake-model" }, harness }],
          tierOffset: 0,
        },
        cwd: repo.dir,
        meta: { iteration: 1, slug: "t2", step: "implement", round: 1 },
        vars: {},
        expectation: "any",
        settle: async () => {
          throw new Error("settle exploded");
        },
      });
      expect(resB.record.stop?.kind).toBe("infra");
      if (resB.record.stop?.kind === "infra") {
        expect(resB.record.stop.details).toContain("settle exploded");
      }
      expect(resB.outcome).toBeUndefined();
      expect(resB.record.endedAt).toBeDefined();

      // Case C: a status refresh failure does not fail the turn
      const origWriteFileC = fs.promises.writeFile.bind(fs.promises);
      let statusTmpWrites = 0;
      const writeSpyC = spyOn(fs.promises, "writeFile").mockImplementation(
        (async (
          file: Parameters<typeof fs.promises.writeFile>[0],
          data: Parameters<typeof fs.promises.writeFile>[1],
          options?: Parameters<typeof fs.promises.writeFile>[2],
        ) => {
          if (typeof file === "string" && file.includes("status.json.tmp")) {
            statusTmpWrites += 1;
            if (statusTmpWrites === 2) {
              throw new Error("status disk full");
            }
          }
          return origWriteFileC(file, data, options);
        }) as typeof fs.promises.writeFile,
      );
      try {
        const resC = await runAgentTurn(runtime, {
          target: {
            alias: "implementer",
            model: { id: "fake-model" },
            prompt: "implementer",
            harness,
            tiers: [{ model: { id: "fake-model" }, harness }],
            tierOffset: 0,
          },
          cwd: repo.dir,
          meta: { iteration: 1, slug: "t3", step: "implement", round: 1 },
          vars: {},
          expectation: "any",
        });
        expect(resC.record.stop?.kind).not.toBe("infra");
        expect(resC.record.stop?.kind).toBe("done");
        expect(resC.outcome).toBeDefined();
        expect(resC.record.endedAt).toBeDefined();

        const listedC = await runtime.store.listRecords();
        const recC = listedC.find((r) => r.slug === "t3")!;
        expect(recC.endedAt).toBe(resC.record.endedAt);

        const caseCMessages = warnSpy.mock.calls.map((c) => String(c[0] ?? ""));
        expect(
          caseCMessages.some((m) => m.includes("status refresh failed")),
        ).toBe(true);
        expect(caseCMessages.some((m) => m.includes("status disk full"))).toBe(
          true,
        );
      } finally {
        writeSpyC.mockRestore();
      }

      // settleAfterTurn does NOT park a minimal infra end record (ok: false + stop.kind: "infra")
      const run = {
        runtime,
        task: { slug: "t2", revision: 1, epic: "main" },
        state: { round: 1 },
        iteration: 1,
        ensured: { path: repo.dir },
        tracked: { timedOut: () => false },
        startHead: repo.git(["rev-parse", "HEAD"]).stdout,
        breach: undefined,
        pendingResolve: null,
      } as unknown as StepRun;
      const settled = await settleAfterTurn(run, {
        record: resB.record,
        outcome: undefined,
        text: "",
      });
      expect(settled).toBeUndefined();
    } finally {
      warnSpy.mockRestore();
    }
  });
}

function registerScriptStartRecordCallersTest(): void {
  it("closes script startRecord callers when post-start work throws (commitStep and runTaskGates)", async () => {
    const repo = createTmpRepo();
    dirs.push(repo.dir);
    repo.git(["branch", "factory/g"]);
    const runtime = makeTestEnv(repo.dir, {
      fake: new FakeHarness({ id: "fake" }),
      aliases: implAliases(),
    });
    runtime.paths.goalCheckout = path.join(tmpDir(), "goal-wt");
    await runtime.store.ensureLayout();

    // commitStep: broken worktree triggers git failure inside try, ending the commit record.
    const missingDir = path.join(repo.dir, "missing-wt");
    const commitRes = await commitStep(
      runtime,
      { iteration: 1, slug: "c1", round: 1 },
      missingDir,
      "msg",
    );
    expect(commitRes.ok).toBe(false);

    // runTaskGates: force runGates / gate command to throw inside try via missing gate cwd or bad config.
    const task = {
      slug: "g1",
      title: "Gate task",
      kind: "development",
      flow: "implement-review",
      deps: [],
      scope: [],
      revision: 1,
      body: "",
    } as unknown as TaskFile;
    // Inject a throwing getter on configs.repo.gates to simulate an unexpected throw after startChecks.
    Object.defineProperty(runtime.configs.repo, "gates", {
      configurable: true,
      get() {
        throw new Error("gates config exploded");
      },
    });
    await expect(
      runTaskGates(
        runtime,
        task,
        { iteration: 1, slug: "g1", round: 1 },
        repo.dir,
        new Set(),
        [],
      ),
    ).rejects.toThrow("gates config exploded");

    const listed = await runtime.store.listRecords();
    const commitRec = listed.find(
      (r) => r.slug === "c1" && r.step === "commit",
    )!;
    const gateRec = listed.find((r) => r.slug === "g1" && r.step === "checks")!;
    expect(commitRec.endedAt).toBeDefined();
    expect(commitRec.ok).toBe(false);
    expect(gateRec.endedAt).toBeDefined();
    expect(gateRec.stop?.kind).toBe("infra");
    if (gateRec.stop?.kind === "infra") {
      expect(gateRec.stop.details).toContain("gates config exploded");
    }
  });
}
