import { afterEach, describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { logger } from "../../src/core/logger.js";
import { readYaml, writeYamlAtomic } from "../../src/core/records/io.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { commitStep } from "../../src/kernel/flow-commit.js";
import { runTaskGates } from "../../src/kernel/flow-gates.js";
import { settleAfterTurn } from "../../src/kernel/flow-turn.js";
import type { StepRun } from "../../src/kernel/flow-state.js";
import { stepRecordSchema } from "../../src/kernel/record-schema.js";
import { recoverLaunch } from "../../src/kernel/recovery.js";
import { isRecoveryCrash } from "../../src/kernel/recovery-seal.js";
import {
  type ArtifactWriter,
  createFolderStore,
} from "../../src/kernel/store.js";
import type {
  RecordEnd,
  RecordStart,
  StepRecord,
  TaskFile,
} from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
import { createTmpRepo } from "../helpers/tmp-repo.js";
import { deadOwner } from "./dead-owner.js";
import { makeTestEnv, outcome } from "./test-env.js";

const dirs: string[] = [];

function tmpDir(prefix = "factory-finish-minimal-"): string {
  const dir = makeTmp(prefix);
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    fs.rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

function startMeta(slug: string, step = "implement"): RecordStart {
  return {
    iteration: 1,
    slug,
    step,
    round: 1,
    actor: "agent",
    alias: "implementer",
    model: { id: "fake" },
  };
}

function implAliases() {
  return {
    implementer: {
      harness: "fake",
      model: "fake-model",
      prompt: "implementer",
    },
  };
}

function unserializableEnd(withOutcome = false): RecordEnd {
  const exploding = {
    toJSON() {
      throw new Error("forced serialization failure");
    },
  };
  return {
    stop: { kind: "done" },
    ...(withOutcome
      ? {
          outcome: {
            status: "done",
            summary: "delivered",
            concerns: [],
            forward: [],
            bad: exploding,
          } as unknown as RecordEnd["outcome"],
        }
      : {
          checks: [
            {
              name: "gate",
              ok: true,
              summary: "ok",
              output: "",
              fingerprint: "fp",
              details: exploding,
            },
          ],
        }),
  };
}

describe("finish minimal end across concurrent turns and sibling paths", () => {
  registerConcurrentSerializationTest();
  registerAppendAndCloseTest();
  registerDoubleFailureTest();
  registerAgentFinalizeTest();
  registerScriptStartRecordCallersTest();
});

function registerConcurrentSerializationTest(): void {
  it("writes an infra end on serialization throw while N concurrent siblings end and persist normally", async () => {
    const goalDir = tmpDir();
    let commits = 0;
    const writer: ArtifactWriter = {
      prepare: async () => {},
      commit: async () => {
        commits += 1;
        return `sha-${commits}`;
      },
    };
    const store = createFolderStore(goalDir, undefined, {}, writer);
    await store.ensureLayout();
    const commitsBeforeFinish = commits;

    const turns = await Promise.all(
      ["alpha", "beta", "gamma", "delta", "epsilon"].map((slug) =>
        store.startRecord(startMeta(slug)),
      ),
    );
    const badTurn = turns[1]!;
    // Simulate a delivered outcome written on disk before finish runs.
    await writeYamlAtomic(
      badTurn.outcomePath,
      outcome({ summary: "beta delivered" }),
    );

    const warnSpy = spyOn(logger, "warn").mockImplementation(() => {});
    let results: StepRecord[];
    try {
      results = await Promise.all(
        turns.map((turn, index) =>
          index === 1
            ? turn.finish(unserializableEnd(false))
            : turn.finish({
                stop: { kind: "done" },
                ok: true,
                outcome: outcome({ summary: `${turn.meta.slug} ok` }),
              }),
        ),
      );
    } finally {
      warnSpy.mockRestore();
    }

    expect(results).toHaveLength(5);
    const badResult = results[1]!;
    expect(badResult.stop?.kind).toBe("infra");
    if (badResult.stop?.kind === "infra") {
      expect(badResult.stop.cause).toBe("crash");
      expect(badResult.stop.details).toBeTruthy();
    }
    expect(badResult.ok).toBe(false);
    expect(badResult.cause?.kind).toBe("infra");
    expect(badResult.endedAt).toBeDefined();
    expect(isRecoveryCrash(badResult)).toBe(false);

    // end.yaml exists, parses cleanly, validates against stepRecordSchema, and both files are sealed.
    const endYaml = await readYaml<Record<string, unknown>>(
      path.join(badTurn.dir, "end.yaml"),
    );
    expect(endYaml.endedAt).toBe(badResult.endedAt);
    expect(stepRecordSchema.safeParse(badResult).success).toBe(true);
    expect(fs.statSync(path.join(badTurn.dir, "end.yaml")).mode & 0o777).toBe(
      0o444,
    );
    expect(fs.statSync(badTurn.outcomePath).mode & 0o777).toBe(0o444);
    expect(
      fs.statSync(path.join(badTurn.dir, "started.yaml")).mode & 0o777,
    ).toBe(0o444);

    // Every turn persisted (5 startRecords + 5 finishes).
    expect(commits - commitsBeforeFinish).toBe(10);

    // Both outcome serialization throw and checks/end serialization throw fall back to minimal infra end.
    const outcomeBadTurn = await store.startRecord(startMeta("omega"));
    const outcomeWarnSpy = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const outcomeBadResult = await outcomeBadTurn.finish(
        unserializableEnd(true),
      );
      expect(outcomeBadResult.stop?.kind).toBe("infra");
      expect(outcomeBadResult.ok).toBe(false);
      expect(outcomeBadResult.cause?.kind).toBe("infra");
      expect(fs.existsSync(path.join(outcomeBadTurn.dir, "end.yaml"))).toBe(
        true,
      );
    } finally {
      outcomeWarnSpy.mockRestore();
    }

    const listed = await store.listRecords();
    expect(listed).toHaveLength(6);
    for (const rec of listed) {
      expect(rec.endedAt).toBeDefined();
      if (rec.slug === "beta") {
        expect(rec.stop?.kind).toBe("infra");
        expect(rec.outcome?.summary).toBe("beta delivered");
      } else if (rec.slug === "omega") {
        expect(rec.stop?.kind).toBe("infra");
        expect(rec.outcome).toBeUndefined();
      } else {
        expect(rec.stop).toEqual({ kind: "done" });
        expect(rec.ok).toBe(true);
        expect(rec.outcome?.summary).toBe(`${rec.slug} ok`);
      }
    }
  });
}

function registerAppendAndCloseTest(): void {
  it("writes a minimal infra end on appendRecord and records.close serialization throws", async () => {
    const goalDir = tmpDir();
    let commits = 0;
    const writer: ArtifactWriter = {
      prepare: async () => {},
      commit: async () => {
        commits += 1;
        return `sha-${commits}`;
      },
    };
    const store = createFolderStore(goalDir, undefined, {}, writer);
    await store.ensureLayout();

    const warnSpy = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const appended = await store.appendRecord(
        { iteration: 1, slug: "s1", step: "checks", round: 1, actor: "script" },
        unserializableEnd(false),
      );
      expect(appended.stop?.kind).toBe("infra");
      expect(appended.ok).toBe(false);
      expect(appended.cause?.kind).toBe("infra");
      expect(appended.endedAt).toBeDefined();

      const open = await store.startRecord(startMeta("s2", "ingest"));
      const beforeCloseCommits = commits;
      await store.records.close(
        path.basename(open.dir),
        unserializableEnd(true),
      );
      expect(commits).toBe(beforeCloseCommits + 1);
      expect(fs.existsSync(path.join(open.dir, "end.yaml"))).toBe(true);
      expect(fs.statSync(path.join(open.dir, "end.yaml")).mode & 0o777).toBe(
        0o444,
      );
    } finally {
      warnSpy.mockRestore();
    }

    const listed = await store.listRecords();
    expect(listed).toHaveLength(2);
    for (const rec of listed) {
      expect(rec.endedAt).toBeDefined();
      expect(rec.stop?.kind).toBe("infra");
      expect(rec.ok).toBe(false);
      expect(rec.cause?.kind).toBe("infra");
    }
  });
}

