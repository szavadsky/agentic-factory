import { describe, expect, it } from "bun:test";
import { FakeHarness } from "../../src/harness/fake/index.js";
import type { SessionRef } from "../../src/harness/types.js";
import { resumableSession } from "../../src/kernel/architect-session.js";
import { resumableRef } from "../../src/kernel/sessions.js";
import type { StepRecord } from "../../src/kernel/types.js";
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
