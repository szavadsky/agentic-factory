/** Consumer bounds: the pack preview, not all context data, is what shows and retires. */

import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { recordedConcernId } from "../../src/core/concerns.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import { writeEpicPack } from "../../src/kernel/boundary-consult.js";
import {
  contextDataRelPath,
  contextPackRelPath,
  epicContextDataRelPath,
  epicContextPackRelPath,
} from "../../src/kernel/context-pack.js";
import { funnelSections } from "../../src/kernel/context-pack/funnel.js";
import { partitionConcerns } from "../../src/kernel/context-pack/misc.js";
import { derive } from "../../src/kernel/derive.js";
import { PACK_PREP_STEP } from "../../src/kernel/pack-prep.js";
import { goalPlan } from "../../src/kernel/plan-file.js";
import { rec, task } from "./helpers.js";
import { scriptBoundaryFollowThrough } from "./boundary-helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  scriptPackPreparer,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { writeHold } from "./steer-helpers.js";
import { PLAN } from "./steer-holds-helpers.js";
import { outcome } from "./test-env.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
import type { RecordedConcern } from "../../src/kernel/types.js";

// ~4x the preview capacity (18 lines under the 6KB section cap), so the
// first pack and the pack after it both still overflow their preview.
const OVERFLOW_CONCERNS = 80;
const CROSS: RecordedConcern = {
  kind: "risk",
  text: "the interface changes across layers",
};
const STALE: RecordedConcern = {
  kind: "risk",
  text: "old note",
};

function overflowEntries() {
  return Array.from({ length: OVERFLOW_CONCERNS }, (_, index) => {
    const marker = `OVF${String(index).padStart(3, "0")}`;
    const text = `${marker} the shared surface changed in layer ${index} ${"detail ".repeat(40)}`;
    const concern: RecordedConcern = {
      kind: "risk",
      text,
      evidence: `src/overflow-${index}.ts:1`,
    };
    return { marker, text, id: recordedConcernId(concern), concern };
  });
}

async function appendConcerns(
  runtime: Awaited<ReturnType<typeof makeRuntime>>,
  slug: string,
  concerns: readonly RecordedConcern[],
): Promise<void> {
  await runtime.store.appendRecord(
    { iteration: 1, round: 1, slug, step: "implement", actor: "agent" },
    {
      ok: true,
      outcome: outcome({
        ending: { ending: "integrate" },
        summary: `${slug} shipped`,
        concerns: [...concerns],
      }),
    },
  );
  for (const concern of concerns)
    writeHold(runtime, recordedConcernId(concern), []);
}

function previewIds(
  pack: string,
  entries: ReturnType<typeof overflowEntries>,
): string[] {
  return entries
    .filter((entry) => pack.includes(entry.marker))
    .map((entry) => entry.id);
}

function openGoalIds(
  records: Parameters<typeof partitionConcerns>[0],
): string[] {
  return partitionConcerns(records, {
    audience: { kind: "goal" },
  }).open.map((concern) => concern.id);
}

async function runPack(
  runtime: Awaited<ReturnType<typeof makeRuntime>>,
  harness: FakeHarness,
  iteration: number,
): Promise<void> {
  scriptBoundaryFollowThrough(harness, runtime);
  const boundary = await runBoundary(runtime, { relaunch: false, iteration });
  expect(boundary.decision).toBe("continue");
}

function omittedCue(omitted: number, total: number): string {
  return `- omitted ${omitted} of ${total} forwarded concerns from this preview`;
}

/**
 * Fresh-repo shortcut for `prepareIntegrationCheckout: false` runtimes: one
 * worktree spawn creates the integration branch and checkout the pack reads,
 * skipping the prune/sweep/reset/clean/land/follow pass a fresh repo does
 * not need. The fake turns never dispatch from the checkout.
 */
