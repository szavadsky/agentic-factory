/** The architect-turn exit reads the concern ids the pack recorded carrying. */

import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { recordedConcernId } from "../../src/core/concerns.js";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import { lastShownSeqs } from "../../src/kernel/concern-architect-turn.js";
import { deriveConcerns } from "../../src/kernel/concern-dispositions.js";
import { contextPackRelPath } from "../../src/kernel/context-pack.js";
import { partitionConcerns } from "../../src/kernel/context-pack/misc.js";
import { rec, task } from "./helpers.js";
import { scriptBoundaryFollowThrough } from "./boundary-helpers.js";
import { CONCERN_ID, CONCERN_TEXT } from "./concern-fixtures.js";
import { writeEpicPack } from "../../src/kernel/boundary-consult.js";
import { derive } from "../../src/kernel/derive.js";
import { goalPlan } from "../../src/kernel/plan-file.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  scriptPackPreparer,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";
import { writeHold } from "./steer-helpers.js";
import { PLAN } from "./steer-holds-helpers.js";
import { outcome } from "./test-env.js";
import { funnelSections } from "../../src/kernel/context-pack/funnel.js";
import type { ConcernAudience } from "../../src/kernel/context-pack/types.js";
import type { StepRecord, TaskFile } from "../../src/kernel/types.js";

function turn(seq: number, patch: Record<string, unknown> = {}) {
  return rec(seq, {
    slug: undefined,
    outcome: outcome({ summary: "turn" }),
    ...patch,
  } as never);
}

const mainTurn = (seq: number, shownConcerns: string[]) =>
  turn(seq, { step: "architect", architect: "main", shownConcerns });

function evidencedRaise(
  seq: number,
  text: string,
  patch: Record<string, unknown> = {},
) {
  return rec(seq, {
    slug: "alpha",
    outcome: outcome({
      ending: { ending: "integrate" },
      summary: "x",
      concerns: [{ kind: "risk", text, evidence: "e.ts:1" }],
    }),
    ...patch,
  });
}

