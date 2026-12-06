import { describe, expect, it } from "bun:test";
import path from "node:path";
import { prepareBoundary } from "../../src/kernel/boundary-stage.js";
import {
  ARCHIVED_MARKER,
  listArchivedTasks,
  readArchivedTaskText,
} from "../../src/kernel/context-archive.js";
import { cleanupFlowRepo, makeRuntime, setupFlowRepo } from "./s2-helpers.js";
import { cause } from "./helpers.js";
import { start, task } from "./store-fixtures.js";

const LONG_BODY = [
  "line of real work".repeat(40),
  "more detail here".repeat(40),
].join("\n");

describe("context archive at the boundary", () => {
  it("archives terminal tasks during prepareBoundary and keeps accounting", async () => {
    const { repo, goal } = setupFlowRepo({ goal: "demo" });
    try {
      const runtime = await makeRuntime(repo, goal, {});
      const store = runtime.store;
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

      const context = await prepareBoundary(runtime, {
        relaunch: false,
        iteration: 2,
      });

      // tasks/ holds only open tasks plus summary stubs.
      const stubs = context.tasks.filter((t) =>
        t.body.startsWith(ARCHIVED_MARKER),
      );
      expect(stubs.map((t) => t.slug).sort()).toEqual([
        "a.merged",
        "b.cancelled",
      ]);
      expect(context.tasks.find((t) => t.slug === "c.open")?.body).toBe(
        LONG_BODY,
      );
      // Originals moved to the archive, readable explicitly.
      expect(await listArchivedTasks(store)).toEqual([
        "a.merged",
        "b.cancelled",
      ]);
      expect(await readArchivedTaskText(store, "a.merged")).toContain(
        "line of real work",
      );
      // Derived status is unchanged for the archived slugs.
      expect(context.state.tasks["a.merged"]?.status).toBe("merged");
      expect(context.state.tasks["b.cancelled"]?.status).toBe("cancelled");
      expect(context.state.tasks["c.open"]?.status).toBe("ready");
      // The boundary persisted the FI-107 measurement.
      const reportText = await store.readFile("archive/report-2.json");
      expect(reportText).not.toBeNull();
      const report = JSON.parse(reportText ?? "{}") as {
        archived: { slug: string }[];
        verdict: string;
      };
      expect(report.archived.map((a) => a.slug).sort()).toEqual([
        "a.merged",
        "b.cancelled",
      ]);
      expect(report.verdict).toBe("accept");
      expect(path.basename(store.goalDir)).toBe("demo");
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});
