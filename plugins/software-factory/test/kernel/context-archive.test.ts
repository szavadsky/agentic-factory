import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import {
  archiveTerminalTasks,
  archiveVerdict,
  listArchivedTasks,
  readArchivedTaskText,
} from "../../src/kernel/context-archive.js";
import { derive } from "../../src/kernel/derive.js";
import { createFolderStore } from "../../src/kernel/store.js";
import { makeTmp } from "../helpers/tmp.js";
import { cause } from "./helpers.js";
import { start, task } from "./store-fixtures.js";

const LONG_BODY = [
  "line of real work".repeat(40),
  "more detail here".repeat(40),
].join("\n");

describe("context archive", () => {
  it("moves merged/finished/cancelled originals out, keeps summary stubs, and accounts after", async () => {
    const root = makeTmp("factory-context-archive-");
    try {
      const store = createFolderStore(path.join(root, "goal"), undefined, {});
      await store.ensureLayout();
      await store.writeTask(task({ slug: "a.merged", body: LONG_BODY }));
      await store.writeTask(task({ slug: "b.cancelled", body: LONG_BODY }));
      await store.writeTask(task({ slug: "c.open", body: LONG_BODY }));
      await store.appendRecord(
        start({ slug: "a.merged", step: "merge", actor: "script" }),
        { ok: true, commit: "deadbeef" },
      );
      await store.appendRecord(
        start({ slug: "b.cancelled", step: "cancel", actor: "script" }),
        { ok: false, cause: cause("no longer wanted") },
      );

      const before = await store.listTasks();
      const stateBefore = derive(
        before,
        await store.listRecords(),
        storeFlows(),
      );
      const beforeTexts = await store.tasks.texts();

      const report = await archiveTerminalTasks(store, 2);
      expect(report.archived).toEqual([
        { slug: "a.merged", status: "merged", commit: "deadbeef" },
        { slug: "b.cancelled", status: "cancelled" },
      ]);
      expect(report.verdict).toBe("accept");
      expect(report.liveBytesAfter).toBeLessThan(report.liveBytesBefore);

      // tasks/ holds only the open task plus summary stubs; originals live
      // in the archive, reversible and readable explicitly.
      const live = await store.listTasks();
      expect(live.map((t) => t.slug)).toEqual([
        "a.merged",
        "b.cancelled",
        "c.open",
      ]);
      const stub = live.find((t) => t.slug === "a.merged");
      expect(stub?.body).toContain(
        "Archived at iteration 2: merged, commit deadbeef.",
      );
      expect(stub?.body.length).toBeLessThan(LONG_BODY.length);
      expect(stub).toMatchObject({ title: "Login", deps: [] });
      const open = live.find((t) => t.slug === "c.open");
      expect(open?.body).toBe(LONG_BODY);
      expect(
        await store.tasks.texts().then((m) => m.get("b.cancelled")),
      ).toContain("Archived at iteration 2: cancelled.");
      expect(await readArchivedTaskText(store, "a.merged")).toBe(
        beforeTexts.get("a.merged") ?? null,
      );
      expect(await listArchivedTasks(store)).toEqual([
        "a.merged",
        "b.cancelled",
      ]);

      // derive and status accounting are unchanged by the move.
      const after = await store.listTasks();
      const stateAfter = derive(after, await store.listRecords(), storeFlows());
      expect(stateAfter).toEqual(stateBefore);
      expect(stateAfter.tasks["a.merged"]?.status).toBe("merged");
      expect(stateAfter.tasks["b.cancelled"]?.status).toBe("cancelled");
      expect(collectStatus(store, after, stateAfter)).toEqual(
        collectStatus(store, before, stateBefore),
      );

      // A rerun is a no-op: same stub bytes, no new archive writes.
      const stubBytes = await store.tasks.texts();
      const archiveBytes = await readArchivedTaskText(store, "a.merged");
      const rerun = await archiveTerminalTasks(store, 3);
      expect(rerun.archived).toEqual([]);
      expect(rerun.verdict).toBe("accept");
      expect(await store.tasks.texts()).toEqual(stubBytes);
      expect(await readArchivedTaskText(store, "a.merged")).toBe(archiveBytes);
      expect(
        fs.existsSync(
          path.join(store.goalDir, "archive", "tasks", "a.merged.md"),
        ),
      ).toBe(true);
    } finally {
      removeTreeSync(root);
    }
  });

  it("archives finished spikes and never moves unreadable, parked or open files", async () => {
    const root = makeTmp("factory-context-archive-edges-");
    try {
      const store = createFolderStore(path.join(root, "goal"), undefined, {});
      await store.ensureLayout();
      await store.writeTask(
        task({
          slug: "s.spike",
          kind: "spike",
          flow: "spike",
          body: LONG_BODY,
        }),
      );
      await store.writeTask(task({ slug: "p.parked", body: LONG_BODY }));
      fs.writeFileSync(
        path.join(store.tasksDir, "broken.md"),
        "half-written\n",
        "utf8",
      );
      await store.appendRecord(
        start({ slug: "s.spike", step: "finish", actor: "script" }),
        { ok: true, commit: "cafef00d" },
      );
      await store.appendRecord(
        start({ slug: "p.parked", step: "park", actor: "script" }),
        { ok: false, cause: cause("gate red") },
      );
      await store.appendRecord(
        start({ slug: "broken", step: "merge", actor: "script" }),
        { ok: true, commit: "deadbeef" },
      );

      const report = await archiveTerminalTasks(store, 4);
      expect(report.archived).toEqual([
        { slug: "s.spike", status: "finished", commit: "cafef00d" },
      ]);
      expect(await listArchivedTasks(store)).toEqual(["s.spike"]);
      // Parked and unreadable files stay where they were.
      expect(fs.existsSync(path.join(store.tasksDir, "broken.md"))).toBe(true);
      const parked = await store.tasks.texts();
      expect(parked.get("p.parked")).toContain("line of real work");
      expect(await readArchivedTaskText(store, "p.parked")).toBeNull();
      // The verdict still accepts: the spike slug derives finished from records.
      expect(report.verdict).toBe("accept");
      expect(archiveVerdict([], [], 10, 10)).toBe("accept");
      expect(
        archiveVerdict([], [{ slug: "a.merged", status: "merged" }], 10, 10),
      ).toBe("reject");
    } finally {
      removeTreeSync(root);
    }
  });
});

function storeFlows() {
  return undefined as never;
}

async function collectStatus(
  store: Awaited<ReturnType<typeof createFolderStore>>,
  tasks: Awaited<ReturnType<typeof store.listTasks>>,
  state: Awaited<ReturnType<typeof derive>>,
): Promise<Record<string, unknown>> {
  const { buildStatus } = await import("../../src/kernel/status.js");
  const status = buildStatus({
    goal: "goal",
    state,
    tasks,
    records: await store.listRecords(),
    plans: [],
    mailbox: { inbox: [], processed: [], outbox: [] },
    holds: [],
  } as never);
  return {
    tasks: status.tasks,
    summary: status.summary,
  };
}
