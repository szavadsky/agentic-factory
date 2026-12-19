/**
 * Architect turn disposal in the derivation: a concern shown in a turn's
 * pack settles, subject to the calibration, recipient and re-raise rules.
 * The other derivation-side rules live in
 * concern-disposition-turn-derivation.test.ts; dispatch-level trigger
 * tests live in concern-disposition-turn.test.ts,
 * concern-disposition-turn-capacity.test.ts and
 * concern-disposition-turn-mid-iteration.test.ts.
 */

import { describe, expect, it } from "bun:test";
import { recordedConcernId } from "../../src/core/concerns.js";
import {
  deriveConcerns,
  undisposedConcerns,
} from "../../src/kernel/concern-dispositions.js";
import {
  forwardedConcerns,
  partitionConcerns,
} from "../../src/kernel/context-pack/misc.js";
import { CONCERN_TEXT } from "./concern-fixtures.js";
import { rec, task } from "./helpers.js";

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

  it("keeps an identical re-raise of a non-gate concern dismissed by a PM hold close", () => {
    const records = [
      evidencedRaise(1, "alpha", "src/retry.ts:10"),
      evidencedRaise(2, "beta", "src/retry.ts:10"),
    ];
    const hold = { steer: ID, closed: "not worth fixing", closedSeq: 2 };
    expect(undisposedConcerns(records, [], [hold])).toEqual([]);
    expect(
      deriveConcerns(records, { holds: [hold] }).dispositions.get(ID),
    ).toMatchObject({ kind: "dismissed", reason: "not worth fixing" });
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
