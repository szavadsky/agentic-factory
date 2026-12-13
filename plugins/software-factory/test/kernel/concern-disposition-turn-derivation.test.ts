/**
 * The concern route's derivation-side rules: the fast-path predicate, the
 * follow-up duplicate, epic routing of a forwarded concern, and the wave-end
 * gate's removal. Dispatch-level trigger tests live in
 * concern-disposition-turn.test.ts.
 */

import { describe, expect, it } from "bun:test";
import { recordedConcernId } from "../../src/core/concerns.js";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { makeCause } from "../../src/kernel/cause.js";
import {
  type DerivedConcern,
  deriveConcerns,
  undisposedConcerns,
} from "../../src/kernel/concern-dispositions.js";
import {
  forwardedConcerns,
  partitionConcerns,
} from "../../src/kernel/context-pack/misc.js";
import { derive, openDebts } from "../../src/kernel/derive.js";
import { isFastPathConcern } from "../../src/kernel/dispatch-concerns.js";
import { stallStageNeeds } from "../../src/kernel/dispatch-holds.js";
import { debtsToJudge } from "../../src/kernel/pm/holds.js";
import { STALL_ROUTES_STEP } from "../../src/kernel/pm.js";
import { scriptMeta } from "../../src/kernel/record.js";
import {
  CONCERN_ID,
  CONCERN_TEXT,
  recordConcern,
  raisedRecord,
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

describe("architect turn disposal", () => {
  const ID = recordedConcernId({ kind: "risk", text: CONCERN_TEXT });

  function evidencedRaise(
    seq: number,
    slug: string,
    evidence: string,
    patch: Record<string, unknown> = {},
  ) {
    return rec(seq, {
      slug,
      outcome: {
        status: "done",
        summary: "x",
        concerns: [
          {
            kind: "risk",
            calibration: "architect",
            text: CONCERN_TEXT,
            evidence,
            ...patch,
          },
        ],
        forward: [],
      } as never,
    });
  }

  function turn(seq: number, patch: Record<string, unknown> = {}) {
    return rec(seq, {
      slug: undefined,
      outcome: {
        status: "done",
        summary: "turn",
        concerns: [],
        forward: [],
      } as never,
      ...patch,
    });
  }

  const mainTurn = (seq: number, shownConcerns: string[]) =>
    turn(seq, { step: "architect", architect: "main", shownConcerns });
  const subTurn = (seq: number, epic: string, shownConcerns: string[]) =>
    turn(seq, { step: "subarchitect", architect: epic, shownConcerns });

  it("drops a shown concern from the next pack and reopens only on new evidence", () => {
    const raise = evidencedRaise(1, "alpha", "src/retry.ts:10");
    const arch = mainTurn(2, [ID]);
    expect(partitionConcerns([raise]).open.map((c) => c.id)).toEqual([ID]);
    expect(partitionConcerns([raise, arch]).open).toEqual([]);
    expect(deriveConcerns([raise, arch]).dispositions.get(ID)).toMatchObject({
      kind: "addressed",
      factSeq: 2,
    });
    const same = evidencedRaise(3, "beta", "src/retry.ts:10");
    expect(partitionConcerns([raise, arch, same]).open).toEqual([]);
    const reopened = evidencedRaise(4, "gamma", "src/retry.ts:99");
    const open = partitionConcerns([raise, arch, same, reopened]).open;
    expect(open.map((c) => c.id)).toEqual([ID]);
    expect(open[0]?.occurrences).toBe(3);
  });

  it("leaves debt and owner-calibrated concerns travelling", () => {
    const debt = rec(1, {
      slug: "alpha",
      outcome: {
        status: "done",
        summary: "x",
        concerns: [
          {
            kind: "debt",
            calibration: "architect",
            text: "the shim hides the clock",
            evidence: "src/shim.ts",
          },
        ],
        forward: [],
      } as never,
    });
    const owner = evidencedRaise(2, "alpha", "src/retry.ts:10", {
      calibration: "owner",
    });
    const debtId = recordedConcernId({
      kind: "debt",
      text: "the shim hides the clock",
    });
    const records = [debt, owner, mainTurn(3, [ID, debtId])];
    const texts = undisposedConcerns(records)
      .map((c) => c.text)
      .sort();
    expect(texts).toEqual(["the shim hides the clock", CONCERN_TEXT].sort());
    const { dispositions } = deriveConcerns(records);
    expect(dispositions.get(ID)).toBeUndefined();
    expect(
      dispositions.get(
        recordedConcernId({ kind: "debt", text: "the shim hides the clock" }),
      ),
    ).toBeUndefined();
  });

  it("keeps a shown failing-gate concern open and lets a PM hold close dismiss it", () => {
    const red = rec(1, {
      slug: undefined,
      step: "tester",
      actor: "script",
      alias: undefined,
      model: undefined,
      checks: [
        {
          name: "e2e",
          ok: false,
          summary: "1 failing",
          output: "",
          fingerprint: "fp-sum",
          details: {
            findings: [
              {
                check: "e2e",
                tool: "regex",
                file: "a.test.ts",
                severity: "error",
                message: "boom",
                fingerprint: "fp-a",
              },
            ],
          },
        },
      ],
      outcome: {
        status: "done",
        summary: "slow gates",
        concerns: [
          {
            kind: "risk",
            calibration: "architect",
            text: "slow gate e2e is red",
            evidence: "e2e",
          },
        ],
        forward: [],
      } as never,
    });
    const carried = partitionConcerns([red]).open.map((concern) => concern.id);
    const records = [red, mainTurn(2, carried)];
    const id = carried[0] ?? "";
    expect(id).not.toBe("");
    expect(deriveConcerns(records).dispositions.get(id)).toBeUndefined();

    const hold = { steer: id, closed: "the gate was removed", closedSeq: 1 };
    expect(undisposedConcerns(records, [], [hold])).toEqual([]);
    expect(
      deriveConcerns(records, { holds: [hold] }).dispositions.get(id),
    ).toMatchObject({ kind: "dismissed", reason: "the gate was removed" });
  });

  it("settles a forward line at the turn and a bare re-raise does not reopen it", () => {
    const forwardRaise = (seq: number, line: string) =>
      rec(seq, {
        slug: "alpha",
        outcome: {
          status: "done",
          summary: "x",
          concerns: [],
          forward: [line],
        } as never,
      });
    const texts = (records: Parameters<typeof forwardedConcerns>[0]) =>
      forwardedConcerns(records).map((c) => c.text);
    const fwd = forwardRaise(1, "watch the cache warm-up");
    expect(texts([fwd])).toEqual(["watch the cache warm-up"]);
    expect(
      texts([
        fwd,
        mainTurn(2, [
          recordedConcernId({
            kind: "forward",
            text: "watch the cache warm-up",
          }),
        ]),
      ]),
    ).toEqual([]);
    expect(
      texts([
        fwd,
        mainTurn(2, [
          recordedConcernId({
            kind: "forward",
            text: "watch the cache warm-up",
          }),
        ]),
        forwardRaise(3, "watch the cache warm-up"),
      ]),
    ).toEqual([]);
  });

  it("only the recipient settles an epic concern", () => {
    const tasks = [
      task("alpha", { epic: "alpha" }),
      task("beta", { epic: "beta" }),
    ];
    const epicAlpha = (records: Parameters<typeof partitionConcerns>[0]) =>
      partitionConcerns(records, {
        audience: { kind: "epic", epic: "alpha" },
        tasks,
        holds: [],
      }).open.map((c) => c.id);
    const raise = evidencedRaise(1, "alpha", "src/retry.ts:10");
    expect(epicAlpha([raise])).toEqual([ID]);
    expect(epicAlpha([raise, mainTurn(2, [])])).toEqual([ID]);
    expect(epicAlpha([raise, mainTurn(2, []), subTurn(3, "beta", [])])).toEqual(
      [ID],
    );
    expect(
      epicAlpha([
        raise,
        mainTurn(2, []),
        subTurn(3, "beta", []),
        subTurn(4, "alpha", [ID]),
      ]),
    ).toEqual([]);
  });

  it("a subarchitect upward raise waits for the main turn", () => {
    const alphaTask = task("alpha", { epic: "alpha" });
    const betaTask = task("beta", { epic: "beta" });
    const goalPack = (records: Parameters<typeof partitionConcerns>[0]) =>
      partitionConcerns(records, {
        audience: { kind: "goal" },
        tasks: [alphaTask, betaTask],
        holds: [],
      }).open.map((c) => c.id);
    const subRaise = rec(1, {
      step: "subarchitect",
      architect: "alpha",
      slug: undefined,
      outcome: {
        status: "done",
        summary: "x",
        concerns: [
          {
            kind: "risk",
            calibration: "architect",
            text: CONCERN_TEXT,
            evidence: "src/retry.ts:10",
          },
        ],
        forward: [],
      } as never,
    });
    expect(goalPack([subRaise])).toEqual([ID]);
    expect(goalPack([subRaise, subTurn(2, "alpha", [])])).toEqual([ID]);
    expect(
      goalPack([subRaise, subTurn(2, "alpha", []), mainTurn(3, [ID])]),
    ).toEqual([]);
  });

  it("an architect's own new concern travels until the next turn", () => {
    const own = turn(1, {
      step: "architect",
      architect: "main",
      outcome: {
        status: "done",
        summary: "x",
        concerns: [
          {
            kind: "risk",
            calibration: "architect",
            text: CONCERN_TEXT,
            evidence: "src/retry.ts:10",
          },
        ],
        forward: [],
      } as never,
    });
    expect(partitionConcerns([own]).open.map((c) => c.id)).toEqual([ID]);
    expect(partitionConcerns([own, mainTurn(2, [ID])]).open).toEqual([]);
  });
});

describe("wave-end concerns gate", () => {
  it("spends a wave-end judgement only when work waits, once per raise batch after a failure", async () => {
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
      const needs = async () => {
        const records = await runtime.store.listRecords();
        const tasks = await runtime.store.listTasks();
        return stallStageNeeds(
          runtime,
          derive(tasks, records, runtime.configs.process.flows),
          records,
          tasks,
          1,
        );
      };
      // beta merged: nothing pending or ready remains, so no judgement is spent.
      expect((await needs()).run).toBe(false);
      await writeTask(runtime, task("gamma", { scope: ["gamma.txt"] }));
      expect((await needs()).run).toBe(true);
      // A failed attempt is recorded: it owns this batch until a new raise.
      await runtime.store.appendRecord(scriptMeta(1, STALL_ROUTES_STEP), {
        ok: false,
        cause: makeCause("invalid-outcome", "ladder exhausted"),
      });
      expect((await needs()).run).toBe(false);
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
