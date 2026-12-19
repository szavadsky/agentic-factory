import { describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { hostOs } from "../../src/core/os/index.js";
import { newSeamId } from "../../src/core/seam-marker.js";
import { reapGateProcesses } from "../../src/core/seam-processes.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import type { Harness } from "../../src/harness/types.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { boundaryTarget } from "../../src/kernel/flow-context.js";
import { seamEnv, spawnLiveSeam, waitDead } from "../helpers/process.js";
import { makeTmp } from "../helpers/tmp.js";
import { runtimeFor } from "./agent-runtime-fixtures.js";
import {
  agentVars,
  killGroupBestEffort,
  NoReapHarness,
} from "./turn-seam-reap-helpers.js";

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

      const { pid: livePid, release: releaseLive } = spawnLiveSeam(dir);

      let strayPid = 0;
      let settleSawDead = false;
      let settleSawLive = false;
      fake.script((req, ctx) => {
        const child = spawn("sleep", ["10"], {
          cwd: req.cwd,
          detached: true,
          stdio: "ignore",
          env: seamEnv(newSeamId()),
        });
        child.unref();
        strayPid = child.pid!;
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
            settleSawDead = !(await waitDead([strayPid])).includes(strayPid);
            settleSawLive = hostOs().isProcessAlive(livePid);
            return {};
          },
        });
        expect(result.outcome?.status).toBe("done");
        expect(strayPid).toBeGreaterThan(1);
        expect(await waitDead([strayPid])).toEqual([]);
        expect(settleSawDead).toBe(true);
        expect(settleSawLive).toBe(true);
        expect(hostOs().isProcessAlive(livePid)).toBe(true);
      } finally {
        releaseLive();
        killGroupBestEffort(livePid);
        killGroupBestEffort(strayPid);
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

      try {
        const result = await runAgentTurn(runtime, {
          target: boundaryTarget(runtime, "architect"),
          cwd: dir,
          meta: { iteration: 1, step: "architect", round: 1 },
          vars: { ...agentVars, plan_path: planPath },
          expectation: "any",
        });
        expect(result.outcome?.status).toBe("done");
        const strayPid = Number(
          fs.readFileSync(path.join(dir, "noreap-stray.pid"), "utf8").trim(),
        );
        expect(await waitDead([strayPid])).toEqual([]);
      } finally {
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

      let strayPid = 0;
      fake.script((req) => {
        const child = spawn("sleep", ["10"], {
          cwd: req.cwd,
          detached: true,
          stdio: "ignore",
          env: seamEnv(newSeamId()),
        });
        child.unref();
        strayPid = child.pid!;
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
        expect(await waitDead([strayPid])).toEqual([]);
      } finally {
        killGroupBestEffort(strayPid);
        await reapGateProcesses(dir);
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
    30_000,
  );
});
