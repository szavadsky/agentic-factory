import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { recordedConcernId } from "../../src/core/concerns.js";
import {
  deriveConcerns,
  undisposedConcerns,
} from "../../src/kernel/concern-dispositions.js";
import {
  forwardedConcerns,
  openConcerns,
} from "../../src/kernel/context-pack.js";
import { forwardedPreviewLine } from "../../src/kernel/context-pack/bounds.js";
import { partitionDebts } from "../../src/kernel/derive.js";
import { holdsDir, readHolds } from "../../src/kernel/mailbox.js";
import { TECH_LEAD_STEP } from "../../src/kernel/plan-check.js";
import { openConcernBrief } from "../../src/kernel/pm/prompts-briefs.js";
import {
  concernsToJudge,
  debtsToJudge,
  standingMarks,
} from "../../src/kernel/pm/holds.js";
import { createFolderStore } from "../../src/kernel/store.js";
import type { ArtifactStore } from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
import { raised, reviewDismiss, TEXT } from "./concern-raise-fixtures.js";
import { rec } from "./helpers.js";
import { outcome } from "./test-env.js";

const RISK = { kind: "risk", text: TEXT };
const DEBT = { kind: "debt", text: "the shim hides the retry clock" };
const RISK_ID = recordedConcernId(RISK);

async function raise(
  store: ArtifactStore,
  concern: { kind: string; text: string },
  evidence?: string,
) {
  return store.appendRecord(
    {
      iteration: 1,
      slug: "alpha",
      step: "implement",
      round: 1,
      actor: "agent",
    },
    {
      ok: true,
      outcome: outcome({
        ending: { ending: "integrate" },
        summary: "shipped",
        concerns: [{ ...concern, ...(evidence ? { evidence } : {}) }],
      }),
    },
  );
}

/** A PM close written now: every record appended later ends after it. */
async function close(store: ArtifactStore, id: string): Promise<void> {
  await Bun.sleep(5);
  fs.mkdirSync(holdsDir(store), { recursive: true });
  fs.writeFileSync(
    path.join(holdsDir(store), `${id}.yaml`),
    yaml.stringify({ slugs: [], goal: false, closed: "fixed on head" }),
    "utf8",
  );
  await Bun.sleep(20);
}

/** What a restarted kernel reads: a new store over the same goal folder. */
async function restart(goalDir: string) {
  const store = createFolderStore(goalDir, undefined, {});
  return {
    records: await store.listRecords(),
    holds: (await readHolds(store)).holds,
  };
}

describe("a closed concern after a restart", () => {
  it("stands on the same or no evidence and reopens on new evidence for the PM to judge again", async () => {
    const goalDir = path.join(makeTmp("factory-concern-decided-"), "goal");
    const store = createFolderStore(goalDir, undefined, {});
    await raise(store, RISK, "src/retry.ts:10");
    await close(store, RISK_ID);
    await raise(store, RISK, "src/retry.ts:10");
    await raise(store, RISK);

    const same = await restart(goalDir);
    const kept = deriveConcerns(same.records, { holds: same.holds });
    expect(kept.concerns.get(RISK_ID)?.occurrences).toBe(3);
    expect(kept.dispositions.get(RISK_ID)).toMatchObject({
      kind: "dismissed",
      reason: "fixed on head",
    });
    expect(standingMarks(same.records, same.holds)).toEqual(new Set([RISK_ID]));
    expect(
      concernsToJudge(same.records, standingMarks(same.records, same.holds)),
    ).toEqual([]);

    await raise(store, RISK, "src/retry.ts:99");
    const fresh = await restart(goalDir);
    const marks = standingMarks(fresh.records, fresh.holds);
    expect(marks.has(RISK_ID)).toBe(false);
    const toJudge = concernsToJudge(fresh.records, marks);
    expect(toJudge.map((concern) => concern.id)).toEqual([RISK_ID]);

    // The PM's brief and the architect's pack both show the close it reopened.
    const decision = "reopened after dismissed: fixed on head";
    const judged = concernsToJudge(
      fresh.records,
      marks,
      [],
      undefined,
      fresh.holds,
    );
    expect(openConcernBrief(judged)).toContain(decision);
    const [forwarded] = forwardedConcerns(fresh.records, {
      holds: fresh.holds,
    });
    expect(forwardedPreviewLine(forwarded!, [], "status.json")).toContain(
      decision,
    );
  });

  it("puts a closed debt back in front of the PM with the close attached", async () => {
    const goalDir = path.join(makeTmp("factory-debt-decided-"), "goal");
    const store = createFolderStore(goalDir, undefined, {});
    await raise(store, DEBT, "src/shim.ts:1");
    const debtId = partitionDebts(await store.listRecords()).open[0]!.id!;
    await close(store, debtId);
    const closed = await restart(goalDir);
    expect(
      debtsToJudge(closed.records, standingMarks(closed.records, closed.holds)),
    ).toEqual([]);

    await raise(store, DEBT, "src/shim.ts:40");
    const fresh = await restart(goalDir);
    const marks = standingMarks(fresh.records, fresh.holds);
    expect(debtsToJudge(fresh.records, marks, [], fresh.holds)).toMatchObject([
      { id: debtId, earlier: "dismissed: fixed on head" },
    ]);
  });
});

