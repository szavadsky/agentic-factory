import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  ARCHIVE_TURN_BASELINE_CACHED_INPUT,
  archiveTerminalTasks,
  archiveTurnBudget,
  readArchiveReport,
} from "../../src/kernel/context-archive.js";
import {
  prepareBoundary,
  writeDigest,
  writePack,
} from "../../src/kernel/boundary-stage.js";
import { createFolderStore } from "../../src/kernel/store.js";
import type { RecordEnd, RecordStart } from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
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
      // Unreported counters are unmeasured, not in envelope: the turn is
      // named but no verdict is recorded.
      const unreported = await store.appendRecord(
        architectStart({ iteration: 1, round: 2 }),
        { usage: usage({ tokensReported: false }) },
      );
      expect(archiveTurnBudget(await store.listRecords(), 2)).toMatchObject({
        status: "no-baseline-turn",
        cachedInputTokens: null,
        iteration: 1,
        seq: unreported.seq,
      });
      expect(archiveTurnBudget(await store.listRecords(), 2).detail).toContain(
        "no baseline turn",
      );
      // A missing usage block is likewise unmeasured.
      const noUsage: RecordEnd = {};
      await store.appendRecord(
        architectStart({ iteration: 1, round: 3 }),
        noUsage,
      );
      expect(archiveTurnBudget(await store.listRecords(), 2).status).toBe(
        "no-baseline-turn",
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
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
        expect((await archiveTerminalTasks(bareStore, 2)).packBytes).toBe(999);
      } finally {
        fs.rmSync(bare, { recursive: true, force: true });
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
        fs.rmSync(first, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("reads back a persisted report and null when none was written", async () => {
    const root = makeTmp("factory-archive-budget-read-");
    try {
      const store = createFolderStore(path.join(root, "goal"), undefined, {});
      await store.ensureLayout();
      expect(await readArchiveReport(store, 2)).toBeNull();
      await store.appendRecord(architectStart(), {
        usage: usage({ cacheRead: BASELINE + 5 }),
      });
      const written = await archiveTerminalTasks(store, 2);
      await store.writeFile(
        "archive/report-2.json",
        JSON.stringify(written, null, 2),
      );
      expect(await readArchiveReport(store, 2)).toEqual(written);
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
      const report = await readArchiveReport(runtime.store, 2);
      expect(report?.turnBudget.status).toBe("reject");
      expect(report?.packBytes).toBe(512);
      await writeDigest(context);
      await writePack(context, { prepare: false });
      const pack = await runtime.store.iterations.read(2, "context-pack.md");
      expect(pack).toContain("[architect/risk]");
      expect(pack).toContain("turn budget over envelope");
      expect(pack).toContain(`${BASELINE + 100}`);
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
        (await readArchiveReport(runtime.store, 2))?.turnBudget.status,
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
      const report = await readArchiveReport(runtime.store, 1);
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