function addIntegrationWorktree(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  runtime: Awaited<ReturnType<typeof makeRuntime>>,
): void {
  repo.git([
    "worktree",
    "add",
    "-b",
    runtime.paths.integrationBranch,
    runtime.paths.goalCheckout,
  ]);
}

describe("bounded pack previews carry and retire exactly the exposed concerns", () => {
  it("retires only the overflow preview and leaves the rest for the next pack", async () => {
    const { repo, goal } = setupFlowRepo({ commitConfig: false });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(
        repo,
        goal,
        { fake: harness },
        {
          prepareIntegrationCheckout: false,
        },
      );
      addIntegrationWorktree(repo, runtime);
      fs.writeFileSync(
        path.join(runtime.store.goalDir, "plan.md"),
        PLAN,
        "utf8",
      );
      await writeTask(runtime, task("alpha", { scope: ["alpha.txt"] }));
      await writeTask(runtime, task("beta", { scope: ["beta.txt"] }));
      const entries = overflowEntries();
      await appendConcerns(
        runtime,
        "beta",
        entries.map((entry) => entry.concern),
      );
      // A selection without "forwarded" shows no concern, so it retires none.
      scriptPackPreparer(harness, []);
      await runPack(runtime, harness, 2);
      const unshown = await runtime.store.listRecords();
      expect(
        unshown.find(
          (record) => record.step === "architect" && record.iteration === 2,
        )?.shownConcerns,
      ).toEqual([]);
      expect(openGoalIds(unshown)).toHaveLength(entries.length);
      const unshownData = JSON.parse(
        fs.readFileSync(
          path.join(runtime.store.goalDir, contextDataRelPath(2)),
          "utf8",
        ),
      ) as { forwarded: unknown[] };
      expect(unshownData.forwarded).toHaveLength(entries.length);
      scriptPackPreparer(harness, ["forwarded"]);
      await runPack(runtime, harness, 3);
      const records = await runtime.store.listRecords();
      const architect = records.find(
        (record) => record.step === "architect" && record.iteration === 3,
      );
      const shown = architect?.shownConcerns ?? [];
      const pack = fs.readFileSync(
        path.join(runtime.store.goalDir, contextPackRelPath(3)),
        "utf8",
      );
      const data = JSON.parse(
        fs.readFileSync(
          path.join(runtime.store.goalDir, contextDataRelPath(3)),
          "utf8",
        ),
      ) as { forwarded: { id: string; text: string }[] };
      expect(data.forwarded).toHaveLength(entries.length);
      for (const entry of entries) {
        expect(
          data.forwarded.find((concern) => concern.id === entry.id)?.text,
        ).toBe(entry.text);
      }
      const previewed = previewIds(pack, entries);
      expect(shown.length).toBeGreaterThan(0);
      expect(shown.length).toBeLessThan(entries.length);
      expect(shown.length).toBe(previewed.length);
      expect(new Set(shown)).toEqual(new Set(previewed));
      expect(pack).toContain("(#forwarded)");
      expect(pack).toContain(
        omittedCue(entries.length - previewed.length, entries.length),
      );
      const remaining = openGoalIds(records);
      for (const entry of entries) {
        if (shown.includes(entry.id)) expect(remaining).not.toContain(entry.id);
        else expect(remaining).toContain(entry.id);
      }
      scriptPackPreparer(harness, ["forwarded"]);
      await runPack(runtime, harness, 4);
      const nextRecords = await runtime.store.listRecords();
      const nextArchitect = nextRecords.find(
        (record) => record.step === "architect" && record.iteration === 4,
      );
      const nextShown = nextArchitect?.shownConcerns ?? [];
      expect(nextShown.length).toBeGreaterThan(0);
      for (const id of nextShown) {
        expect(shown).not.toContain(id);
        expect(entries.some((entry) => entry.id === id)).toBe(true);
      }
      const nextOpen = openGoalIds(nextRecords);
      for (const id of shown) expect(nextOpen).not.toContain(id);
      for (const id of nextShown) expect(nextOpen).not.toContain(id);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("hands the preparer the written collapsed index and keeps its preview on failure", async () => {
    const { repo, goal } = setupFlowRepo({ commitConfig: false });
    repo.writeFile(
      ".factory/prompts/top/initial/pack-preparer.md",
      "{{ pack_path }}\n",
    );
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(
        repo,
        goal,
        { fake: harness },
        {
          prepareIntegrationCheckout: false,
        },
      );
      addIntegrationWorktree(repo, runtime);
      fs.writeFileSync(
        path.join(runtime.store.goalDir, "plan.md"),
        PLAN,
        "utf8",
      );
      await writeTask(runtime, task("alpha", { scope: ["alpha.txt"] }));
      await writeTask(runtime, task("beta", { scope: ["beta.txt"] }));
      const entries = overflowEntries();
      await appendConcerns(
        runtime,
        "beta",
        entries.map((entry) => entry.concern),
      );
      const packPath = runtime.store.pathOf({
        area: "goal",
        rel: contextPackRelPath(2),
      });
      let preparerPrompt = "";
      let preparerPack = "";
      harness.script(
        (req, ctx) => {
          preparerPrompt = promptWithFolder(req);
          preparerPack = fs.readFileSync(packPath, "utf8");
          ctx.writeOutcome(
            outcome({ status: "failed", summary: "cannot judge" }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: PACK_PREP_STEP }) },
      );
      await runPack(runtime, harness, 2);
      expect(preparerPrompt).toContain(packPath);
      expect(preparerPack).toContain("(#tasks)");
      const preparerPreview = previewIds(preparerPack, entries);
      expect(preparerPreview.length).toBeGreaterThan(0);
      expect(preparerPreview.length).toBeLessThan(entries.length);
      const pack = fs.readFileSync(packPath, "utf8");
      expect(pack).toBe(preparerPack);
      expect(pack).toContain("(#forwarded)");
      expect(pack).toContain(
        omittedCue(entries.length - preparerPreview.length, entries.length),
      );
      const records = await runtime.store.listRecords();
      const fallback = records.find(
        (record) => record.step === "packprep-fallback",
      );
      expect(fallback?.ok).toBe(false);
      const architect = records.find(
        (record) => record.step === "architect" && record.iteration === 2,
      );
      const shown = architect?.shownConcerns ?? [];
      expect(new Set(shown)).toEqual(new Set(preparerPreview));
      expect(shown.length).toBe(preparerPreview.length);
      const remaining = openGoalIds(records);
      for (const entry of entries) {
        if (shown.includes(entry.id)) expect(remaining).not.toContain(entry.id);
        else expect(remaining).toContain(entry.id);
      }
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("bounds an epic pack and retires only its carried subset", async () => {
    const { repo, goal } = setupFlowRepo({ commitConfig: false });
    try {
      const runtime = await makeRuntime(
        repo,
        goal,
        { fake: new FakeHarness({ id: "fake" }) },
        { prepareIntegrationCheckout: false },
      );
      addIntegrationWorktree(repo, runtime);
      const goalDir = runtime.store.goalDir;
      fs.mkdirSync(path.join(goalDir, "epics"), { recursive: true });
      fs.writeFileSync(path.join(goalDir, "epics/e1.md"), PLAN, "utf8");
      const entries = overflowEntries();
      await appendConcerns(
        runtime,
        "e1.raiser",
        entries.map((entry) => entry.concern),
      );
      const tasks = [task("e1.raiser", { epic: "e1", scope: ["r.txt"] })];
      for (const entry of tasks) await writeTask(runtime, entry);
      const records = await runtime.store.listRecords();
      const written = await writeEpicPack(runtime, {
        iteration: 2,
        epic: "e1",
        goalPlanFile: goalPlan(goalDir),
        turn: "subarchitect",
        pass: "report",
        records,
        tasks,
        state: derive(tasks, records, runtime.configs.process.flows),
        planText: PLAN,
      });
      const pack = fs.readFileSync(
        path.join(goalDir, epicContextPackRelPath(2, "e1")),
        "utf8",
      );
      const data = JSON.parse(
        fs.readFileSync(
          path.join(goalDir, epicContextDataRelPath(2, "e1")),
          "utf8",
        ),
      ) as { forwarded: { id: string; text: string }[] };
      expect(data.forwarded).toHaveLength(entries.length);
      for (const entry of entries) {
        expect(
          data.forwarded.find((concern) => concern.id === entry.id)?.text,
        ).toBe(entry.text);
      }
      const previewed = previewIds(pack, entries);
      expect(written.shownConcerns.length).toBeGreaterThan(0);
      expect(written.shownConcerns.length).toBeLessThan(entries.length);
      expect(written.shownConcerns.length).toBe(previewed.length);
      expect(new Set(written.shownConcerns)).toEqual(new Set(previewed));
      expect(pack).toContain(
        omittedCue(entries.length - previewed.length, entries.length),
      );
      const decided = rec(records[records.length - 1]!.seq + 1, {
        step: "subarchitect",
        architect: "e1",
        slug: undefined,
        outcome: outcome({ summary: "decided", decision: "continue" }),
        shownConcerns: [...written.shownConcerns],
      });
      const open = partitionConcerns([...records, decided], {
        audience: { kind: "epic", epic: "e1" },
        tasks,
      }).open.map((concern) => concern.id);
      for (const entry of entries) {
        if (written.shownConcerns.includes(entry.id))
          expect(open).not.toContain(entry.id);
        else expect(open).toContain(entry.id);
      }
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("consumes nothing when the architect retry dies without an outcome", async () => {
    const { repo, goal } = setupFlowRepo({ commitConfig: false });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(
        repo,
        goal,
        { fake: harness },
        {
          prepareIntegrationCheckout: false,
        },
      );
      addIntegrationWorktree(repo, runtime);
      fs.writeFileSync(
        path.join(runtime.store.goalDir, "plan.md"),
        PLAN,
        "utf8",
      );
      await writeTask(runtime, task("alpha", { scope: ["alpha.txt"] }));
      await writeTask(runtime, task("beta", { scope: ["beta.txt"] }));
      await appendConcerns(runtime, "beta", [CROSS, STALE]);
      scriptPackPreparer(harness, ["forwarded"]);
      for (let attempt = 0; attempt < 2; attempt++) {
        harness.script(
          (req) =>
            fakeTurnResult(req, {
              stop: { kind: "infra", cause: "network" },
            }),
          { when: whenTurn({ step: "architect" }) },
        );
      }
      const boundary = await runBoundary(runtime, {
        relaunch: false,
        iteration: 2,
      });
      expect(boundary.decision).toBe("blocked");
      const records = await runtime.store.listRecords();
      const architect = records.filter(
        (record) => record.step === "architect" && record.iteration === 2,
      );
      expect(architect).toHaveLength(2);
      expect(architect.every((record) => record.outcome === undefined)).toBe(
        true,
      );
      const shown = architect[0]?.shownConcerns ?? [];
      expect(shown).toContain(recordedConcernId(CROSS));
      expect(shown).toContain(recordedConcernId(STALE));
      expect(architect[1]?.shownConcerns).toEqual(shown);
      const open = openGoalIds(records);
      expect(open).toContain(recordedConcernId(CROSS));
      expect(open).toContain(recordedConcernId(STALE));
      const forwarded = funnelSections({
        concernRecords: records,
        debtRecords: [],
        tasks: [],
        scope: {
          audience: { kind: "goal" },
          holds: [
            { steer: recordedConcernId(CROSS) },
            { steer: recordedConcernId(STALE) },
          ],
        },
        planText: "",
      }).forwarded.map((concern) => concern.id);
      expect(forwarded).toEqual(
        expect.arrayContaining([
          recordedConcernId(CROSS),
          recordedConcernId(STALE),
        ]),
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});