describe("a dismissed debt", () => {
  it("returns to the register with the dismissal attached only on new evidence", async () => {
    const goalDir = path.join(makeTmp("factory-debt-dismissed-"), "goal");
    const store = createFolderStore(goalDir, undefined, {});
    await raise(store, DEBT, "src/shim.ts:1");
    // A last-call review may end without a verdict; without flows it still counts.
    await store.appendRecord(
      { iteration: 1, slug: "alpha", step: "review", round: 2, actor: "agent" },
      {
        ok: true,
        outcome: outcome({
          ending: {
            ending: "do-not-integrate",
            wrong: "the shim stays",
            wouldHelp: "a new seam",
          },
          summary: "last call",
          concerns: [{ ...DEBT, dismiss: "immaterial" }],
        }),
      },
    );
    await raise(store, DEBT, "src/shim.ts:1");
    expect(partitionDebts(await store.listRecords()).open).toEqual([]);

    await raise(store, DEBT, "src/shim.ts:40");
    expect(partitionDebts(await store.listRecords()).open).toMatchObject([
      { text: DEBT.text, earlier: "dismissed: immaterial" },
    ]);
  });

  it("counts a QA turn's dismissal when no flow names its step", () => {
    const raiseDebt = rec(1, {
      slug: "alpha",
      step: "implement",
      outcome: outcome({
        ending: { ending: "integrate" },
        concerns: [{ ...DEBT, evidence: "src/shim.ts:1" }],
      }),
    });
    const qaTurn = rec(2, {
      slug: "alpha",
      step: "checks",
      outcome: outcome({
        ending: { ending: "integrate" },
        qa: { verdict: "accept", findings: [] },
        concerns: [{ ...DEBT, dismiss: "immaterial" }],
      }),
    });
    expect(partitionDebts([raiseDebt, qaTurn]).open).toEqual([]);
  });
});

describe("a PM close made during a PM turn", () => {
  it("covers what the PM was shown and reopens on evidence raised during the turn", () => {
    const id = recordedConcernId({ kind: "risk", text: TEXT });
    const at = (ms: number) => new Date(ms).toISOString();
    const first = raised(1, "alpha", { evidence: "src/retry.ts:10" });
    first.startedAt = at(0);
    first.endedAt = at(100);
    const pmTurn = rec(2, {
      slug: undefined,
      step: "pm",
      startedAt: at(1000),
      endedAt: at(5000),
    });
    const during = raised(3, "beta", { evidence: "src/retry.ts:99" });
    during.startedAt = at(1500);
    during.endedAt = at(2000);
    const hold = { steer: id, closed: "fixed on head", closedAt: at(2500) };
    const overtaken = deriveConcerns([first, pmTurn, during], {
      holds: [hold],
    });
    expect(overtaken.dispositions.get(id)).toBeUndefined();
    expect(overtaken.concerns.get(id)?.earlier).toMatchObject({
      kind: "dismissed",
      reason: "fixed on head",
    });
    expect(overtaken.overtakenCloses.has(id)).toBe(true);
    expect(openConcerns([first, pmTurn, during], [], [hold])).toMatchObject([
      { id, earlier: "dismissed: fixed on head" },
    ]);

    const sameEvidence = raised(4, "beta", {
      evidence: "src/retry.ts:10",
    });
    sameEvidence.startedAt = at(3000);
    sameEvidence.endedAt = at(3500);
    const kept = deriveConcerns([first, pmTurn, sameEvidence], {
      holds: [hold],
    });
    expect(kept.dispositions.get(id)).toMatchObject({ kind: "dismissed" });
    expect(openConcerns([first, pmTurn, sameEvidence], [], [hold])).toEqual([]);
  });

  it("keeps a close made inside the turn even when the earlier record ended before it", () => {
    const id = recordedConcernId({ kind: "risk", text: TEXT });
    const at = (ms: number) => new Date(ms).toISOString();
    const shown = raised(1, "alpha", { evidence: "src/retry.ts:10" });
    shown.startedAt = at(0);
    shown.endedAt = at(500);
    const pmTurn = rec(2, {
      slug: undefined,
      step: "pm",
      startedAt: at(1000),
      endedAt: at(5000),
    });
    const hold = { steer: id, closed: "fixed on head", closedAt: at(2500) };
    const kept = deriveConcerns([shown, pmTurn], { holds: [hold] });
    expect(kept.dispositions.get(id)).toMatchObject({
      kind: "dismissed",
      reason: "fixed on head",
    });
    expect(kept.overtakenCloses.has(id)).toBe(false);
  });
});

