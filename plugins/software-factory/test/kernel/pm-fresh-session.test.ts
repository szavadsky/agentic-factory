import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { runPm, runPmFlow } from "../../src/kernel/pm.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { simpleTask } from "./e2e-helpers.js";
import { whenTurn } from "./helpers.js";
import { pmRecords, setup, stateWith } from "./pm-delta-helpers.js";
import { cleanupFlowRepo, makeRuntime, setupFlowRepo } from "./s2-helpers.js";
import { outcome } from "./test-env.js";

async function stepSessionIds(
  runtime: KernelRuntime,
  step: string,
): Promise<(string | undefined)[]> {
  return (await runtime.store.listRecords())
    .filter((record) => record.step === step)
    .sort((a, b) => a.seq - b.seq)
    .map((record) => record.session?.id);
}

describe("PM derive fresh session policy", () => {
  it("starts the first derive of a new iteration fresh on the normal leg without compacting", async () => {
    const { root, runtime, fake } = await setup();
    const fallback = new FakeHarness({ id: "fb" });
    runtime.harnesses = new Map(runtime.harnesses).set("fb", fallback);
    runtime.configs.run.aliases.pm = {
      harness: "fake",
      model: "fake-pm",
      fallbacks: [{ harness: "fb", model: "fb-pm" }],
    };
    runtime.configs.process.freshSessionWhen = {
      pm: [{ newIteration: true }],
    };
    try {
      fake.script((req) =>
        fakeTurnResult(req, {
          stop: { kind: "infra", cause: "unavailable" },
        }),
      );
      fallback.script((req, ctx) => {
        ctx.writeOutcome(outcome({ summary: "first derive" }));
        return fakeTurnResult(req);
      });
      const state = stateWith({ alpha: "pending" });
      expect(
        (await runPm(runtime, { iteration: 1, state, cwd: root })).status,
      ).toBe("done");
      const first = (await pmRecords(runtime)).at(-1)!;
      expect(first.session?.harness).toBe("fb");
      expect(fallback.compactions).toEqual([]);

      fake.script((req, ctx) => {
        expect(req.session).toBeUndefined();
        expect(req.model.id).toBe("fake-pm");
        ctx.writeOutcome(outcome({ summary: "second derive" }));
        return fakeTurnResult(req);
      });
      expect(
        (await runPm(runtime, { iteration: 2, state, cwd: root })).status,
      ).toBe("done");
      expect(fake.calls).toHaveLength(2);
      expect(fake.calls[1]?.session).toBeUndefined();
      expect(fake.calls[1]?.model.id).toBe("fake-pm");
      expect(fallback.calls).toHaveLength(1);
      expect(fake.compactions).toEqual([]);
      expect(fallback.compactions).toEqual([]);
    } finally {
      removeTreeSync(root);
    }
  });

  it("reuses the same session on a same-iteration re-derive under the new-iteration rule", async () => {
    const { root, runtime, fake } = await setup();
    runtime.configs.process.freshSessionWhen = {
      pm: [{ newIteration: true }],
    };
    try {
      fake.script((req, ctx) => {
        ctx.writeOutcome(outcome({ summary: "first derive" }));
        return fakeTurnResult(req);
      });
      await runPm(runtime, {
        iteration: 1,
        state: stateWith({ alpha: "pending" }),
        cwd: root,
      });
      const first = (await pmRecords(runtime)).at(-1)!;

      fake.script((req, ctx) => {
        expect(req.session?.id).toBe(first.session?.id);
        ctx.writeOutcome(outcome({ summary: "re-derived" }));
        return fakeTurnResult(req);
      });
      expect(
        (
          await runPm(runtime, {
            iteration: 1,
            state: stateWith({ alpha: "pending" }),
            cwd: root,
          })
        ).status,
      ).toBe("done");
      expect(fake.compactions).toEqual([]);
    } finally {
      removeTreeSync(root);
    }
  });

  it("does not mistake a goal session copied by another epic for a current-iteration turn", async () => {
    const { root, runtime, fake } = await setup();
    try {
      runtime.configs.process.freshSessionWhen = {
        pm: [{ newIteration: true }],
      };
      fs.writeFileSync(
        path.join(runtime.store.goalDir, "epics", "auth.md"),
        "# Auth\n",
      );
      const state = stateWith({ alpha: "pending" });
      for (const [iteration, epic] of [
        [1, false],
        [2, true],
        [2, false],
      ] as const) {
        fake.script((req, ctx) => {
          ctx.writeOutcome(outcome());
          return fakeTurnResult(req);
        });
        const result = await runPm(runtime, {
          iteration,
          state,
          cwd: root,
          ...(epic ? { scope: { kind: "epic" as const, epic: "auth" } } : {}),
        });
        expect(result.status).toBe("done");
      }
      expect(fake.calls).toHaveLength(3);
      expect(fake.calls[2]!.session).toBeUndefined();
    } finally {
      removeTreeSync(root);
    }
  });

  it("keeps ladder retries independent and de novo under a fresh first rung", async () => {
    const { root, runtime, fake } = await setup();
    runtime.configs.process.freshSessionWhen = {
      pm: [{ newIteration: true }],
    };
    try {
      fake.script((req, ctx) => {
        ctx.writeOutcome(outcome({ summary: "first derive" }));
        return fakeTurnResult(req);
      });
      await runPm(runtime, {
        iteration: 1,
        state: stateWith({ alpha: "pending" }),
        cwd: root,
      });

      fake.script((req, ctx) => {
        expect(req.session).toBeUndefined();
        ctx.writeOutcome(
          outcome({ status: "blocked", summary: "first rung fails" }),
        );
        return fakeTurnResult(req);
      });
      fake.script((req, ctx) => {
        expect(req.session).toBeUndefined();
        expect(req.model.id).toBe("fake-pm");
        ctx.writeOutcome(outcome({ summary: "retry derives" }));
        return fakeTurnResult(req);
      });
      expect(
        (
          await runPm(runtime, {
            iteration: 2,
            state: stateWith({ alpha: "pending" }),
            cwd: root,
          })
        ).status,
      ).toBe("done");
      const last = (await pmRecords(runtime)).slice(-2);
      expect(last.map((record) => record.round)).toEqual([1, 2]);
      expect(last[0]?.session?.id).toBeDefined();
      expect(last[1]?.session?.id).toBeDefined();
      expect(last[0]?.session?.id).not.toBe(last[1]?.session?.id);
      expect(fake.compactions).toEqual([]);
    } finally {
      removeTreeSync(root);
    }
  });
});