describe("architect turn disposal from the recorded shown set", () => {
  it("legacy record settles a raise that ended before the packprep start", () => {
    const raise = evidencedRaise(1, CONCERN_TEXT, {
      endedAt: "2026-01-01T10:00:00.000Z",
    });
    const packprep = turn(2, {
      step: "packprep",
      startedAt: "2026-01-01T11:00:00.000Z",
      endedAt: "2026-01-01T11:05:00.000Z",
    });
    const legacy = turn(3, {
      step: "architect",
      architect: "main",
      startedAt: "2026-01-01T11:14:00.000Z",
    });
    expect(
      deriveConcerns([raise, packprep, legacy]).dispositions.get(CONCERN_ID),
    ).toMatchObject({ kind: "addressed", factSeq: 3 });
  });

  it("legacy record keeps a raise that ended inside the packprep turn open", () => {
    const raise = evidencedRaise(1, CONCERN_TEXT, {
      endedAt: "2026-01-01T11:02:00.000Z",
    });
    const packprep = turn(2, {
      step: "packprep",
      startedAt: "2026-01-01T11:00:00.000Z",
      endedAt: "2026-01-01T11:05:00.000Z",
    });
    const legacy = turn(3, {
      step: "architect",
      architect: "main",
      startedAt: "2026-01-01T11:14:00.000Z",
    });
    const records = [raise, packprep, legacy];
    expect(partitionConcerns(records).open.map((c) => c.id)).toContain(
      CONCERN_ID,
    );
    expect(
      deriveConcerns(records).dispositions.get(CONCERN_ID),
    ).toBeUndefined();
  });

  it("legacy record keeps a raise without endedAt open", () => {
    const raise = evidencedRaise(1, CONCERN_TEXT, { endedAt: undefined });
    const packprep = turn(2, {
      step: "packprep",
      startedAt: "2026-01-01T11:00:00.000Z",
      endedAt: "2026-01-01T11:05:00.000Z",
    });
    const legacy = turn(3, {
      step: "architect",
      architect: "main",
      startedAt: "2026-01-01T11:14:00.000Z",
    });
    const records = [raise, packprep, legacy];
    expect(partitionConcerns(records).open.map((c) => c.id)).toContain(
      CONCERN_ID,
    );
    expect(
      deriveConcerns(records).dispositions.get(CONCERN_ID),
    ).toBeUndefined();
  });

  it("legacy record without packprep settles a raise ended before the architect start", () => {
    const raise = evidencedRaise(1, CONCERN_TEXT, {
      endedAt: "2026-01-01T10:00:00.000Z",
    });
    const legacy = turn(2, {
      step: "architect",
      architect: "main",
      startedAt: "2026-01-01T11:00:00.000Z",
    });
    expect(
      deriveConcerns([raise, legacy]).dispositions.get(CONCERN_ID),
    ).toMatchObject({ kind: "addressed", factSeq: 2 });
  });

  it("legacy record without packprep keeps a raise ended after the architect start open", () => {
    const raise = evidencedRaise(1, CONCERN_TEXT, {
      endedAt: "2026-01-01T11:30:00.000Z",
    });
    const legacy = turn(2, {
      step: "architect",
      architect: "main",
      startedAt: "2026-01-01T11:00:00.000Z",
    });
    const records = [raise, legacy];
    expect(partitionConcerns(records).open.map((c) => c.id)).toContain(
      CONCERN_ID,
    );
    expect(
      deriveConcerns(records).dispositions.get(CONCERN_ID),
    ).toBeUndefined();
  });

  it("legacy record keeps audience visibility", () => {
    const tasks = [task("alpha", { epic: "e1", scope: ["a.txt"] })];
    const raise = evidencedRaise(1, CONCERN_TEXT, {
      endedAt: "2026-01-01T10:00:00.000Z",
    });
    const packprep = turn(2, {
      step: "packprep",
      startedAt: "2026-01-01T11:00:00.000Z",
      endedAt: "2026-01-01T11:05:00.000Z",
    });
    const main = turn(3, {
      step: "architect",
      architect: "main",
      startedAt: "2026-01-01T11:14:00.000Z",
    });
    expect(
      deriveConcerns([raise, packprep, main], { tasks }).dispositions.get(
        CONCERN_ID,
      ),
    ).toBeUndefined();
    const sub = turn(4, {
      step: "subarchitect",
      architect: "e1",
      startedAt: "2026-01-01T11:14:00.000Z",
    });
    expect(
      deriveConcerns([raise, packprep, sub], { tasks }).dispositions.get(
        CONCERN_ID,
      ),
    ).toMatchObject({ kind: "addressed", factSeq: 4 });
  });

  it("keeps a raise that landed after the pack was written until the next pack carries it", () => {
    const raise = evidencedRaise(1, CONCERN_TEXT);
    const emptyPack = mainTurn(2, []);
    expect(partitionConcerns([raise, emptyPack]).open.map((c) => c.id)).toEqual(
      [CONCERN_ID],
    );
    const carryingPack = mainTurn(3, [CONCERN_ID]);
    expect(partitionConcerns([raise, emptyPack, carryingPack]).open).toEqual(
      [],
    );
    expect(
      deriveConcerns([raise, emptyPack, carryingPack]).dispositions.get(
        CONCERN_ID,
      ),
    ).toMatchObject({ kind: "addressed", factSeq: 3 });
  });
});

