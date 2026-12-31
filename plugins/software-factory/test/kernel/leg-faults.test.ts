import { describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { logger } from "../../src/core/logger.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { countOutcomeRepairs } from "../../src/harness/usage.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import {
  isFaultDown,
  recordEmptyDelivery,
} from "../../src/kernel/fault-policy.js";
import { resolveTurn } from "../../src/kernel/flow-context.js";
import { tierFailed, tierKey } from "../../src/kernel/tier-latch.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
import { runtimeFor } from "./agent-runtime-fixtures.js";
import { outcome } from "./test-env.js";

const implementerVars = {
  task_path: "/g/tasks/a.md",
  report_path: "",
  front_pack: "",
  worktree: "/wt/a",
  resume_note: "",
  setup_command: "none",
  gate_commands: "none",
  base_gates: "not recorded",
  findings: "",
};

async function setup() {
  const root = makeTmp("factory-leg-faults-");
  const fake = new FakeHarness({ id: "fake" });
  const runtime = runtimeFor(fake, root);
  await runtime.store.ensureLayout();
  return { root, fake, runtime };
}

function targetFor(
  runtime: KernelRuntime,
  fake: FakeHarness,
  models: string[],
) {
  return {
    ...resolveTurn(runtime, "implementer", "implementer"),
    tiers: models.map((id) => ({ harness: fake, model: { id } })),
  };
}

function runTurn(
  runtime: KernelRuntime,
  root: string,
  fake: FakeHarness,
  slug: string,
  models: string[],
  repairTurns?: number,
) {
  return runAgentTurn(runtime, {
    target: targetFor(runtime, fake, models),
    cwd: root,
    meta: { iteration: 1, slug, step: "implement", round: 1 },
    vars: implementerVars,
    expectation: "any",
    ...(repairTurns !== undefined ? { repairTurns } : {}),
  });
}

describe("last-leg and single-leg empty-delivery faults", () => {
  it("marks a single leg faulty after three tasks without delivering and skips calling it on the fourth", async () => {
    const { root, fake, runtime } = await setup();
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      fake.script((req) => fakeTurnResult(req, { text: "nothing" }), {
        fallback: true,
      });
      for (const slug of ["t1", "t2", "t3"]) {
        const res = await runTurn(runtime, root, fake, slug, ["fake-a"]);
        expect(res.outcome?.status).toBe("failed");
      }
      const leg = { harness: fake, model: { id: "fake-a" } };
      expect(isFaultDown(runtime, "turn", tierKey(leg))).toBe(true);
      expect(tierFailed(runtime, leg)).toBe(false);
      const warns = warn.mock.calls.filter(([msg]) =>
        String(msg).includes("marked turn"),
      );
      expect(warns).toHaveLength(1);
      expect(String(warns[0]?.[0])).toContain("no next leg");
      expect(String(warns[0]?.[0])).not.toContain("replaced by next leg");

      const callsBefore = fake.calls.length;
      const fourth = await runTurn(runtime, root, fake, "t4", ["fake-a"]);
      expect(fake.calls).toHaveLength(callsBefore);
      expect(fourth.record.stop).toMatchObject({
        kind: "infra",
        cause: "unavailable",
        details: expect.stringContaining("marked down"),
      });
      expect(
        fourth.record.stop?.kind === "infra" ? fourth.record.stop.details : "",
      ).not.toContain("quota pools are exhausted");
    } finally {
      warn.mockRestore();
      removeTreeSync(root);
    }
  });

  it("counts a single leg even when repairTurns is zero", async () => {
    const { root, fake, runtime } = await setup();
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      fake.script((req) => fakeTurnResult(req, { text: "nothing" }), {
        fallback: true,
      });
      for (const slug of ["z1", "z2", "z3"]) {
        const res = await runTurn(runtime, root, fake, slug, ["fake-a"], 0);
        expect(res.outcome?.status).toBe("failed");
      }
      expect(fake.calls).toHaveLength(3);
      expect(
        isFaultDown(
          runtime,
          "turn",
          tierKey({ harness: fake, model: { id: "fake-a" } }),
        ),
      ).toBe(true);
    } finally {
      warn.mockRestore();
      removeTreeSync(root);
    }
  });

  it("counts both legs when the last leg of a chain also fails to deliver", async () => {
    const { root, fake, runtime } = await setup();
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      fake.script((req) => fakeTurnResult(req, { text: "nothing" }), {
        fallback: true,
      });
      for (const slug of ["c1", "c2", "c3"]) {
        const res = await runTurn(runtime, root, fake, slug, [
          "fake-a",
          "fake-b",
        ]);
        expect(res.outcome?.status).toBe("failed");
      }
      const legA = { harness: fake, model: { id: "fake-a" } };
      const legB = { harness: fake, model: { id: "fake-b" } };
      expect(isFaultDown(runtime, "turn", tierKey(legA))).toBe(true);
      expect(isFaultDown(runtime, "turn", tierKey(legB))).toBe(true);
      expect(tierFailed(runtime, legA)).toBe(true);
      expect(tierFailed(runtime, legB)).toBe(false);

      const callsBefore = fake.calls.length;
      const fourth = await runTurn(runtime, root, fake, "c4", [
        "fake-a",
        "fake-b",
      ]);
      expect(fake.calls).toHaveLength(callsBefore);
      expect(fourth.record.stop).toMatchObject({
        kind: "infra",
        cause: "unavailable",
        details: expect.stringContaining("marked down"),
      });
    } finally {
      warn.mockRestore();
      removeTreeSync(root);
    }
  });
});

