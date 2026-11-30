import { describe, expect, it } from "bun:test";
import { FakeHarness } from "../../src/harness/fake/index.js";
import type { SessionRef } from "../../src/harness/types.js";
import { resumableSession } from "../../src/kernel/architect-session.js";
import { followUpSession } from "../../src/kernel/flow-context.js";
import { resumableRef } from "../../src/kernel/sessions.js";
import type { StepRecord } from "../../src/kernel/types.js";
import { rec, task } from "./helpers.js";
import { cleanupFlowRepo } from "./s2-helpers.js";
import { tierRuntime } from "./tier-fallback-helpers.js";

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
    });
  }
});
