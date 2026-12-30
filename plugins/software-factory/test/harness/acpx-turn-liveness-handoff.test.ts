/**
 * The same wedges behind a kernel turn: a silent or externally killed primary
 * acpx prompt hands off to its configured fallback, and the record names the
 * tier that ended it.
 */

import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import type { Harness } from "../../src/harness/types.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { boundaryTarget } from "../../src/kernel/flow-context.js";
import { waitForCondition, waitForPids } from "../helpers/process.js";
import { makeTmp } from "../helpers/tmp.js";
import { runtimeFor } from "../kernel/agent-runtime-fixtures.js";
import { outcome } from "../kernel/test-env.js";
import {
  kill,
  orphanedStdioScript,
  PromptChildHarness,
  SILENT_SCRIPT,
  SURVIVOR_SCRIPT,
  vars,
} from "./acpx-turn-liveness-fixtures.js";

function fallbackHandoff(): void {
  it("hands a silent primary turn to its configured fallback and records the tier", async () => {
    const root = makeTmp("acpx-liveness-chain-");
    try {
      const script = path.join(root, "silent.js");
      fs.writeFileSync(script, SILENT_SCRIPT);
      const fake = new FakeHarness({ id: "fake" });
      const runtime = runtimeFor(fake, root);
      runtime.harnesses = new Map<string, Harness>([
        [
          "silent-acpx",
          new PromptChildHarness(
            "silent-acpx",
            script,
            path.join(root, "sessions"),
          ),
        ],
        ["fake", fake],
      ]);
      runtime.configs.run.aliases.architect = {
        harness: "silent-acpx",
        model: "silent-model",
        fallbacks: [{ harness: "fake", model: "fake-architect" }],
      };
      await runtime.store.ensureLayout();
      const planPath = path.join(runtime.store.goalDir, "plan.md");
      fs.writeFileSync(planPath, "# Plan\n", "utf8");
      fake.script(
        (req, ctx) => {
          fs.appendFileSync(planPath, "\n## decided\n");
          ctx.writeOutcome(
            outcome({ summary: "fallback ran", decision: "done" }),
          );
          return fakeTurnResult(req);
        },
        { fallback: true },
      );

      const timeouts = { responseMs: 0, noProgressMs: 100, abortMs: 60_000 };
      const started = Date.now();
      const result = await runAgentTurn(runtime, {
        target: boundaryTarget(runtime, "architect"),
        cwd: root,
        meta: { iteration: 1, step: "architect", round: 1 },
        vars: { ...vars, plan_path: planPath },
        expectation: "architect",
        timeouts,
      });

      expect(fake.calls).toHaveLength(1);
      expect(result.outcome?.status).toBe("done");
      expect(result.outcome?.summary).toBe("fallback ran");
      expect(result.record.attempts?.map((attempt) => attempt.harness)).toEqual(
        ["silent-acpx", "fake"],
      );
      expect(result.record.attempts?.[0]?.stop).toMatchObject({
        kind: "infra",
        cause: "timeout",
        details: expect.stringMatching(
          /^no-progress timeout 100ms exceeded \(probe: unprobeable: the run has no session to steer; last progress \d+s ago\)$/,
        ),
      });
      // The record file, not only the in-memory result, names the failed tier.
      const persisted = (await runtime.store.listRecords()).at(-1);
      expect(persisted?.attempts?.[0]?.stop).toMatchObject({
        kind: "infra",
        cause: "timeout",
      });
      expect(persisted?.stop).toEqual({ kind: "done" });
      // The abort wall is the only meaningful clock: reaping may trail it on a slow host.
      expect(Date.now() - started).toBeLessThan(timeouts.abortMs);
    } finally {
      removeTreeSync(root);
    }
  });
}

