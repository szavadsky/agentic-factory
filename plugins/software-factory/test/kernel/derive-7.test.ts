import { describe, expect, it } from "bun:test";
import { derive } from "../../src/kernel/derive.js";
import { implement } from "./derive-builders.js";
import { rec, script, task } from "./helpers.js";

function registerDerivePart56(): void {
  it("crash records no longer block resume: interrupted follows the decision and ready work", () => {
    const decision = rec(1, {
      slug: undefined,
      step: "architect",
      iteration: 1,
      outcome: {
        status: "done",
        summary: "continue",
        concerns: [],
        forward: [],
        decision: "continue",
      },
    });
    for (const stop of [
      { kind: "infra", cause: "crash", details: "worker died" },
      { kind: "infra", cause: "killed", details: "killed externally" },
      { kind: "infra", cause: "killed" },
    ] as const) {
      const records = [
        decision,
        rec(2, { iteration: 1, ok: false, stop, outcome: undefined }),
      ];
      expect(derive([task("a")], records).interrupted).toBe(true);
    }

    // Bare recovery crash still interrupts.
    const recovery = [
      decision,
      rec(2, {
        iteration: 1,
        ok: false,
        stop: { kind: "infra", cause: "crash" },
        outcome: undefined,
      }),
    ];
    expect(derive([task("a")], recovery).interrupted).toBe(true);

    // An ingestion-phase kill also interrupts.
    const killedIngestion = [
      script(1, {
        slug: undefined,
        step: "branch",
        iteration: 1,
        ok: true,
      }),
      rec(2, {
        slug: undefined,
        step: "architect",
        iteration: 1,
        ok: false,
        stop: { kind: "infra", cause: "killed" },
      }),
    ];
    expect(derive([task("a")], killedIngestion).interrupted).toBe(true);
  });
}

function registerDerivePart57(): void {
  const recoveryCrash = { kind: "infra", cause: "crash" } as const;
  const liveStop = {
    kind: "infra",
    cause: "crash",
    details: "worker died",
  } as const;
  const orphan = {
    reason: "record left unended by a dead launch",
    closedBy: "recovery",
    checkedAt: "1970-01-01T00:00:00.000Z",
  } as const;

  it("does not count a recovery-sealed agent crash toward crash-repeat strikes", () => {
    const recoverySealed = (seq: number) =>
      implement(seq, 1, {
        stop: recoveryCrash,
        outcome: undefined,
        ok: false,
        orphan,
      });
    const liveCrash = (seq: number) =>
      implement(seq, 1, { stop: liveStop, outcome: undefined, ok: false });

    const oneLive = derive([task("a")], [recoverySealed(1), liveCrash(2)]);
    expect(oneLive.tasks.a!.turns).toBe(1);
    expect(oneLive.tasks.a!.phase).toBe("implement");
    expect(oneLive.tasks.a!.pendingSignal).toBeUndefined();

    const sealedOnly = derive(
      [task("a")],
      [recoverySealed(1), recoverySealed(2)],
    );
    expect(sealedOnly.tasks.a!.turns).toBe(0);
    expect(sealedOnly.tasks.a!.phase).toBe("implement");
    expect(sealedOnly.tasks.a!.pendingSignal).toBeUndefined();

    const twoLive = derive(
      [task("a")],
      [recoverySealed(1), liveCrash(2), liveCrash(3)],
    );
    expect(twoLive.tasks.a!.turns).toBe(2);
    expect(twoLive.tasks.a!.phase).toBe("stopped-task-settler");
    expect(twoLive.tasks.a!.pendingSignal).toEqual({
      kind: "infra",
      evidence: "implement reported crash: worker died twice",
    });
  });

  it("does not count a recovery-sealed script crash toward crash-repeat strikes", () => {
    const oneLive = derive(
      [task("a")],
      [
        script(1, {
          step: "implement",
          ok: false,
          stop: recoveryCrash,
          orphan,
        }),
        script(2, { step: "implement", ok: false, stop: liveStop }),
      ],
    );
    expect(oneLive.tasks.a!.turns).toBe(1);
    expect(oneLive.tasks.a!.phase).toBe("implement");
    expect(oneLive.tasks.a!.pendingSignal).toBeUndefined();

    const sealedOnly = derive(
      [task("a")],
      [
        script(1, {
          step: "implement",
          ok: false,
          stop: recoveryCrash,
          orphan,
        }),
        script(2, {
          step: "implement",
          ok: false,
          stop: recoveryCrash,
          orphan,
        }),
      ],
    );
    expect(sealedOnly.tasks.a!.turns).toBe(0);
    expect(sealedOnly.tasks.a!.pendingSignal).toBeUndefined();
  });

  it("does not count a recovery-sealed checks crash but keeps the pending gate", () => {
    const prefix = [
      implement(1),
      script(2, { step: "checks", ok: false, stop: recoveryCrash, orphan }),
      script(3, { step: "checks", ok: false, stop: liveStop }),
    ];
    const oneLive = derive([task("a")], prefix);
    expect(oneLive.tasks.a!.turns).toBe(2);
    expect(oneLive.tasks.a!.phase).toBe("checks");
    expect(oneLive.tasks.a!.pendingSignal).toBeUndefined();

    const twoLive = derive(
      [task("a")],
      [...prefix, script(4, { step: "checks", ok: false, stop: liveStop })],
    );
    expect(twoLive.tasks.a!.turns).toBe(3);
    expect(twoLive.tasks.a!.phase).toBe("stopped-task-settler");
    expect(twoLive.tasks.a!.pendingSignal).toEqual({
      kind: "infra",
      evidence: "checks reported crash: worker died twice",
    });
  });
}

describe("derive", () => {
  registerDerivePart56();

  registerDerivePart57();
});
