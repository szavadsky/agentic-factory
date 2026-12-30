import { afterEach, describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { logger } from "../../src/core/logger.js";
import { readYaml, writeYamlAtomic } from "../../src/core/records/io.js";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { stepRecordSchema } from "../../src/kernel/record-schema.js";
import { recoverLaunch } from "../../src/kernel/recovery.js";
import {
  type ArtifactWriter,
  createFolderStore,
} from "../../src/kernel/store.js";
import type { StepRecord } from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
import { createTmpRepo } from "../helpers/tmp-repo.js";
import {
  implAliases,
  startMeta,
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

describe("finish minimal end via store writers", () => {
  registerConcurrentSerializationTest();
  registerAppendAndCloseTest();
  registerDoubleFailureTest();
  registerDoubleFailureCauseTest();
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
      outcome({ summary: "beta delivered", ending: { ending: "integrate" } }),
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
                outcome: outcome({
                  summary: `${turn.meta.slug} ok`,
                  ending: { ending: "integrate" },
                }),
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

    // A previous launch's turn left unended; the next launch's recovery closes it.
    const badTurn = await runtime.store.startRecord({
      ...startMeta("bad"),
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

function registerDoubleFailureCauseTest(): void {
  it("rejects with fallback failure whose cause is the primary failure on double finish failure", async () => {
    const repo = createTmpRepo();
    dirs.push(repo.dir);
    repo.git(["branch", "factory/g"]);
    const runtime = makeTestEnv(repo.dir, {
      fake: new FakeHarness({ id: "fake" }),
      aliases: implAliases(),
    });
    runtime.paths.goalCheckout = path.join(tmpDir(), "goal-wt");
    await runtime.store.ensureLayout();

    const badTurn = await runtime.store.startRecord(startMeta("bad"));
    const endTmpPath = path.join(badTurn.dir, ".end.yaml.tmp.");

    const origWriteFile = fs.promises.writeFile.bind(fs.promises);
    let tmpWrites = 0;
    const writeSpy = spyOn(fs.promises, "writeFile").mockImplementation((async (
      file: Parameters<typeof fs.promises.writeFile>[0],
      data: Parameters<typeof fs.promises.writeFile>[1],
      options?: Parameters<typeof fs.promises.writeFile>[2],
    ) => {
      if (typeof file === "string" && file.startsWith(endTmpPath)) {
        tmpWrites += 1;
        throw new Error(
          tmpWrites === 1 ? "primary disk full" : "fallback permission denied",
        );
      }
      return origWriteFile(file, data, options);
    }) as typeof fs.promises.writeFile);
    const warnSpy = spyOn(logger, "warn").mockImplementation(() => {});
    let caught: unknown;
    try {
      try {
        await badTurn.finish({ stop: { kind: "done" }, ok: true });
      } catch (err) {
        caught = err;
      }
    } finally {
      writeSpy.mockRestore();
      warnSpy.mockRestore();
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain("fallback permission denied");
    const cause = (caught as { cause?: unknown }).cause;
    expect(cause).toBeInstanceOf(Error);
    expect((cause as Error).message).toContain("primary disk full");
    expect(fs.existsSync(path.join(badTurn.dir, "end.yaml"))).toBe(false);
  });
}

describe("records of earlier releases", () => {
  it("reads one that lists hosted subagents and a session directory", () => {
    const record = stepRecordSchema.parse({
      seq: 1,
      iteration: 1,
      step: "review",
      round: 1,
      actor: "agent",
      startedAt: "2026-12-01T00:00:00Z",
      endedAt: "2026-12-01T00:10:00Z",
      spawns: [{ name: "helper-1", kind: "helper" }],
      session: {
        harness: "agent-a",
        id: "s1",
        cwd: "/w",
        dir: "/gone",
        model: { id: "m" },
        lastRequestStartedAt: "2026-12-01T00:00:00Z",
        retentionTier: "short",
        compacted: false,
      },
    });
    expect(record.session).not.toHaveProperty("dir");
  });

  it("reads legacy records carrying retired goal-change fields", () => {
    const turn = stepRecordSchema.parse({
      seq: 2,
      iteration: 1,
      slug: "alpha",
      step: "implement",
      round: 1,
      actor: "agent",
      startedAt: "2026-12-01T00:00:00Z",
      endedAt: "2026-12-01T00:05:00Z",
      goalChanges: ["abc1234567 beta.txt"],
    });
    expect(turn.seq).toBe(2);

    const commit = stepRecordSchema.parse({
      seq: 3,
      iteration: 1,
      slug: "alpha",
      step: "commit",
      round: 1,
      actor: "script",
      startedAt: "2026-12-01T00:05:00Z",
      endedAt: "2026-12-01T00:05:01Z",
      lostGoalChanges: [
        {
          commit: "abc1234567890",
          prefix: "",
          kind: "base",
          goalPath: "beta.txt",
        },
      ],
      goalChangeEvidenceErrors: [
        {
          prefix: "",
          mergeCommit: "def1234567890",
          message: "missing tree object",
        },
      ],
    });
    expect(commit.seq).toBe(3);
  });
});
