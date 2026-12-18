import { describe, expect, it } from "bun:test";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import type { SessionRef } from "../../src/harness/types.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { resumableSession } from "../../src/kernel/architect-session.js";
import {
  followUpSession,
  resolveTurn,
  trivialResumeSession,
} from "../../src/kernel/flow-context.js";
import { resumableRef } from "../../src/kernel/sessions.js";
import type { StepRecord } from "../../src/kernel/types.js";
import { rec, task } from "./helpers.js";
import { cleanupFlowRepo, makeRuntime, setupFlowRepo } from "./s2-helpers.js";
import { outcome } from "./test-env.js";
import {
  BASE_ALIASES,
  implementerVars,
  tierRuntime,
} from "./tier-fallback-helpers.js";

function sessionOn(harness: string, model: string, cwd: string): SessionRef {
  return {
    harness,
    id: "s-1",
    cwd,
    model: { id: model },
    lastRequestStartedAt: new Date().toISOString(),
    retentionTier: "short",
    compacted: true,
  };
}

async function setup(caps?: { resumeAcrossModels: boolean }) {
  const t = await tierRuntime({ harness: "a", model: "ma" });
  const harness = caps ? new FakeHarness({ id: "a", caps }) : t.a;
  return { ...t, harness };
}

describe("resume across models on one harness", () => {
  it("task-flow/PM path resumes the compacted session on another model", async () => {
    const t = await setup();
    try {
      const prior = sessionOn("a", "ma", t.runtime.paths.goalCheckout);
      const ref = await resumableRef(
        t.runtime,
        prior,
        { harness: t.harness, model: { id: "mb" } },
        "pm",
      );
      expect(ref).toBe(prior);
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });

  it("architect path resumes the compacted session on another model", async () => {
    const t = await setup();
    try {
      const prior = sessionOn("a", "ma", t.runtime.paths.goalCheckout);
      const records = [
        { step: "architect", session: prior, endedAt: "now", seq: 1 },
      ] as unknown as StepRecord[];
      const ref = await resumableSession(
        t.runtime,
        records,
        (r) => r.step === "architect",
        { harness: t.harness, model: { id: "mb" } },
        "architect",
      );
      expect(ref).toBe(prior);
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });

  it("starts de novo when the harness reports it cannot switch models", async () => {
    const t = await setup({ resumeAcrossModels: false });
    try {
      const prior = sessionOn("a", "ma", t.runtime.paths.goalCheckout);
      const target = { harness: t.harness, model: { id: "mb" } };
      expect(
        await resumableRef(t.runtime, prior, target, "pm"),
      ).toBeUndefined();
      expect(
        await resumableRef(
          t.runtime,
          prior,
          { harness: t.harness, model: { id: "ma" } },
          "pm",
        ),
      ).toBe(prior);
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });

  it("a session from another harness on the same model resumes across a portability edge", async () => {
    const t = await setup();
    try {
      t.runtime.configs.run.portability = [{ from: "b", to: "a" }];
      const prior = sessionOn("b", "ma", t.runtime.paths.goalCheckout);
      expect(
        await resumableRef(
          t.runtime,
          prior,
          { harness: t.harness, model: { id: "ma" } },
          "pm",
        ),
      ).toBe(prior);
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });

  it("a session from another harness on the same model starts de novo without a portability edge", async () => {
    const t = await setup();
    try {
      const prior = sessionOn("b", "ma", t.runtime.paths.goalCheckout);
      expect(
        await resumableRef(
          t.runtime,
          prior,
          { harness: t.harness, model: { id: "ma" } },
          "pm",
        ),
      ).toBeUndefined();
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });

  it("a session from another harness on a different model starts de novo even across a portability edge", async () => {
    const t = await setup();
    try {
      t.runtime.configs.run.portability = [{ from: "b", to: "a" }];
      const prior = sessionOn("b", "mb", t.runtime.paths.goalCheckout);
      expect(
        await resumableRef(
          t.runtime,
          prior,
          { harness: t.harness, model: { id: "ma" } },
          "pm",
        ),
      ).toBeUndefined();
    } finally {
      cleanupFlowRepo(t.repo);
    }
  });

  it("starts de novo when the recorded session directory is gone", async () => {
    const t = await setup();
    try {
      const cwd = t.runtime.paths.goalCheckout;
      const target = { harness: t.harness, model: { id: "ma" } };
      const gone = {
        ...sessionOn("a", "ma", cwd),
        dir: path.join(t.repo.dir, "pruned-session-home"),
      };
      expect(await resumableRef(t.runtime, gone, target, "pm")).toBeUndefined();
      const present = { ...gone, dir: t.repo.dir };
      expect(await resumableRef(t.runtime, present, target, "pm")).toBe(
        present,
      );
    } finally {
      cleanupFlowRepo(t.repo);
    }
  }, 60_000);
});

const sharedResumeRuleCases: {
  name: string;
  prior: { harness: string; model: string };
  target: { harness: string; model: string };
  caps?: { resumeAcrossModels: boolean };
  edges?: { from: string; to: string }[];
  resumes: boolean;
}[] = [
  {
    name: "a same-harness model switch the harness carries",
    prior: { harness: "a", model: "ma" },
    target: { harness: "a", model: "mb" },
    resumes: true,
  },
  {
    name: "a same-harness model switch the harness cannot carry",
    prior: { harness: "a", model: "ma" },
    target: { harness: "a", model: "mb" },
    caps: { resumeAcrossModels: false },
    resumes: false,
  },
  {
    name: "a portable cross-harness resume on the same model",
    prior: { harness: "b", model: "mb" },
    target: { harness: "a", model: "mb" },
    edges: [{ from: "b", to: "a" }],
    resumes: true,
  },
  {
    name: "a portable cross-harness model switch",
    prior: { harness: "b", model: "mb" },
    target: { harness: "a", model: "ma" },
    edges: [{ from: "b", to: "a" }],
    resumes: false,
  },
  {
    name: "a non-portable cross-harness resume",
    prior: { harness: "b", model: "mb" },
    target: { harness: "a", model: "mb" },
    resumes: false,
  },
];

describe("one resume rule for the architect and the task-flow follow-up", () => {
  for (const rule of sharedResumeRuleCases) {
    it(rule.name, async () => {
      const t = await setup(rule.caps);
      try {
        if (rule.edges) t.runtime.configs.run.portability = rule.edges;
        const checkout = t.runtime.paths.goalCheckout;
        const prior = sessionOn(rule.prior.harness, rule.prior.model, checkout);
        const harness = rule.target.harness === "a" ? t.harness : t.b;
        const model = { id: rule.target.model };

        const architect = await resumableSession(
          t.runtime,
          [
            rec(1, {
              step: "architect",
              alias: "architect",
              session: prior,
            }),
          ],
          (r) => r.step === "architect",
          { harness, model },
          "architect",
        );
        const flow = await followUpSession(
          t.runtime,
          task("task"),
          {
            prompt: "implementer",
            alias: "implementer",
            harness,
            model,
            tiers: [{ harness, model }],
            tierOffset: 0,
          },
          "implement",
          { iteration: 2, round: 1 },
          [
            rec(2, {
              slug: "task",
              step: "implement",
              alias: "implementer",
              session: prior,
            }),
          ],
          checkout,
        );

        const expected = rule.resumes ? prior.id : undefined;
        expect([flow?.id, architect?.id]).toEqual([expected, expected]);
      } finally {
        cleanupFlowRepo(t.repo);
      }
    }, 60_000);
  }
});

type SharedRuleCase = (typeof sharedResumeRuleCases)[number];

/** Implementer and front both run the case's target; the front's boundary step names the front alias. */
async function ruleRuntime(rule: SharedRuleCase) {
  const alias = { harness: rule.target.harness, model: rule.target.model };
  const { repo, goal } = setupFlowRepo({
    semaphores: [{ name: "overall", max: 2 }],
    limits: { overallSemaphore: "overall" },
    aliases: { ...BASE_ALIASES, implementer: alias, front: alias },
    process: { boundary: { front: { prompt: "front", alias: "front" } } },
  });
  const a = new FakeHarness({ id: "a", caps: rule.caps });
  const b = new FakeHarness({ id: "b" });
  const target = rule.target.harness === "a" ? a : b;
  target.script((req, ctx) => {
    ctx.writeOutcome(outcome({ summary: "done" }));
    return fakeTurnResult(req);
  });
  const runtime = await makeRuntime(repo, goal, { a, b });
  if (rule.edges) runtime.configs.run.portability = rule.edges;
  return { repo, runtime, target };
}

describe("one resume rule for the chain and the trivial resume", () => {
  for (const rule of sharedResumeRuleCases) {
    for (const via of ["session", "droppedSession"] as const) {
      it(`${rule.name}: chain ${via === "session" ? "same-turn current" : "prior"} session`, async () => {
        const t = await ruleRuntime(rule);
        try {
          const prior = sessionOn(
            rule.prior.harness,
            rule.prior.model,
            t.repo.dir,
          );
          await runAgentTurn(t.runtime, {
            target: resolveTurn(t.runtime, "implementer", "implementer"),
            cwd: t.repo.dir,
            meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
            vars: implementerVars,
            expectation: "any",
            [via]: prior,
          });
          expect(t.target.calls).toHaveLength(1);
          expect(t.target.calls[0]!.session?.id).toBe(
            rule.resumes ? prior.id : undefined,
          );
        } finally {
          cleanupFlowRepo(t.repo);
        }
      }, 60_000);
    }

    it(`${rule.name}: trivial front and fix turns`, async () => {
      const t = await ruleRuntime(rule);
      try {
        // The front session lives in the goal checkout, the trivial turn runs
        // elsewhere: the trivial paths never compare cwds.
        const prior = sessionOn(rule.prior.harness, rule.prior.model, "/front");
        const front = {
          iteration: 1,
          round: 1,
          actor: "agent" as const,
          alias: "front",
          model: { id: rule.prior.model },
        };
        await t.runtime.store.appendRecord(
          { ...front, step: "front" },
          { session: prior },
        );
        await t.runtime.store.appendRecord(
          { ...front, slug: "tiny", step: "implement" },
          { session: prior },
        );
        const records = await t.runtime.store.listRecords();
        const taskFile = task("tiny", { flow: "just-implement" });

        for (const isFix of [false, true]) {
          const resumed = await trivialResumeSession(
            t.runtime,
            taskFile,
            records,
            isFix,
          );
          // first trivial turn resumes the front's session (foreign), a fix turn resumes its own (plain)
          if (rule.resumes)
            expect(resumed).toEqual(
              isFix ? { session: prior } : { session: prior, foreign: true },
            );
          else {
            if (!("cause" in resumed)) throw new Error("expected a cause");
            expect(resumed.cause.kind).toBe("resume");
          }
        }
      } finally {
        cleanupFlowRepo(t.repo);
      }
    }, 60_000);
  }
});