function selfKilledTurn(): void {
  it("ends an externally killed turn promptly with a record", async () => {
    const root = makeTmp("acpx-kill-chain-");
    let cliPid: number | undefined;
    let survivorPid: number | undefined;
    const pendingRuns: Promise<unknown>[] = [];
    try {
      const survivorScript = path.join(root, "survivor.js");
      fs.writeFileSync(survivorScript, SURVIVOR_SCRIPT);
      const survivorPidFile = path.join(root, "survivor.pid");
      const cliPidFile = path.join(root, "cli.pid");
      const script = path.join(root, "leader.js");
      fs.writeFileSync(
        script,
        orphanedStdioScript(survivorPidFile, survivorScript, cliPidFile),
      );
      const fake = new FakeHarness({ id: "fake" });
      const runtime = runtimeFor(fake, root);
      const harness = new PromptChildHarness(
        "acpx-kill",
        script,
        path.join(root, "sessions"),
      );
      runtime.harnesses = new Map<string, Harness>([
        ["acpx-kill", harness],
        ["fake", fake],
      ]);
      runtime.configs.run.aliases.architect = {
        harness: "acpx-kill",
        model: "kill-model",
        fallbacks: [{ harness: "fake", model: "fake-architect" }],
      };
      await runtime.store.ensureLayout();
      const planPath = path.join(runtime.store.goalDir, "plan.md");
      fs.writeFileSync(planPath, "# Plan\n", "utf8");
      fake.script(
        (req, ctx) => {
          fs.appendFileSync(planPath, "\n## decided\n");
          ctx.writeOutcome(
            outcome({ summary: "fallback after kill", decision: "done" }),
          );
          return fakeTurnResult(req);
        },
        { fallback: true },
      );

      const timeouts = { responseMs: 0, noProgressMs: 0, abortMs: 60_000 };
      const started = Date.now();
      const pending = runAgentTurn(runtime, {
        target: boundaryTarget(runtime, "architect"),
        cwd: root,
        meta: { iteration: 1, step: "architect", round: 1 },
        vars: { ...vars, plan_path: planPath },
        expectation: "architect",
        timeouts,
      });
      pendingRuns.push(pending);
      await waitForCondition(
        () => harness.pids.size > 0,
        "the prompt child pid",
      );
      const leaderPid = [...harness.pids.values()][0]?.pid;
      if (leaderPid === undefined) throw new Error("prompt child pid missing");
      [survivorPid] = await waitForPids(survivorPidFile);
      [cliPid] = await waitForPids(cliPidFile);
      // Kill only the leader: the detached survivor keeps the stdio pipes.
      process.kill(leaderPid, "SIGTERM");
      const result = await Promise.race([
        pending,
        Bun.sleep(timeouts.abortMs).then(() => undefined),
      ]);
      if (result === undefined) {
        throw new Error("the turn did not resolve after the external kill");
      }
      const persisted = (await runtime.store.listRecords()).at(-1);
      if (process.platform === "win32") {
        expect(result.outcome?.status).toBe("done");
        expect(fake.calls).toHaveLength(1);
        expect(result.record.attempts?.[0]?.stop).toMatchObject({
          kind: "infra",
          cause: "crash",
        });
        expect(persisted?.attempts?.[0]?.stop).toMatchObject({
          kind: "infra",
          cause: "crash",
        });
        const persistedCrash = persisted?.attempts?.[0]?.stop;
        if (persistedCrash?.kind !== "infra") {
          throw new Error("expected a persisted infra stop");
        }
        // The killed leader is the wrapper, which leaves no CLI exit report;
        // the crash names the real CLI child and its unknown exit status.
        expect(persistedCrash.details).toContain(`cli pid ${cliPid}`);
        expect(persistedCrash.details).not.toContain(`cli pid ${leaderPid}`);
        expect(persistedCrash.details).toContain(
          "hidden-console wrapper exited before reporting the harness exit",
        );
        expect(persisted?.stop).toEqual({ kind: "done" });
      } else {
        // POSIX SIGTERM without a result is the caller's cancellation; the
        // turn still resolves and is recorded instead of waiting for close.
        expect(result.record.stop).toEqual({ kind: "cancelled" });
        expect(persisted?.stop).toEqual({ kind: "cancelled" });
      }
      // The abort wall is the only meaningful clock: reaping may trail it on a slow host.
      expect(Date.now() - started).toBeLessThan(timeouts.abortMs);
    } finally {
      kill(survivorPid);
      kill(cliPid);
      await Promise.all(pendingRuns.map((run) => run.catch(() => {})));
      removeTreeSync(root);
    }
  });
}

describe("acpx turn liveness handoff", () => {
  selfKilledTurn();
  fallbackHandoff();
});