describe("the decided-concern rule in record order", () => {
  it("keeps a dismissed concern, its evidence and the count across same and evidence-less re-raises", () => {
    const id = recordedConcernId({ kind: "risk", text: TEXT });
    const records = [
      raised(1, "alpha"),
      reviewDismiss(2, "alpha"),
      raised(3, "beta"),
      raised(4, "gamma", { evidence: undefined }),
    ];
    expect(openConcerns(records)).toEqual([]);
    expect(undisposedConcerns(records)).toEqual([]);
    const { concerns, dispositions } = deriveConcerns(records);
    expect(concerns.get(id)).toMatchObject({
      occurrences: 3,
      evidences: ["src/retry.ts:10"],
    });
    expect(dispositions.get(id)).toMatchObject({
      kind: "dismissed",
      seq: 2,
      reason: "immaterial",
    });
  });

  it("reopens a dismissed concern on new evidence with the decision attached, in record order", () => {
    const id = recordedConcernId({ kind: "risk", text: TEXT });
    const records = [
      raised(1, "alpha"),
      reviewDismiss(2, "alpha"),
      raised(3, "beta", { evidence: "yet another trace" }),
    ];
    // Derivation orders by seq, not by how the records are handed in.
    const reversed = [...records].reverse();
    expect(openConcerns(reversed)).toMatchObject([
      { id, occurrences: 2, earlier: "dismissed: immaterial" },
    ]);
    const { concerns, dispositions } = deriveConcerns(records);
    expect(dispositions.get(id)).toBeUndefined();
    expect(concerns.get(id)?.earlier).toMatchObject({
      kind: "dismissed",
      seq: 2,
    });
    // Dismissing again covers that evidence too.
    const again = [
      ...records,
      reviewDismiss(4, "beta"),
      raised(5, "alpha", { evidence: "yet another trace" }),
      raised(6, "alpha"),
    ];
    expect(openConcerns(again)).toEqual([]);
  });

  it("keeps a concern only a reviewer reported, already dismissed, in the history", () => {
    const id = recordedConcernId({ kind: "risk", text: TEXT });
    const records = [reviewDismiss(1, "alpha", { evidence: "src/seen.ts:3" })];
    const { concerns, dispositions } = deriveConcerns(records);
    expect(concerns.get(id)).toMatchObject({
      occurrences: 1,
      evidences: ["src/seen.ts:3"],
    });
    expect(dispositions.get(id)?.kind).toBe("dismissed");
    expect(
      openConcerns([
        ...records,
        raised(2, "beta", { evidence: "src/seen.ts:3" }),
      ]),
    ).toEqual([]);
  });

  it("keeps a global dismissal for an audience whose first raise came after it", () => {
    const records = [
      raised(1, "alpha"),
      reviewDismiss(2, "alpha"),
      raised(3, "beta"),
    ];
    const { concerns, dispositions } = deriveConcerns(records, {
      includeRaise: (record) => record.slug === "beta",
    });
    const id = recordedConcernId({ kind: "risk", text: TEXT });
    expect(concerns.get(id)?.occurrences).toBe(1);
    expect(dispositions.get(id)?.kind).toBe("dismissed");
  });

  it("applies the same rule to a tech-lead dismissal, a closed hold and a dropped follow-up", () => {
    const id = recordedConcernId({ kind: "risk", text: TEXT });
    const techLeadRecord = (seq: number) =>
      rec(seq, {
        slug: undefined,
        step: TECH_LEAD_STEP,
        outcome: outcome({
          planCheck: {
            verdict: "architect",
            evidence: [],
            followUps: [],
            concerns: [{ id, action: "dismiss", reason: "not real" }],
          },
        }),
      });
    const same = [raised(1, "alpha"), techLeadRecord(2), raised(3, "beta")];
    expect(openConcerns(same)).toEqual([]);
    expect(
      openConcerns([...same, raised(4, "beta", { evidence: "src/new.ts:1" })]),
    ).toMatchObject([{ id, occurrences: 3, earlier: "dismissed: not real" }]);

    const closedAt = new Date(Date.parse(same[0]!.endedAt!) + 1).toISOString();
    const hold = { steer: id, closed: "fixed on head", closedAt };
    const after = (evidence: string | undefined) => {
      const later = raised(3, "beta", { evidence });
      later.endedAt = new Date(Date.parse(closedAt) + 1).toISOString();
      return [raised(1, "alpha"), later];
    };
    for (const evidence of ["src/retry.ts:10", undefined]) {
      expect(openConcerns(after(evidence), [], [hold])).toEqual([]);
      expect(
        deriveConcerns(after(evidence), { holds: [hold] }).concerns.get(id)
          ?.occurrences,
      ).toBe(2);
    }
    expect(openConcerns(after("src/new.ts:1"), [], [hold])).toMatchObject([
      { id, earlier: "dismissed: fixed on head" },
    ]);
  });
});
