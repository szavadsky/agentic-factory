import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  ARCHIVE_TURN_BASELINE_CACHED_INPUT,
  type ArchiveReport,
  archiveReportRel,
  archiveTerminalTasks,
  archiveTurnBudget,
  previousArchitectTurn,
} from "../../src/kernel/context-archive.js";
import {
  prepareBoundary,
  writeDigest,
  writePack,
} from "../../src/kernel/boundary-stage.js";
import { createFolderStore } from "../../src/kernel/store.js";
import type {
  ArtifactStore,
  RecordEnd,
  RecordStart,
} from "../../src/kernel/types.js";
import { makeTmp, removeTree } from "../helpers/tmp.js";
import { usage } from "../helpers/usage.js";
import { cleanupFlowRepo, makeRuntime, setupFlowRepo } from "./s2-helpers.js";

const BASELINE = ARCHIVE_TURN_BASELINE_CACHED_INPUT;

function architectStart(over: Partial<RecordStart> = {}): RecordStart {
  return {
    iteration: 1,
    step: "architect",
    round: 1,
    actor: "agent",
    alias: "architect",
    model: { id: "fake-architect" },
    ...over,
  };
}

/** The persisted boundary report, read straight from the report file. */
async function readPersistedReport(
  store: ArtifactStore,
  iteration: number,
): Promise<ArchiveReport | null> {
  const text = await store.readFile(archiveReportRel(iteration));
  if (text === null) return null;
  return JSON.parse(text) as ArchiveReport;
}