describe("empty turns (no usage and no output)", () => {
  it("fails over to the next leg and spends no reminder when the first leg returns empty", async () => {
    const { root, fake, runtime } = await setup();
    try {
      fake.script(
        (req, ctx) => {
          if (req.model.id === "fake-a") return fakeTurnResult(req);
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "delivered by fallback",
            }),
          );
          return fakeTurnResult(req);
        },
        { fallback: true },
      );

      const res = await runTurn(runtime, root, fake, "e1", [
        "fake-a",
        "fake-b",
      ]);
      expect(fake.calls).toHaveLength(2);
      expect(fake.calls.map((c) => c.model.id)).toEqual(["fake-a", "fake-b"]);
      expect(res.outcome?.summary).toBe("delivered by fallback");
      expect(res.record.asks).toBeUndefined();
      expect(res.record.repairFindings).toBeUndefined();
      expect(res.record.launchKind).toBe("glitch");
      expect(countOutcomeRepairs(res.record.attempts)).toBe(0);
      expect(res.record.attempts?.[0]?.stop).toMatchObject({
        kind: "infra",
        cause: "glitch",
      });
    } finally {
      removeTreeSync(root);
    }
  });

  it("stops as glitch with zero reminders when every leg in a chain returns empty", async () => {
    const { root, fake, runtime } = await setup();
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      fake.script((req) => fakeTurnResult(req), { fallback: true });
      const res = await runTurn(runtime, root, fake, "e2", [
        "fake-a",
        "fake-b",
      ]);
      expect(fake.calls).toHaveLength(2);
      expect(res.outcome).toBeUndefined();
      expect(res.record.stop).toMatchObject({
        kind: "infra",
        cause: "glitch",
      });
      expect(res.record.asks).toBeUndefined();
      expect(res.record.repairFindings).toBeUndefined();
      expect(res.record.launchKind).toBe("glitch");
      expect(countOutcomeRepairs(res.record.attempts)).toBe(0);
    } finally {
      warn.mockRestore();
      removeTreeSync(root);
    }
  });

  it("retries a single leg once de novo and spares both reminder and fault mark when the retry delivers", async () => {
    const { root, fake, runtime } = await setup();
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const leg = { harness: fake, model: { id: "fake-a" } };
      recordEmptyDelivery(runtime, leg, "prev-1");
      recordEmptyDelivery(runtime, leg, "prev-2");

      let calls = 0;
      fake.script(
        (req, ctx) => {
          calls += 1;
          if (calls === 1) return fakeTurnResult(req);
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "recovered on retry",
            }),
          );
          return fakeTurnResult(req);
        },
        { fallback: true },
      );

      const res = await runTurn(runtime, root, fake, "e3", ["fake-a"]);
      expect(fake.calls).toHaveLength(2);
      expect(fake.calls[1]!.session).toBeUndefined();
      expect(res.outcome?.summary).toBe("recovered on retry");
      expect(res.record.asks).toBeUndefined();
      expect(res.record.repairFindings).toBeUndefined();
      expect(countOutcomeRepairs(res.record.attempts)).toBe(0);
      expect(isFaultDown(runtime, "turn", tierKey(leg))).toBe(false);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      removeTreeSync(root);
    }
  });

  it("marks a single leg down after three tasks of repeated empty turns", async () => {
    const { root, fake, runtime } = await setup();
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      fake.script((req) => fakeTurnResult(req), { fallback: true });
      for (const slug of ["se1", "se2", "se3"]) {
        const res = await runTurn(runtime, root, fake, slug, ["fake-a"]);
        expect(res.outcome).toBeUndefined();
        expect(res.record.stop).toMatchObject({
          kind: "infra",
          cause: "glitch",
        });
        expect(res.record.asks).toBeUndefined();
        expect(res.record.repairFindings).toBeUndefined();
      }
      // Each of the three tasks retried once de novo (6 calls total).
      expect(fake.calls).toHaveLength(6);
      const leg = { harness: fake, model: { id: "fake-a" } };
      expect(isFaultDown(runtime, "turn", tierKey(leg))).toBe(true);

      const fourth = await runTurn(runtime, root, fake, "se4", ["fake-a"]);
      expect(fake.calls).toHaveLength(6);
      expect(fourth.record.stop).toMatchObject({
        kind: "infra",
        cause: "unavailable",
        details: expect.stringContaining("marked down"),
      });
    } finally {
      warn.mockRestore();
      removeTreeSync(root);
    }
  });

  it("still spends a reminder when a turn reports usage or writes a malformed outcome", async () => {
    const { root, fake, runtime } = await setup();
    try {
      // Usage reported, no text, no outcome -> reminder, not empty glitch.
      fake.script((req) =>
        fakeTurnResult(req, { usage: { in: 100, out: 10 } }),
      );
      fake.script((req, ctx) => {
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "delivered after usage reminder",
          }),
        );
        return fakeTurnResult(req);
      });
      const withUsage = await runTurn(runtime, root, fake, "u1", ["fake-a"]);
      expect(withUsage.record.asks).toEqual(["outcome"]);
      expect(withUsage.outcome?.summary).toBe("delivered after usage reminder");

      // Zero usage, malformed outcome file -> reminder, not empty glitch.
      fake.script((req) => {
        fs.writeFileSync(req.outcomePath!, "status: [unclosed\n", "utf8");
        return fakeTurnResult(req);
      });
      fake.script((req, ctx) => {
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "delivered after yaml reminder",
          }),
        );
        return fakeTurnResult(req);
      });
      const malformed = await runTurn(runtime, root, fake, "u2", ["fake-a"]);
      expect(malformed.record.asks).toEqual(["outcome"]);
      expect(malformed.outcome?.summary).toBe("delivered after yaml reminder");
    } finally {
      removeTreeSync(root);
    }
  });

  it("still spends a reminder when a zero-usage, empty-text turn leaves worktree edits", async () => {
    const { root, fake, runtime } = await setup();
    try {
      const repoDir = path.join(root, "wt");
      fs.mkdirSync(repoDir, { recursive: true });
      const git = (args: string[]) =>
        Bun.spawnSync(["git", ...args], { cwd: repoDir });
      git(["init"]);
      git(["config", "user.email", "test@example.com"]);
      git(["config", "user.name", "Test"]);
      fs.writeFileSync(path.join(repoDir, "seed.txt"), "seed\n", "utf8");
      git(["add", "seed.txt"]);
      git(["commit", "-m", "seed"]);

      fake.script((req) => {
        fs.writeFileSync(path.join(req.cwd!, "edit.txt"), "work\n", "utf8");
        return fakeTurnResult(req);
      });
      fake.script((req, ctx) => {
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "finished after edit reminder",
          }),
        );
        return fakeTurnResult(req);
      });

      const res = await runAgentTurn(runtime, {
        target: targetFor(runtime, fake, ["fake-a"]),
        cwd: repoDir,
        meta: { iteration: 1, slug: "w1", step: "implement", round: 1 },
        vars: implementerVars,
        expectation: "any",
      });
      expect(res.record.asks).toEqual(["outcome"]);
      expect(res.outcome?.summary).toBe("finished after edit reminder");
    } finally {
      removeTreeSync(root);
    }
  });

  it("retries an empty repair turn without spending another reminder and keeps the first attempt stop", async () => {
    const { root, fake, runtime } = await setup();
    try {
      fake.script((req) => fakeTurnResult(req, { text: "nothing" }));
      fake.script((req) => fakeTurnResult(req));
      fake.script((req, ctx) => {
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "delivered after empty repair retry",
          }),
        );
        return fakeTurnResult(req);
      });

      const res = await runTurn(runtime, root, fake, "r1", ["fake-a"], 2);
      expect(fake.calls).toHaveLength(3);
      expect(res.outcome?.summary).toBe("delivered after empty repair retry");
      expect(res.record.asks).toEqual(["outcome"]);
      expect(res.record.attempts?.[0]?.stop).toEqual({ kind: "done" });
      expect(res.record.attempts?.[1]?.stop).toMatchObject({
        kind: "infra",
        cause: "glitch",
      });
      expect(res.record.attempts?.[2]?.stop).toEqual({ kind: "done" });
    } finally {
      removeTreeSync(root);
    }
  });
});
