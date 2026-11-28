import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import type { SessionRef } from "../../src/harness/types.js";
import { storePlanBulletBaseline } from "../../src/kernel/pm/plan-bullets.js";
import { cleanupFlowRepo, makeRuntime, setupFlowRepo } from "./s2-helpers.js";

const SESSION: SessionRef = {
  harness: "fake",
  id: "session-goal",
  cwd: "/tmp/checkout",
  model: { id: "fake-pm" },
  lastRequestStartedAt: "2026-01-02T03:04:05.000Z",
  retentionTier: "short",
  compacted: false,
};

const PLANS = [{ rel: "plan.md", text: "# Plan\n\n- alpha — Create alpha.\n" }];

function readSessions(file: string): { session?: SessionRef } {
  return JSON.parse(fs.readFileSync(file, "utf8")) as { session?: SessionRef };
}

describe("plan session storage", () => {
  it("writes a PM session handle under the records root, not the iteration file", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const runtime = await makeRuntime(repo, goal, {});
      await storePlanBulletBaseline(runtime, 1, PLANS, [], SESSION);

      const iteration = fs.readFileSync(
        path.join(runtime.store.goalDir, "iterations/1/plan-bullets.json"),
        "utf8",
      );
      expect(iteration).toContain('"plans"');
      expect(iteration).not.toContain("session-goal");

      const sessionsFile = path.join(
        runtime.store.recordsDir,
        "plan-sessions/1.json",
      );
      expect(readSessions(sessionsFile).session?.id).toBe("session-goal");
      expect(sessionsFile.startsWith(runtime.store.goalDir)).toBe(false);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});