describe("architect turn reads the written pack's carried set", () => {
  const CROSS = {
    kind: "risk" as const,
    text: "the interface changes across layers",
  };
  const STALE = {
    kind: "risk" as const,
    text: "old note",
  };

  async function appendRaise(
    runtime: Awaited<ReturnType<typeof makeRuntime>>,
    slug: string,
    concern: object,
  ): Promise<void> {
    await runtime.store.appendRecord(
      { iteration: 1, round: 1, slug, step: "implement", actor: "agent" },
      {
        ok: true,
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: `${slug} shipped`,
          concerns: [concern],
        }),
      },
    );
  }

  async function runPack(
    runtime: Awaited<ReturnType<typeof makeRuntime>>,
    harness: FakeHarness,
    iteration: number,
  ): Promise<void> {
    scriptBoundaryFollowThrough(harness, runtime);
    const boundary = await runBoundary(runtime, {
      relaunch: false,
      iteration,
    });
    expect(boundary.decision).toBe("continue");
  }

  function openIds(records: Parameters<typeof partitionConcerns>[0]): string[] {
    return partitionConcerns(records, {
      audience: { kind: "goal" },
    }).open.map((concern) => concern.id);
  }

  it("records the pack's carried concerns and disposes only those at the architect turn", async () => {
    const { repo, goal } = setupFlowRepo({});
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      fs.writeFileSync(
        path.join(runtime.store.goalDir, "plan.md"),
        PLAN,
        "utf8",
      );
      await writeTask(runtime, task("alpha", { scope: ["alpha.txt"] }));
      await writeTask(runtime, task("beta", { scope: ["beta.txt"] }));
      // A turn that starts before the pack and ends after it: its concern is
      // unknown to the derivation when the pack is written.
      const open = await runtime.store.startRecord({
        iteration: 1,
        round: 1,
        slug: "alpha",
        step: "implement",
        actor: "agent",
      });
      await appendRaise(runtime, "beta", CROSS);
      writeHold(runtime, recordedConcernId(CROSS), []);

      await runPack(runtime, harness, 2);
      const first = await runtime.store.listRecords();
      const firstArchitect = first.find(
        (record) => record.step === "architect" && record.iteration === 2,
      );
      expect(firstArchitect?.shownConcerns).toContain(recordedConcernId(CROSS));
      expect(firstArchitect?.shownConcerns).not.toContain(
        recordedConcernId(STALE),
      );
      expect(openIds(first)).not.toContain(recordedConcernId(CROSS));

      await open.finish({
        ok: true,
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: "alpha shipped",
          concerns: [STALE],
        }),
      });
      const staleId = recordedConcernId(STALE);
      expect(openIds(await runtime.store.listRecords())).toContain(staleId);
      writeHold(runtime, staleId, []);

      await runPack(runtime, harness, 3);
      const data = JSON.parse(
        fs.readFileSync(
          path.join(runtime.store.goalDir, "iterations/3/context-data.json"),
          "utf8",
        ),
      ) as { forwarded: { text: string }[] };
      expect(data.forwarded.map((entry) => entry.text)).toContain(STALE.text);
      const next = await runtime.store.listRecords();
      const nextArchitect = next.find(
        (record) => record.step === "architect" && record.iteration === 3,
      );
      expect(nextArchitect?.shownConcerns).toContain(staleId);
      expect(openIds(next)).not.toContain(staleId);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("exits at the turn that read a pasted-in-full forwarded section", async () => {
    const { repo, goal } = setupFlowRepo({});
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      fs.writeFileSync(
        path.join(runtime.store.goalDir, "plan.md"),
        PLAN,
        "utf8",
      );
      await writeTask(runtime, task("alpha", { scope: ["alpha.txt"] }));
      await writeTask(runtime, task("beta", { scope: ["beta.txt"] }));
      await appendRaise(runtime, "beta", CROSS);
      writeHold(runtime, recordedConcernId(CROSS), []);
      scriptPackPreparer(harness, ["forwarded"]);
      await runPack(runtime, harness, 2);

      const pack = fs.readFileSync(
        path.join(runtime.store.goalDir, contextPackRelPath(2)),
        "utf8",
      );
      expect(pack).toContain(CROSS.text);
      expect(pack).not.toContain("(#forwarded)");

      const records = await runtime.store.listRecords();
      const architect = records.find(
        (record) => record.step === "architect" && record.iteration === 2,
      );
      expect(architect?.shownConcerns).toContain(recordedConcernId(CROSS));
      expect(openIds(records)).not.toContain(recordedConcernId(CROSS));
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("records the epic pack's carried concerns as its shown set", async () => {
    const { repo, goal } = setupFlowRepo({});
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      const goalDir = runtime.store.goalDir;
      fs.mkdirSync(path.join(goalDir, "epics"), { recursive: true });
      fs.writeFileSync(path.join(goalDir, "epics/e1.md"), PLAN, "utf8");
      await appendRaise(runtime, "e1.raiser", CROSS);
      writeHold(runtime, recordedConcernId(CROSS), []);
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
      expect(written.shownConcerns).toEqual([recordedConcernId(CROSS)]);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});

describe("forwarded concerns are brought once per evidence epoch", () => {
  const GOAL: ConcernAudience = { kind: "goal" };
  const EPIC: ConcernAudience = { kind: "epic", epic: "e1" };
  const epicTasks = [task("alpha", { epic: "e1", scope: ["a.txt"] })];
  const ownerRaise = (seq: number) =>
    rec(seq, {
      slug: "alpha",
      outcome: outcome({
        ending: { ending: "integrate" },
        summary: "x",
        concerns: [{ kind: "risk", text: CONCERN_TEXT }],
      }),
    });
  const epicPack = (seq: number, shownConcerns: string[]) =>
    turn(seq, { step: "subarchitect", architect: "e1", shownConcerns });
  const forwarded = (
    concernRecords: readonly StepRecord[],
    audience: ConcernAudience,
    tasks: readonly TaskFile[] = [],
  ): string[] =>
    funnelSections({
      concernRecords,
      debtRecords: [],
      tasks,
      scope: { audience, holds: [{ steer: CONCERN_ID }] },
      planText: "",
    }).forwarded.map((concern) => concern.id);

  it("forwards an open concern no architect turn has shown", () => {
    expect(forwarded([ownerRaise(1)], GOAL)).toEqual([CONCERN_ID]);
  });

  it("omits a concern the goal pack showed until a later raise with new evidence lands", () => {
    const shown = [ownerRaise(1), mainTurn(2, [CONCERN_ID])];
    expect(forwarded(shown, GOAL)).toEqual([]);
    // Same evidence keeps the addressed disposition.
    expect(forwarded([...shown, ownerRaise(3)], GOAL)).toEqual([]);
    // New evidence reopens the concern for the next consult.
    const withNewEvidence = ownerRaise(4);
    withNewEvidence.outcome!.concerns[0]!.evidence = "src/new-evidence.ts:12";
    expect(forwarded([...shown, withNewEvidence], GOAL)).toEqual([CONCERN_ID]);
  });

  it("keeps a subarchitect's shown set separate from the goal audience in lastShownSeqs", () => {
    const records = [ownerRaise(1), epicPack(2, [CONCERN_ID])];
    expect(lastShownSeqs(records, GOAL).has(CONCERN_ID)).toBe(false);
    expect(lastShownSeqs(records, EPIC).get(CONCERN_ID)).toBe(2);
  });

  it("hides the concern from its epic's later consults until a later raise with new evidence lands", () => {
    const shown = [ownerRaise(1), epicPack(2, [CONCERN_ID])];
    expect(forwarded(shown, EPIC, epicTasks)).toEqual([]);
    expect(forwarded([...shown, ownerRaise(3)], EPIC, epicTasks)).toEqual([]);
    const withNewEvidence = ownerRaise(4);
    withNewEvidence.outcome!.concerns[0]!.evidence = "src/new-evidence.ts:12";
    expect(forwarded([...shown, withNewEvidence], EPIC, epicTasks)).toEqual([
      CONCERN_ID,
    ]);
  });

  it("does not count a turn without an outcome or a carried set as showing it", () => {
    const unfinished = turn(2, {
      step: "architect",
      architect: "main",
      shownConcerns: [CONCERN_ID],
      outcome: undefined,
    });
    const legacy = turn(3, { step: "architect", architect: "main" });
    expect(forwarded([ownerRaise(1), unfinished], GOAL)).toEqual([CONCERN_ID]);
    expect(forwarded([ownerRaise(1), legacy], GOAL)).toEqual([CONCERN_ID]);
  });
});
