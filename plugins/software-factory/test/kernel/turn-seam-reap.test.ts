import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { newSeamId } from "../../src/core/seam-marker.js";
import { reapGateProcesses } from "../../src/core/seam-processes.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import type { Harness } from "../../src/harness/types.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { boundaryTarget } from "../../src/kernel/flow-context.js";
import {
  cleanupOwned,
  ownedState,
  seamEnv,
  spawnObservedSleeper,
  spawnOwnedLiveSeam,
  waitDead,
  waitForOwnedIdentity,
  waitOwnedDead,
  type OwnedProcess,
} from "../helpers/process.js";
import { makeTmp } from "../helpers/tmp.js";
import { runtimeFor } from "./agent-runtime-fixtures.js";
import { agentVars, NoReapHarness } from "./turn-seam-reap-helpers.js";

// These cases prove env-marker stray reap (FakeHarness reapSeamStrays matches FACTORY_SEAM markers); the Windows process table exposes no environment (src/core/os/windows.ts), so marker reap finds nothing there by design and Windows turn cleanup is covered by the acpx/omp stub cases instead.
describe("turn seam reap", () => {
  it.skipIf(process.platform === "win32")(
    "reaps a fake turn's detached sleep before settle, sparing a live seam",
    async () => {
      const root = makeTmp("turn-seam-fake-");
      const dir = path.join(root, "wt");
      fs.mkdirSync(dir, { recursive: true });
      const fake = new FakeHarness({ id: "fake" });
      const runtime = runtimeFor(fake, root);
      await runtime.store.ensureLayout();
      const planPath = path.join(runtime.store.goalDir, "plan.md");
      fs.writeFileSync(planPath, "# Plan\n", "utf8");

      const liveSeam = await spawnOwnedLiveSeam(dir);

      let stray: OwnedProcess | undefined;
      let strayObservedLive = false;
      let settleSawDead = false;
      let settleSawLive = false;
      fake.script(async (req, ctx) => {
        stray = await spawnObservedSleeper({
          cwd: req.cwd,
          env: seamEnv(newSeamId()),
          lifetimeMs: 120_000,
        });
        strayObservedLive = ownedState(stray) === "owned";
        ctx.writeOutcome({
          status: "done",
          summary: "ok",
        });
        return fakeTurnResult(req, { usage: { in: 5 } });
      });

      try {
        const result = await runAgentTurn(runtime, {
          target: boundaryTarget(runtime, "architect"),
          cwd: dir,
          meta: { iteration: 1, step: "architect", round: 1 },
          vars: { ...agentVars, plan_path: planPath },
          expectation: "any",
          settle: async () => {
            settleSawDead =
              stray !== undefined && (await waitDead([stray.pid])).length === 0;
            settleSawLive = ownedState(liveSeam.target) === "owned";
            return {};
          },
        });
        expect(result.outcome?.status).toBe("done");
        expect(strayObservedLive).toBe(true);
        if (stray === undefined) {
          throw new Error(
            "turn seam fixture: stray was not spawned and observed live",
          );
        }
        expect(await waitOwnedDead([stray])).toEqual([]);
        expect(settleSawDead).toBe(true);
        expect(settleSawLive).toBe(true);
        expect(ownedState(liveSeam.target)).toBe("owned");
      } finally {
        liveSeam.release();
        cleanupOwned([liveSeam.target, stray]);
        await reapGateProcesses(dir);
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it.skipIf(process.platform === "win32")(
    "reaps a non-reaping harness's stray through the kernel backstop",
    async () => {
      const root = makeTmp("turn-seam-noreap-");
      const dir = path.join(root, "wt");
      fs.mkdirSync(dir, { recursive: true });
      const noreap = new NoReapHarness();
      const fake = new FakeHarness({ id: "fake" });
      const runtime = runtimeFor(fake, root);
      (runtime.harnesses as Map<string, Harness>).set("noreap", noreap);
      runtime.configs.run.aliases.architect = {
        harness: "noreap",
        model: "noreap-model",
      };
      await runtime.store.ensureLayout();
      const planPath = path.join(runtime.store.goalDir, "plan.md");
      fs.writeFileSync(planPath, "# Plan\n", "utf8");

      const liveSeam = await spawnOwnedLiveSeam(dir);
      let stray: OwnedProcess | undefined;

      try {
        const result = await runAgentTurn(runtime, {
          target: boundaryTarget(runtime, "architect"),
          cwd: dir,
          meta: { iteration: 1, step: "architect", round: 1 },
          vars: { ...agentVars, plan_path: planPath },
          expectation: "any",
        });
        expect(result.outcome?.status).toBe("done");
        stray = await waitForOwnedIdentity(path.join(dir, "noreap-stray.json"));
        expect(stray.pid).not.toBe(liveSeam.target.pid);
        expect(await waitOwnedDead([stray])).toEqual([]);
        expect(ownedState(liveSeam.target)).toBe("owned");
      } finally {
        liveSeam.release();
        cleanupOwned([liveSeam.target, stray]);
        await reapGateProcesses(dir);
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it.skipIf(process.platform === "win32")(
    "reaps a fake infra turn's stray",
    async () => {
      const root = makeTmp("turn-seam-infra-");
      const dir = path.join(root, "wt");
      fs.mkdirSync(dir, { recursive: true });
      const fake = new FakeHarness({ id: "fake" });
      const runtime = runtimeFor(fake, root);
      await runtime.store.ensureLayout();
      const planPath = path.join(runtime.store.goalDir, "plan.md");
      fs.writeFileSync(planPath, "# Plan\n", "utf8");

      let stray: OwnedProcess | undefined;
      let strayObservedLive = false;
      const liveSeam = await spawnOwnedLiveSeam(dir);
      fake.script(async (req) => {
        stray = await spawnObservedSleeper({
          cwd: req.cwd,
          env: seamEnv(newSeamId()),
          lifetimeMs: 120_000,
        });
        strayObservedLive = ownedState(stray) === "owned";
        return fakeTurnResult(req, {
          stop: { kind: "infra", cause: "crash" },
          usage: { in: 1 },
        });
      });

      try {
        const result = await runAgentTurn(runtime, {
          target: boundaryTarget(runtime, "architect"),
          cwd: dir,
          meta: { iteration: 1, step: "architect", round: 1 },
          vars: { ...agentVars, plan_path: planPath },
          expectation: "architect",
        });
        expect(result.record.stop?.kind).toBe("infra");
        expect(strayObservedLive).toBe(true);
        if (stray === undefined) {
          throw new Error(
            "turn seam fixture: stray was not spawned and observed live",
          );
        }
        expect(await waitOwnedDead([stray])).toEqual([]);
        expect(ownedState(liveSeam.target)).toBe("owned");
      } finally {
        liveSeam.release();
        cleanupOwned([liveSeam.target, stray]);
        await reapGateProcesses(dir);
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
    30_000,
  );
});