/** A goal runtime with a custom PM step before the built-in derive step. */
async function customStepRuntime() {
  const { repo, goal } = setupFlowRepo({
    process: {
      pm: {
        steps: [
          { id: "preaudit", prompt: "pm", alias: "pm" },
          { id: "derive" },
        ],
      },
    },
  });
  const harness = new FakeHarness({ id: "fake" });
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  fs.writeFileSync(
    path.join(runtime.store.goalDir, "plan.md"),
    "# Plan\n\n- alpha — Create alpha.\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(runtime.store.tasks.dir, "alpha.md"),
    simpleTask("alpha", "alpha.txt"),
    "utf8",
  );
  return { repo, runtime, harness };
}

function scriptCustomFlow(
  harness: FakeHarness,
  seen: (string | undefined)[],
): void {
  harness.script(
    (req, ctx) => {
      seen.push(req.session?.id);
      ctx.writeOutcome(outcome({ summary: "audited" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "preaudit" }), fallback: true },
  );
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(outcome({ summary: "derived" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "pm" }), fallback: true },
  );
}

async function runCustomFlow(runtime: KernelRuntime, iteration: number) {
  return runPmFlow(runtime, {
    iteration,
    state: derive(
      await runtime.store.listTasks(),
      [],
      runtime.configs.process.flows,
    ),
    cwd: runtime.paths.goalCheckout,
  });
}

describe("custom PM step fresh session policy", () => {
  it("reuses and compacts a custom PM step by default when policy is unset", async () => {
    const { repo, runtime, harness } = await customStepRuntime();
    runtime.configs.process.freshSessionWhen = {};
    try {
      const seen: (string | undefined)[] = [];
      scriptCustomFlow(harness, seen);
      expect((await runCustomFlow(runtime, 1)).status).toBe("done");
      const first = (await stepSessionIds(runtime, "preaudit"))[0]!;
      expect(first).toBeDefined();
      expect(
        harness.compactions.filter((ref) => ref.id === first),
      ).toHaveLength(1);

      expect((await runCustomFlow(runtime, 2)).status).toBe("done");
      expect(seen).toEqual([undefined, first]);
      const preauditCalls = harness.calls.filter(
        (call) => fakeTurnIdentity(call).step === "preaudit",
      );
      expect(preauditCalls.at(-1)?.session?.id).toBe(first);
      expect((await stepSessionIds(runtime, "preaudit")).at(-1)).toBe(first);
      expect(preauditCalls.at(-1)?.session?.compacted).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("starts a custom PM step fresh on a new iteration when configured and skips compaction", async () => {
    const { repo, runtime, harness } = await customStepRuntime();
    runtime.configs.process.freshSessionWhen = {
      preaudit: [{ newIteration: true }],
      pm: [{ newIteration: true }],
    };
    try {
      const seen: (string | undefined)[] = [];
      scriptCustomFlow(harness, seen);
      expect((await runCustomFlow(runtime, 1)).status).toBe("done");
      const first = (await stepSessionIds(runtime, "preaudit"))[0];
      expect(first).toBeDefined();

      expect((await runCustomFlow(runtime, 2)).status).toBe("done");
      expect(seen).toEqual([undefined, undefined]);
      const sessions = await stepSessionIds(runtime, "preaudit");
      expect(sessions).toHaveLength(2);
      expect(sessions[1]).toBeDefined();
      expect(sessions[1]).not.toBe(first);
      expect(harness.compactions).toEqual([]);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});
