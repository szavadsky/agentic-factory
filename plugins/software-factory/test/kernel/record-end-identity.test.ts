import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { logger } from "../../src/core/logger.js";
import { writeYamlAtomic } from "../../src/core/records/io.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { executeTaskAction } from "../../src/kernel/flow.js";
import { attemptStewardMerge } from "../../src/kernel/steward/merge.js";
import {
  createFolderStore,
  RECORD_IDENTITY_KEYS,
  sealRecord,
  unsealRecord,
} from "../../src/kernel/store.js";
import type {
  RecordEnd,
  RecordStart,
  RefMovePlan,
  StepRecord,
} from "../../src/kernel/types.js";
import { ensureTaskWorktree } from "../../src/kernel/worktree.js";
import { makeTmp } from "../helpers/tmp.js";
import { task } from "./helpers.js";
import {
  landIntegrationChange,
  scriptConflict,
  stewardAliases,
} from "./merge-conflict-steward-helpers.js";
import {
  cleanupFlowRepo,
  goalCheckout,
  makeRuntime,
  runTaskSteps,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

function startMeta(over: Partial<RecordStart> = {}): RecordStart {
  return {
    iteration: 1,
    slug: "alpha",
    step: "implement",
    round: 1,
    actor: "agent",
    architect: "main",
    alias: "implementer",
    taskHash: "hash-started",
    revision: 2,
    base: "base-sha",
    repo: "primary",
    checkoutWrites: ["src/a.ts"],
    outcomePath: "outcome/custom.yaml",
    ...over,
  };
}

function foreignIdentityGraft(): Record<string, unknown> {
  return {
    seq: 999,
    iteration: 99,
    slug: "foreign-slug",
    step: "commit",
    round: 9,
    actor: "script",
    startedAt: "1999-01-01T00:00:00.000Z",
    architect: "foreign-arch",
    alias: "foreign-alias",
    taskHash: "foreign-hash",
    revision: 88,
    base: "foreign-base",
    repo: "foreign-repo",
    checkoutWrites: ["foreign.ts"],
    outcomePath: "outcome/foreign.yaml",
  };
}

function readEndYaml(recordDir: string): Record<string, unknown> {
  return yaml.parse(
    fs.readFileSync(path.join(recordDir, "end.yaml"), "utf8"),
  ) as Record<string, unknown>;
}

function expectNoIdentityKeys(obj: Record<string, unknown>): void {
  for (const key of RECORD_IDENTITY_KEYS) {
    expect(Object.hasOwn(obj, key)).toBe(false);
  }
}

function expectUniqueSeqs(records: readonly StepRecord[]): void {
  const seqs = records.map((record) => record.seq);
  expect(new Set(seqs).size).toBe(seqs.length);
}

function lockGitIndex(worktree: string): void {
  const gitEntry = path.join(worktree, ".git");
  const gitDir = fs.statSync(gitEntry).isDirectory()
    ? gitEntry
    : path.resolve(
        worktree,
        fs
          .readFileSync(gitEntry, "utf8")
          .replace(/^gitdir:\s*/, "")
          .trim(),
      );
  fs.writeFileSync(path.join(gitDir, "index.lock"), "", "utf8");
}

describe("record identity boundaries", () => {
  let goalDir: string;

  beforeEach(() => {
    goalDir = makeTmp("factory-record-identity-");
  });

  afterEach(() => {
    removeTreeSync(goalDir);
  });

  it("strips every identity key on turn finish while keeping end-settled exclusions", async () => {
    const store = createFolderStore(goalDir, undefined, {});
    const startModel = { id: "start-model" };
    const endModel = { id: "end-model" };
    const startSession = {
      harness: "fake",
      id: "sess-start",
      cwd: "/tmp/a",
      model: startModel,
      lastRequestStartedAt: "2026-01-01T00:00:00.000Z",
      retentionTier: "short" as const,
      compacted: false,
    };
    const endSession = { ...startSession, id: "sess-end", compacted: true };
    const endMove: RefMovePlan = {
      repoRoot: "/tmp/repo",
      ref: "refs/heads/main",
      from: "aaa",
      to: "bbb",
    };

    const turn = await store.startRecord(
      startMeta({
        model: startModel,
        session: startSession,
        commit: "planned-commit",
        refMoves: [{ ...endMove, to: "planned" }],
      }),
    );
    const graftedEnd = {
      ...foreignIdentityGraft(),
      ok: true,
      model: endModel,
      session: endSession,
      commit: "settled-commit",
      refMoves: [endMove],
    } as unknown as RecordEnd;

    const finished = await turn.finish(graftedEnd);
    const rawEnd = readEndYaml(turn.dir);
    expectNoIdentityKeys(rawEnd);
    expect(rawEnd.model).toEqual(endModel);
    expect(rawEnd.session).toEqual(endSession);
    expect(rawEnd.commit).toBe("settled-commit");
    expect(rawEnd.refMoves).toEqual([endMove]);

    const [listed] = await store.listRecords();
    for (const record of [finished, listed!]) {
      expect(record.seq).toBe(turn.meta.seq);
      expect(record.iteration).toBe(1);
      expect(record.slug).toBe("alpha");
      expect(record.step).toBe("implement");
      expect(record.round).toBe(1);
      expect(record.actor).toBe("agent");
      expect(record.startedAt).toBe(turn.meta.startedAt);
      expect(record.architect).toBe("main");
      expect(record.alias).toBe("implementer");
      expect(record.taskHash).toBe("hash-started");
      expect(record.revision).toBe(2);
      expect(record.base).toBe("base-sha");
      expect(record.repo).toBe("primary");
      expect(record.checkoutWrites).toEqual(["src/a.ts"]);
      expect((record as unknown as RecordStart).outcomePath).toBe(
        "outcome/custom.yaml",
      );
      expect(record.model).toEqual(endModel);
      expect(record.session).toEqual(endSession);
      expect(record.commit).toBe("settled-commit");
      expect(record.refMoves).toEqual([endMove]);
    }
  });

  it("strips identity keys on script appendRecord, closeRecord and sealed record rewrite", async () => {
    const store = createFolderStore(goalDir, undefined, {});
    const script = await store.appendRecord(
      { iteration: 1, step: "commit", round: 1, actor: "script", slug: "beta" },
      { ...foreignIdentityGraft(), ok: true } as unknown as RecordEnd,
    );
    const scriptDir = store.records.dir(script);
    expectNoIdentityKeys(readEndYaml(scriptDir));
    expect(script.seq).toBe(1);
    expect(script.step).toBe("commit");

    const sealed = await store.startRecord(
      startMeta({ step: "checks", actor: "script", slug: "beta" }),
    );
    await sealed.finish({ ok: true });
    const rewritten = await sealed.finish({
      ...foreignIdentityGraft(),
      ok: false,
      commit: "rewritten-sha",
    } as unknown as RecordEnd);
    expectNoIdentityKeys(readEndYaml(sealed.dir));
    expect(fs.statSync(path.join(sealed.dir, "end.yaml")).mode & 0o777).toBe(
      0o444,
    );
    expect(rewritten.seq).toBe(sealed.meta.seq);
    expect(rewritten.step).toBe("checks");
    expect(rewritten.ok).toBe(false);
    expect(rewritten.commit).toBe("rewritten-sha");

    const open = await store.startRecord(
      startMeta({ step: "qa", actor: "agent", slug: "gamma" }),
    );
    await store.records.close(path.basename(open.dir), {
      ...foreignIdentityGraft(),
      ok: false,
    } as unknown as RecordEnd);
    expectNoIdentityKeys(readEndYaml(open.dir));

    const listed = await store.listRecords();
    expectUniqueSeqs(listed);
    expect(listed.map((record) => record.step)).toEqual([
      "commit",
      "checks",
      "qa",
    ]);
  });

  it("lets started.yaml win and logs one warning naming the record dir when end.yaml carries foreign identity", async () => {
    const store = createFolderStore(goalDir, undefined, {});
    const turn = await store.startRecord({
      iteration: 2,
      step: "plancheck",
      round: 1,
      actor: "agent",
    });
    await turn.finish({ ok: true, commit: "turn-commit" });

    await unsealRecord(turn.dir);
    await writeYamlAtomic(path.join(turn.dir, "end.yaml"), {
      ...foreignIdentityGraft(),
      commit: "turn-commit",
      endedAt: "2026-01-02T00:00:00.000Z",
    });
    await sealRecord(turn.dir);

    const warnSpy = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const [record] = await store.listRecords();
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0]?.[0] ?? "")).toContain(turn.dir);
      expect(record!.seq).toBe(turn.meta.seq);
      expect(record!.step).toBe("plancheck");
      expect(record!.actor).toBe("agent");
      expect(record!.startedAt).toBe(turn.meta.startedAt);
      expect(record!.slug).toBeUndefined();
      expect(record!.commit).toBe("turn-commit");
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe("forced commit failures keep settling turn end.yaml free of identity keys", () => {
  it("commitStep failure during an implement turn keeps unique seqs and clean end.yaml", async () => {
    const harness = new FakeHarness({ id: "fake" });
    harness.script(
      (req, ctx) => {
        fs.writeFileSync(path.join(req.cwd!, "work.txt"), "v1\n", "utf8");
        lockGitIndex(req.cwd!);
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "implemented before lock",
            changeSummary: "add work.txt",
          }),
        );
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step: "implement" }) },
    );

    const { repo, goal } = setupFlowRepo({ aliases: stewardAliases });
    try {
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const file = task("alpha", { scope: ["work.txt"] });
      await writeTask(runtime, file);
      await runTaskSteps(runtime, file, ["implement"]);

      const records = await runtime.store.listRecords();
      expectUniqueSeqs(records);
      const impl = records.find(
        (record) => record.step === "implement" && record.actor === "agent",
      );
      const commit = records.find(
        (record) => record.step === "commit" && record.actor === "script",
      );
      expect(impl).toBeDefined();
      expect(commit).toBeDefined();
      expect(impl!.ok).toBe(false);
      expect(impl!.cause?.kind).toBe("failed");
      expectNoIdentityKeys(readEndYaml(runtime.store.records.dir(impl!)));
      expectNoIdentityKeys(readEndYaml(runtime.store.records.dir(commit!)));
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("settleMergeTurn failure under a resolve turn keeps unique seqs and clean end.yaml", async () => {
    const harness = new FakeHarness({ id: "fake" });
    scriptConflict(harness);
    harness.script(
      (req, ctx) => {
        fs.writeFileSync(
          path.join(req.cwd!, "conflict.txt"),
          "resolved\n",
          "utf8",
        );
        lockGitIndex(req.cwd!);
        ctx.writeOutcome(outcome({ summary: "resolved before lock" }));
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step: "resolve" }) },
    );

    const { repo, goal } = setupFlowRepo({ aliases: stewardAliases });
    try {
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const file = task("alpha", { scope: ["conflict.txt"] });
      await writeTask(runtime, file);
      await ensureTaskWorktree(runtime, file);
      await runTaskSteps(runtime, file, ["implement", "review"]);
      landIntegrationChange(repo, goalCheckout(repo, goal));
      const mergeState = derive(
        await runtime.store.listTasks(),
        await runtime.store.listRecords(),
        runtime.configs.process.flows,
      ).tasks.alpha!;
      await executeTaskAction(
        runtime,
        file,
        { kind: "merge", slug: file.slug },
        1,
        mergeState,
      );
      await runTaskSteps(runtime, file, ["resolve"]);

      const records = await runtime.store.listRecords();
      expectUniqueSeqs(records);
      const resolve = records.find(
        (record) => record.step === "resolve" && record.actor === "agent",
      );
      const commit = records.find(
        (record) => record.step === "commit" && record.actor === "script",
      );
      expect(resolve).toBeDefined();
      expect(commit).toBeDefined();
      expect(resolve!.ok).toBe(false);
      expect(resolve!.cause?.kind).toBe("failed");
      expectNoIdentityKeys(readEndYaml(runtime.store.records.dir(resolve!)));
      expectNoIdentityKeys(readEndYaml(runtime.store.records.dir(commit!)));
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("settleMergeTurn failure under a steward merge keeps unique seqs and clean end.yaml", async () => {
    const harness = new FakeHarness({ id: "fake" });
    harness.script(
      (req, ctx) => {
        fs.writeFileSync(
          path.join(req.cwd!, "conflict.txt"),
          "steward-resolved\n",
          "utf8",
        );
        lockGitIndex(req.cwd!);
        ctx.writeOutcome(outcome({ summary: "steward resolved before lock" }));
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step: "steward" }) },
    );

    const { repo, goal } = setupFlowRepo({ aliases: stewardAliases });
    try {
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      landIntegrationChange(repo, goalCheckout(repo, goal));
      const file = task("alpha", { scope: ["conflict.txt"] });
      await writeTask(runtime, file);
      const ensured = await ensureTaskWorktree(runtime, file);
      repo.git(["reset", "--hard", "HEAD~1"], { cwd: ensured.path });
      fs.writeFileSync(
        path.join(ensured.path, "conflict.txt"),
        "task\n",
        "utf8",
      );
      repo.git(["add", "conflict.txt"], { cwd: ensured.path });
      repo.git(["commit", "-m", "task edit"], { cwd: ensured.path });

      const state = derive(
        await runtime.store.listTasks(),
        await runtime.store.listRecords(),
        runtime.configs.process.flows,
      );
      const attempt = await attemptStewardMerge(
        runtime,
        file,
        await runtime.store.listRecords(),
        1,
        state.tasks.alpha!,
        undefined,
        { slug: "alpha", kind: "conflict" },
      );
      expect(attempt.ok).toBe(false);

      const records = await runtime.store.listRecords();
      expectUniqueSeqs(records);
      const steward = records.find(
        (record) => record.step === "steward" && record.actor === "agent",
      );
      const commit = records.find(
        (record) => record.step === "commit" && record.actor === "script",
      );
      expect(steward).toBeDefined();
      expect(commit).toBeDefined();
      expect(steward!.ok).toBe(false);
      expect(steward!.cause?.kind).toBe("failed");
      expectNoIdentityKeys(readEndYaml(runtime.store.records.dir(steward!)));
      expectNoIdentityKeys(readEndYaml(runtime.store.records.dir(commit!)));
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});