describe("archive budget report", () => {
  it("rejects an over-envelope re-plan turn and accepts an in-envelope one", async () => {
    const root = makeTmp("factory-archive-budget-");
    try {
      const store = createFolderStore(path.join(root, "goal"), undefined, {});
      await store.ensureLayout();
      const over = await store.appendRecord(architectStart(), {
        usage: usage({ cacheRead: BASELINE + 1 }),
      });
      const under = await store.appendRecord(architectStart({ iteration: 2 }), {
        usage: usage({ cacheRead: BASELINE - 1 }),
      });
      const records = await store.listRecords();
      // Each boundary measures the latest turn strictly before it.
      expect(archiveTurnBudget(records, 2)).toMatchObject({
        status: "reject",
        cachedInputTokens: BASELINE + 1,
        baselineCachedInputTokens: BASELINE,
        iteration: 1,
        seq: over.seq,
      });
      expect(archiveTurnBudget(records, 3)).toMatchObject({
        status: "accept",
        cachedInputTokens: BASELINE - 1,
        iteration: 2,
        seq: under.seq,
      });
      // Exactly on the baseline is in envelope.
      const edge = await store.appendRecord(architectStart({ iteration: 3 }), {
        usage: usage({ cacheRead: BASELINE }),
      });
      expect(archiveTurnBudget(await store.listRecords(), 4)).toMatchObject({
        status: "accept",
        cachedInputTokens: BASELINE,
        iteration: 3,
        seq: edge.seq,
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("records no baseline turn without a usable previous architect turn", async () => {
    const root = makeTmp("factory-archive-budget-none-");
    try {
      const store = createFolderStore(path.join(root, "goal"), undefined, {});
      await store.ensureLayout();
      // First launch: no architect turn at all.
      expect(archiveTurnBudget(await store.listRecords(), 1)).toMatchObject({
        status: "no-baseline-turn",
        cachedInputTokens: null,
        iteration: null,
        seq: null,
        detail: "no baseline turn",
      });
      // An in-flight turn has no settled usage; a subarchitect reads its own
      // pack; neither is the goal re-plan turn.
      await store.startRecord(architectStart());
      await store.appendRecord(
        architectStart({ step: "subarchitect", architect: "epic-a" }),
        { usage: usage({ cacheRead: BASELINE + 1_000_000 }) },
      );
      expect(archiveTurnBudget(await store.listRecords(), 2)).toMatchObject({
        status: "no-baseline-turn",
        detail: "no baseline turn",
      });
      // Unreported counters are skipped, not measured: as if the turn never ran.
      await store.appendRecord(architectStart({ iteration: 1, round: 2 }), {
        usage: usage({ tokensReported: false }),
      });
      expect(archiveTurnBudget(await store.listRecords(), 2)).toMatchObject({
        status: "no-baseline-turn",
        cachedInputTokens: null,
        iteration: null,
        seq: null,
        detail: "no baseline turn",
      });
      // A missing usage block is likewise skipped.
      const noUsage: RecordEnd = {};
      await store.appendRecord(
        architectStart({ iteration: 1, round: 3 }),
        noUsage,
      );
      expect(archiveTurnBudget(await store.listRecords(), 2)).toMatchObject({
        status: "no-baseline-turn",
        cachedInputTokens: null,
        iteration: null,
        seq: null,
        detail: "no baseline turn",
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("skips a crashed or killed zero-usage record and measures the earlier turn", async () => {
    for (const cause of ["crash", "killed"] as const) {
      const root = makeTmp(`factory-archive-budget-${cause}-`);
      try {
        const store = createFolderStore(path.join(root, "goal"), undefined, {});
        await store.ensureLayout();
        const earlier = await store.appendRecord(architectStart(), {
          usage: usage({ cacheRead: 1_000 }),
          packBytes: 111,
        });
        // The latest architect record stopped with zero usage (e.g. exit 130): skipped.
        await store.appendRecord(architectStart({ iteration: 2 }), {
          stop: { kind: "infra", cause },
          usage: usage(),
          packBytes: 222,
        });
        const records = await store.listRecords();
        expect(previousArchitectTurn(records, 3)?.seq).toBe(earlier.seq);
        expect(archiveTurnBudget(records, 3)).toMatchObject({
          status: "accept",
          cachedInputTokens: 1_000,
          iteration: 1,
          seq: earlier.seq,
        });
        // The pack fallback reads the measured turn, not the stopped one.
        const report = await archiveTerminalTasks(store, 3);
        expect(report.turnBudget).toMatchObject({
          status: "accept",
          cachedInputTokens: 1_000,
          iteration: 1,
          seq: earlier.seq,
        });
        expect(report.packBytes).toBe(111);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
      // Only stopped records: no usable turn to measure.
      const crashed = makeTmp(`factory-archive-budget-${cause}-only-`);
      try {
        const crashedStore = createFolderStore(
          path.join(crashed, "goal"),
          undefined,
          {},
        );
        await crashedStore.ensureLayout();
        await crashedStore.appendRecord(architectStart(), {
          stop: { kind: "infra", cause },
          usage: usage({ cacheRead: 5_000 }),
          packBytes: 222,
        });
        await crashedStore.appendRecord(architectStart({ iteration: 2 }), {
          stop: { kind: "infra", cause },
          usage: usage({ tokensReported: false }),
        });
        await crashedStore.appendRecord(architectStart({ iteration: 3 }), {
          stop: { kind: "infra", cause },
          usage: usage(),
        });
        const records = await crashedStore.listRecords();
        expect(previousArchitectTurn(records, 4)).toBeNull();
        expect(archiveTurnBudget(records, 4)).toMatchObject({
          status: "no-baseline-turn",
          cachedInputTokens: null,
          iteration: null,
          seq: null,
          detail: "no baseline turn",
        });
        const report = await archiveTerminalTasks(crashedStore, 4);
        expect(report.turnBudget.detail).toBe("no baseline turn");
        expect(report.packBytes).toBeNull();
      } finally {
        fs.rmSync(crashed, { recursive: true, force: true });
      }
    }
  });

  it("skips a crashed or killed record even when it reported usage", async () => {
    for (const cause of ["crash", "killed"] as const) {
      const root = makeTmp(`factory-archive-budget-${cause}-usage-`);
      try {
        const store = createFolderStore(path.join(root, "goal"), undefined, {});
        await store.ensureLayout();
        const earlier = await store.appendRecord(architectStart(), {
          usage: usage({ cacheRead: 1_000 }),
          packBytes: 111,
        });
        // A crash or kill stop marks an interrupted turn: salvaged counters measure nothing.
        await store.appendRecord(architectStart({ iteration: 2 }), {
          stop: { kind: "infra", cause },
          usage: usage({ cacheRead: 5_000 }),
          packBytes: 222,
        });
        const records = await store.listRecords();
        expect(previousArchitectTurn(records, 3)?.seq).toBe(earlier.seq);
        expect(archiveTurnBudget(records, 3)).toMatchObject({
          status: "accept",
          cachedInputTokens: 1_000,
          iteration: 1,
          seq: earlier.seq,
        });
        const report = await archiveTerminalTasks(store, 3);
        expect(report.turnBudget).toMatchObject({
          status: "accept",
          cachedInputTokens: 1_000,
          iteration: 1,
          seq: earlier.seq,
        });
        expect(report.packBytes).toBe(111);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  });

  it("records the previous pack's bytes, falling back to the turn's own measure", async () => {
    const root = makeTmp("factory-archive-budget-pack-");
    try {
      const store = createFolderStore(path.join(root, "goal"), undefined, {});
      await store.ensureLayout();
      const pack = "# pack\n\ncontext here\n";
      await store.iterations.write(1, "context-pack.md", pack);
      await store.appendRecord(architectStart(), {
        usage: usage({ cacheRead: 10 }),
        packBytes: 999,
      });
      // The pack file wins over the turn's recorded measure.
      const report = await archiveTerminalTasks(store, 2);
      expect(report.packBytes).toBe(Buffer.byteLength(pack, "utf8"));
      expect(report.turnBudget.status).toBe("accept");
      // Without the pack file the turn's own measure stands in.
      const bare = makeTmp("factory-archive-budget-bare-");
      try {
        const bareStore = createFolderStore(
          path.join(bare, "goal"),
          undefined,
          {},
        );
        await bareStore.ensureLayout();
        await bareStore.appendRecord(architectStart(), {
          usage: usage({ cacheRead: 10 }),
          packBytes: 999,
        });
        // A legacy record without the accounting marker keeps packBytes.
        expect((await archiveTerminalTasks(bareStore, 2)).packBytes).toBe(999);
        await bareStore.appendRecord(architectStart(), {
          usage: usage({ cacheRead: 10 }),
          packBytes: 444,
          iterationPackBytes: 6789,
        });
        // An accounting-aware record keeps legacy map bytes out of the pack measure.
        expect((await archiveTerminalTasks(bareStore, 2)).packBytes).toBe(6789);
        await bareStore.appendRecord(architectStart(), {
          usage: usage({ cacheRead: 10 }),
          packBytes: 555,
          iterationPackBytes: null,
        });
        expect((await archiveTerminalTasks(bareStore, 2)).packBytes).toBeNull();
      } finally {
        removeTree(bare);
      }
      // A first boundary has neither a pack nor a turn.
      const first = makeTmp("factory-archive-budget-first-");
      try {
        const firstStore = createFolderStore(
          path.join(first, "goal"),
          undefined,
          {},
        );
        await firstStore.ensureLayout();
        const firstReport = await archiveTerminalTasks(firstStore, 1);
        expect(firstReport.packBytes).toBeNull();
        expect(firstReport.turnBudget.detail).toBe("no baseline turn");
      } finally {
        removeTree(first);
      }
    } finally {
      removeTree(root);
    }
  });

  it("persists a report the operator reads back from its file", async () => {
    const root = makeTmp("factory-archive-budget-read-");
    try {
      const store = createFolderStore(path.join(root, "goal"), undefined, {});
      await store.ensureLayout();
      expect(await readPersistedReport(store, 2)).toBeNull();
      await store.appendRecord(architectStart(), {
        usage: usage({ cacheRead: BASELINE + 5 }),
      });
      const written = await archiveTerminalTasks(store, 2);
      await store.writeFile(
        "archive/report-2.json",
        JSON.stringify(written, null, 2),
      );
      expect(await readPersistedReport(store, 2)).toEqual(written);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("archive budget at the boundary", () => {
  it("routes an over-envelope turn as an architect concern in the pack", async () => {
    const { repo, goal } = setupFlowRepo({ goal: "demo" });
    try {
      const runtime = await makeRuntime(repo, goal, {});
      await runtime.store.appendRecord(architectStart(), {
        usage: usage({ cacheRead: BASELINE + 100 }),
        packBytes: 512,
      });
      const context = await prepareBoundary(runtime, {
        relaunch: false,
        iteration: 2,
      });
      const report = await readPersistedReport(runtime.store, 2);
      expect(report?.turnBudget.status).toBe("reject");
      expect(report?.packBytes).toBe(512);
      await writeDigest(context);
      await writePack(context, { prepare: false });
      const pack = await runtime.store.iterations.read(2, "context-pack.md");
      expect(pack).toContain("1 forwarded concern");
      expect(pack).toContain("(#forwarded)");
      expect(pack).toContain("archive-turn-budget");
      expect(pack).toContain("turn budget over envelope");
      expect(pack).toContain(`${BASELINE + 100}`);
      expect(pack).toContain("exact entry:");
      const contextData =
        (await runtime.store.iterations.read(2, "context-data.json")) ?? "";
      expect(contextData).toContain("turn budget over envelope");
      expect(contextData).toContain(`${BASELINE + 100}`);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("records accept for an in-envelope turn and stays silent in the pack", async () => {
    const { repo, goal } = setupFlowRepo({ goal: "demo" });
    try {
      const runtime = await makeRuntime(repo, goal, {});
      await runtime.store.appendRecord(architectStart(), {
        usage: usage({ cacheRead: 1_000 }),
      });
      const context = await prepareBoundary(runtime, {
        relaunch: false,
        iteration: 2,
      });
      expect(
        (await readPersistedReport(runtime.store, 2))?.turnBudget.status,
      ).toBe("accept");
      await writeDigest(context);
      await writePack(context, { prepare: false });
      const pack = await runtime.store.iterations.read(2, "context-pack.md");
      expect(pack).not.toContain("turn budget");
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("records no baseline turn on a first boundary", async () => {
    const { repo, goal } = setupFlowRepo({ goal: "demo" });
    try {
      const runtime = await makeRuntime(repo, goal, {});
      const context = await prepareBoundary(runtime, {
        relaunch: false,
        iteration: 1,
      });
      const report = await readPersistedReport(runtime.store, 1);
      expect(report?.turnBudget.status).toBe("no-baseline-turn");
      expect(report?.turnBudget.detail).toBe("no baseline turn");
      await writeDigest(context);
      await writePack(context, { prepare: false });
      const pack = await runtime.store.iterations.read(1, "context-pack.md");
      expect(pack).not.toContain("turn budget");
      expect(context.archiveReport?.turnBudget.status).toBe("no-baseline-turn");
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});