function registerDoubleFailureTest(): void {
  it("logs loudly on double finish failure while leaving siblings unaffected and next recovery closes it", async () => {
    const repo = createTmpRepo();
    dirs.push(repo.dir);
    repo.git(["branch", "factory/g"]);
    const runtime = makeTestEnv(repo.dir, {
      fake: new FakeHarness({ id: "fake" }),
      aliases: implAliases(),
    });
    runtime.paths.goalCheckout = path.join(tmpDir(), "goal-wt");
    await runtime.store.ensureLayout();

    // A previous launch turn: dead owner, so the next launch recovery closes it.
    const badTurn = await runtime.store.startRecord({
      ...startMeta("bad"),
      owner: deadOwner(),
    });
    const goodTurn = await runtime.store.startRecord(startMeta("good"));

    const origWriteFile = fs.promises.writeFile.bind(fs.promises);
    const writeSpy = spyOn(fs.promises, "writeFile").mockImplementation((async (
      file: Parameters<typeof fs.promises.writeFile>[0],
      data: Parameters<typeof fs.promises.writeFile>[1],
      options?: Parameters<typeof fs.promises.writeFile>[2],
    ) => {
      if (typeof file === "string" && file.startsWith(badTurn.dir)) {
        throw new Error("disk full on badTurn");
      }
      return origWriteFile(file, data, options);
    }) as typeof fs.promises.writeFile);
    const warnSpy = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const settled = await Promise.allSettled([
        badTurn.finish({ stop: { kind: "done" }, ok: true }),
        goodTurn.finish({ stop: { kind: "done" }, ok: true }),
      ]);
      expect(settled[0]!.status).toBe("rejected");
      expect(settled[1]!.status).toBe("fulfilled");
      expect(fs.existsSync(path.join(badTurn.dir, "end.yaml"))).toBe(false);
      expect(fs.existsSync(path.join(goodTurn.dir, "end.yaml"))).toBe(true);
      const messages = warnSpy.mock.calls.map((c) => String(c[0] ?? ""));
      expect(
        messages.some(
          (m) =>
            m.includes(badTurn.dir) &&
            m.includes("minimal infra end write also failed") &&
            m.includes("disk full on badTurn"),
        ),
      ).toBe(true);
    } finally {
      writeSpy.mockRestore();
      warnSpy.mockRestore();
    }

    // Next launch's recovery closes the unended record cleanly.
    const warnRecover = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const closed = await recoverLaunch(runtime);
      expect(closed).toBe(1);
    } finally {
      warnRecover.mockRestore();
    }
    const records = await runtime.store.listRecords();
    const recovered = records.find((r) => r.slug === "bad")!;
    expect(recovered.endedAt).toBeDefined();
    expect(recovered.stop).toEqual({ kind: "infra", cause: "crash" });
  });
}

function registerAgentFinalizeTest(): void {
  it("closes agent turn as infra when settle throws or returns unserializable data, without parking in settleAfterTurn", async () => {
    const repo = createTmpRepo();
    dirs.push(repo.dir);
    const harness = new FakeHarness({ id: "fake" });
    harness.script((req, ctx) => {
      ctx.writeOutcome(outcome({ summary: "agent delivered" }));
      return fakeTurnResult(req);
    });
    harness.script((req, ctx) => {
      ctx.writeOutcome(outcome({ summary: "agent delivered 2" }));
      return fakeTurnResult(req);
    });
    harness.script((req, ctx) => {
      ctx.writeOutcome(outcome({ summary: "agent delivered 3" }));
      return fakeTurnResult(req);
    });
    const runtime = makeTestEnv(repo.dir, {
      fake: harness,
      aliases: implAliases(),
    });
    await runtime.store.ensureLayout();
    const promptDir = path.join(repo.dir, "prompts");
    fs.mkdirSync(promptDir, { recursive: true });
    fs.writeFileSync(path.join(promptDir, "implementer.md"), "Do work", "utf8");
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
