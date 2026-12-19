/**
 * The concern route's derivation-side rules: the fast-path predicate, the
 * follow-up duplicate, epic routing of a forwarded concern, the wave-end
 * gate's removal, and a forwarded debt leaving the register and the next
 * brief. Architect turn disposal lives in
 * concern-architect-turn-disposal.test.ts; dispatch-level trigger tests live in
 * concern-disposition-turn.test.ts, concern-disposition-turn-capacity.test.ts
 * and concern-disposition-turn-mid-iteration.test.ts.
 */

import { describe, expect, it } from "bun:test";
import { recordedConcernId } from "../../src/core/concerns.js";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { makeCause } from "../../src/kernel/cause.js";
import {
  type DerivedConcern,
  deriveConcerns,
} from "../../src/kernel/concern-dispositions.js";
import { forwardConcernId } from "../../src/kernel/concern-identities.js";
import { partitionConcerns } from "../../src/kernel/context-pack/misc.js";
import { derive, openDebts } from "../../src/kernel/derive.js";
import { stallStageNeeds } from "../../src/kernel/dispatch-holds.js";
import {
  blockingRaisers,
  concernsToJudge,
  debtsToJudge,
  isFastPathConcern,
} from "../../src/kernel/pm/holds.js";
import { STALL_ROUTES_STEP } from "../../src/kernel/pm.js";
import { scriptMeta } from "../../src/kernel/record.js";
import {
  CONCERN_ID,
  CONCERN_TEXT,
  raisedRecord,
  recordConcern,
  reopenedRecord,
} from "./concern-fixtures.js";
import { rec, task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";
import { writePlan } from "./steer-holds-helpers.js";

/** A raised-concern record for derivation tests. */
function raised(seq: number, slug: string) {
  return rec(seq, {
    slug,
    outcome: {
      status: "done",
      summary: "x",
      concerns: [
        { kind: "risk", calibration: "architect", text: CONCERN_TEXT },
      ],
      forward: [],
    } as never,
  });
}

/** Minimal derived concern for fast-path predicate tests. */
function derived(patch: Partial<DerivedConcern> = {}): DerivedConcern {
  return {
    id: CONCERN_ID,
    kind: "risk",
    calibration: "architect",
    text: CONCERN_TEXT,
    source: "alpha implement r1",
    occurrences: 1,
    raisers: [{ slug: "alpha", seq: 1 }],
    evidences: [],
    firstSeq: 1,
    lastSeq: 1,
    firstText: CONCERN_TEXT,
    firstCalibration: "architect",
    firstSource: "alpha implement r1",
    firstIteration: 1,
    ...patch,
  };
}

describe("fast-path predicate", () => {
  it("takes an upscope-kind concern always, even FYI with no dependents", () => {
    expect(
      isFastPathConcern(
        derived({ kind: "upscope", calibration: "fyi" }),
        new Set(),
      ),
    ).toBe(true);
  });

  it("takes a non-FYI concern whose raiser has a pending dependent", () => {
    expect(isFastPathConcern(derived(), new Set(["alpha"]))).toBe(true);
    expect(isFastPathConcern(derived(), new Set(["beta"]))).toBe(false);
  });

  it("leaves FYI and dependent-free concerns to the debounce", () => {
    expect(
      isFastPathConcern(derived({ calibration: "fyi" }), new Set(["alpha"])),
    ).toBe(false);
    expect(isFastPathConcern(derived(), new Set())).toBe(false);
  });

  it("takes a raiser as blocking only while it alone gates a pending dependent", () => {
    const snapshot = (
      betaStatus: string,
      joinDeps: string[] = ["alpha", "beta"],
    ) =>
      ({
        tasks: {
          alpha: { status: "ready" },
          beta: { status: betaStatus },
          join: { status: "pending", deps: joinDeps },
        },
      }) as unknown as Parameters<typeof blockingRaisers>[0];

    // join still waits on beta too: no sole gate.
    const gatedByBoth = snapshot("ready");
    expect(blockingRaisers(gatedByBoth).has("alpha")).toBe(false);
    expect(blockingRaisers(gatedByBoth).has("beta")).toBe(false);
    expect(isFastPathConcern(derived(), blockingRaisers(gatedByBoth))).toBe(
      false,
    );

    // beta merged: alpha alone gates the pending join.
    const gatedByAlphaAlone = snapshot("merged");
    expect(blockingRaisers(gatedByAlphaAlone).has("alpha")).toBe(true);
    expect(blockingRaisers(gatedByAlphaAlone).has("beta")).toBe(false);
    expect(
      isFastPathConcern(derived(), blockingRaisers(gatedByAlphaAlone)),
    ).toBe(true);

    // join depending only on the still-pending beta: alpha gates nothing.
    const gatedByBetaAlone = snapshot("ready", ["beta"]);
    expect(blockingRaisers(gatedByBetaAlone).has("alpha")).toBe(false);
    expect(
      isFastPathConcern(derived(), blockingRaisers(gatedByBetaAlone)),
    ).toBe(false);

    // separately, a ready dependent keeps its direct dep blocking.
    const gatedByReadyDependent = {
      tasks: {
        alpha: { status: "ready" },
        ready: { status: "ready", deps: ["alpha"] },
      },
    } as unknown as Parameters<typeof blockingRaisers>[0];
    expect(blockingRaisers(gatedByReadyDependent).has("alpha")).toBe(true);
    expect(
      isFastPathConcern(derived(), blockingRaisers(gatedByReadyDependent)),
    ).toBe(true);
  });
});

describe("follow-up re-raise in the derivation", () => {
  it("records a follow-up re-raising its own concern as a duplicate", () => {
    const followUp = task("fix-it", {
      source: "concern: 1",
      concerns: [CONCERN_ID],
    });
    const records = [raised(1, "alpha"), raised(2, "fix-it")];
    const { dispositions } = deriveConcerns(records, { tasks: [followUp] });
    expect(dispositions.get(CONCERN_ID)).toMatchObject({
      kind: "duplicate",
      of: CONCERN_ID,
      slug: "fix-it",
    });
  });

  it("keeps a plain fold owner's re-raise a task disposition", () => {
    const owner = task("owner", {
      source: "plan: demo",
      concerns: [CONCERN_ID],
    });
    const records = [raised(1, "alpha"), raised(2, "owner")];
    const { dispositions } = deriveConcerns(records, { tasks: [owner] });
    expect(dispositions.get(CONCERN_ID)).toMatchObject({
      kind: "task",
      slug: "owner",
    });
  });

  it("keeps a follow-up that does not re-raise its concern a task disposition", () => {
    const followUp = task("fix-it", {
      source: "concern: 1",
      concerns: [CONCERN_ID],
    });
    const { dispositions } = deriveConcerns([raised(1, "alpha")], {
      tasks: [followUp],
    });
    expect(dispositions.get(CONCERN_ID)).toMatchObject({
      kind: "task",
      slug: "fix-it",
    });
  });
});

describe("epic routing of a forwarded concern", () => {
  it("sends an epic-raised concern to its epic audience unchanged", () => {
    const tasks = [
      task("alpha", { epic: "alpha" }),
      task("beta", { epic: "beta" }),
    ];
    const records = [raised(1, "alpha")];
    const holds = [{ steer: CONCERN_ID, slugs: [] as string[], goal: false }];
    const { dispositions } = deriveConcerns(records, { tasks, holds });
    expect(dispositions.get(CONCERN_ID)?.kind).toBe("architect");
    const forEpic = (epic: string) =>
      partitionConcerns(records, {
        audience: { kind: "epic", epic },
        tasks,
        holds,
      }).open.map((concern) => concern.id);
    expect(forEpic("alpha")).toEqual([CONCERN_ID]);
    expect(forEpic("beta")).toEqual([]);
  });
});

describe("wave-end concerns gate", () => {
  it("spends a wave-end judgement at exhaustion, once per raise batch after a failure", async () => {
    const { repo, goal } = setupFlowRepo({});
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    try {
      writePlan(runtime);
      await writeTask(runtime, task("beta", { scope: ["beta.txt"] }));
      await recordConcern(runtime, "beta");
      await runtime.store.appendRecord(
        {
          iteration: 1,
          slug: "beta",
          step: "merge",
          round: 1,
          actor: "script",
        },
        { ok: true },
      );
      const needs = async (launchSeqAfter?: number) => {
        const records = await runtime.store.listRecords();
        const tasks = await runtime.store.listTasks();
        return stallStageNeeds(
          runtime,
          derive(tasks, records, runtime.configs.process.flows),
          records,
          tasks,
          1,
          launchSeqAfter,
        );
      };
      // beta merged: wave exhaustion — dispatch can fill no capacity, so the judgement is spent here.
      expect((await needs()).run).toBe(true);
      await writeTask(runtime, task("gamma", { scope: ["gamma.txt"] }));
      expect((await needs()).run).toBe(true);
      // A failed attempt is recorded: it owns this batch until a new raise.
      await runtime.store.appendRecord(scriptMeta(1, STALL_ROUTES_STEP), {
        ok: false,
        cause: makeCause("invalid-outcome", "ladder exhausted"),
      });
      const failureSeq = (await runtime.store.listRecords()).at(-1)!.seq;
      expect((await needs()).run).toBe(false);
      // Watermark at the failure seq: the failure precedes the launch, so a
      // resumed (pre-launch) launch re-runs the judgement.
      expect((await needs(failureSeq)).run).toBe(true);
      // Watermark before the failure seq: the failure falls inside the
      // launch, so the judgement stays suppressed.
      expect((await needs(failureSeq - 1)).run).toBe(false);
      await recordConcern(runtime, "beta");
      expect((await needs()).run).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});

describe("debt leave", () => {
  const DEBT_TEXT = "tidy the local helper";
  const records = [
    raisedRecord(1, "alpha", {
      kind: "debt",
      calibration: "architect",
      text: DEBT_TEXT,
      id: "r1#0",
    }),
  ];
  const identity = recordedConcernId({ kind: "debt", text: DEBT_TEXT });

  it("leaves a debt the PM forwarded in the register and out of the next brief", () => {
    expect(debtsToJudge(records, new Set()).map((debt) => debt.id)).toEqual([
      "r1#0",
    ]);
    expect(debtsToJudge(records, new Set(["r1#0"]))).toEqual([]);
    const { dispositions } = deriveConcerns(records, {
      holds: [{ steer: "r1#0" }],
    });
    expect(dispositions.get(identity)?.kind).toBe("architect");
    expect(openDebts(records).map((debt) => debt.id)).toEqual(["r1#0"]);
  });
});

describe("forwarded-by-id concern", () => {
  const originId = recordedConcernId({
    kind: "risk",
    text: CONCERN_TEXT,
  });
  const forwardedId = forwardConcernId(originId);
  const forwarded2Id = forwardConcernId(forwardedId);
  const raise = raisedRecord(1, "alpha", {
    kind: "risk",
    calibration: "architect",
    text: CONCERN_TEXT,
  });
  const pmForward = (seq: number, text: string) =>
    rec(seq, {
      slug: "pm",
      step: "pm",
      outcome: {
        status: "done",
        summary: "x",
        concerns: [],
        forward: [text],
      } as never,
    });
  const records = [raise, pmForward(2, originId)];
  const chained = [...records, pmForward(3, forwardedId)];

  it("lists origin and its forward incarnation while unjudged", () => {
    const ids = concernsToJudge(records, new Set()).map(
      (concern) => concern.id,
    );
    expect(ids.sort()).toEqual([forwardedId, originId].sort());
  });

  it("lists nothing once the origin id is judged, including a second forward link", () => {
    expect(concernsToJudge(records, new Set([originId]))).toEqual([]);
    expect(concernsToJudge(chained, new Set([originId]))).toEqual([]);
  });

  it("keeps origin and forward incarnation open for the architect under a bare hold", () => {
    const open = partitionConcerns(records, {
      holds: [{ steer: originId }],
    }).open.map((concern) => concern.id);
    expect(open).toContain(originId);
    expect(open).toContain(forwardedId);
  });

  it("retires origin, F1 and F2 from the pack under a closed origin hold, dismissing F2 as stale", () => {
    const holds = [{ steer: originId, closed: "stale" }];
    const open = partitionConcerns(chained, { holds }).open.map(
      (concern) => concern.id,
    );
    expect(open).toEqual([]);
    const { dispositions } = deriveConcerns(chained, { holds });
    expect(dispositions.get(forwarded2Id)).toMatchObject({
      kind: "dismissed",
      reason: "stale",
    });
  });

  it("passes origin, F1 and F2 into the pack under a bare hold on the origin, with F2 routed to the architect", () => {
    const holds = [{ steer: originId }];
    const open = partitionConcerns(chained, { holds }).open.map(
      (concern) => concern.id,
    );
    expect(open).toContain(originId);
    expect(open).toContain(forwardedId);
    expect(open).toContain(forwarded2Id);
    const { dispositions } = deriveConcerns(chained, { holds });
    expect(dispositions.get(forwarded2Id)?.kind).toBe("architect");
  });

  it("leaves an independent risk concern as the only pack entry under a closed origin hold", () => {
    const independentText = "the kangaroo escapes the enclosure";
    const independentId = recordedConcernId({
      kind: "risk",
      text: independentText,
    });
    const withIndependent = [
      ...chained,
      raisedRecord(4, "beta", {
        kind: "risk",
        calibration: "architect",
        text: independentText,
      }),
    ];
    const open = partitionConcerns(withIndependent, {
      holds: [{ steer: originId, closed: "stale" }],
    }).open.map((concern) => concern.id);
    expect(open).toEqual([independentId]);
  });

  it("leaves only F2 in the pack when the checker explicitly reopens F2 under a closed origin hold", () => {
    const reopened = [...chained, reopenedRecord(4, forwarded2Id)];
    const open = partitionConcerns(reopened, {
      holds: [{ steer: originId, closed: "stale" }],
    }).open.map((concern) => concern.id);
    expect(open).toEqual([forwarded2Id]);
  });

  it("reopens all three when the checker explicitly reopens the origin under a closed origin hold", () => {
    const reopened = [...chained, reopenedRecord(4, originId)];
    const open = partitionConcerns(reopened, {
      holds: [{ steer: originId, closed: "stale" }],
    }).open.map((concern) => concern.id);
    expect(open).toContain(originId);
    expect(open).toContain(forwardedId);
    expect(open).toContain(forwarded2Id);
    expect(open.sort()).toEqual([forwarded2Id, forwardedId, originId].sort());
  });
});
