import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { AcpxHarness } from "../../src/harness/acpx/harness.js";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { boundaryTarget } from "../../src/kernel/flow-context.js";
import { createAcpxStub } from "../harness/acpx-stub.js";
import { leaseHoldNames } from "../helpers/lease-holds.js";
import { scaledWaitMs } from "../helpers/host-latency.js";
import { withLeaseDb } from "../helpers/lease-process.js";
import { writeStubExecutable } from "../helpers/stub-exe.js";
import { cleanupFlowRepo, makeRuntime, setupFlowRepo } from "./s2-helpers.js";

const SEMAPHORES_MODULE = path.resolve(
  import.meta.dir,
  "../../src/kernel/semaphores.ts",
);
const GATES_MODULE = path.resolve(import.meta.dir, "../../src/kernel/gates.ts");
const CONFIG_MODULE = path.resolve(
  import.meta.dir,
  "../../src/kernel/config.ts",
);
const SEMAPHORE_LEASES_MODULE = path.resolve(
  import.meta.dir,
  "../../src/kernel/semaphore-leases.ts",
);

const tempDirs: string[] = [];
const reposToClean: ReturnType<typeof setupFlowRepo>["repo"][] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    removeTreeSync(tempDirs.pop()!);
  }
  while (reposToClean.length > 0) cleanupFlowRepo(reposToClean.pop()!);
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("turn lease child binding", () => {
  it("binds the acpx prompt child so a cleared-env nested gate recognizes the turn lease", async () => {
    const dir = makeTempDir("turn-lease-bind-");
    const dbPath = path.join(dir, "leases.sqlite");
    const { repo, goal } = setupFlowRepo({
      git: false,
      semaphores: [
        { name: "overall", max: 1 },
        { name: "agent-sem", max: 1 },
      ],
      repoSemaphores: [{ name: "step-sem", max: 1 }],
      limits: { overallSemaphore: "overall" },
      harnessSemaphores: { "acpx-test": "agent-sem" },
      gates: [],
    });
    reposToClean.push(repo);
    const stub = createAcpxStub({
      modelBehaviors: {
        "fake-host/lamp-mini-free": {
          reply:
            "```yaml\nstatus: done\nsummary: observed\ndecision: done\n```",
        },
      },
    });
    const gateResult = path.join(dir, "gate-result.json");
    const wrapperResult = path.join(dir, "wrapper-result.json");
    const gateScript = path.join(dir, "gate.ts");
    fs.writeFileSync(
      gateScript,
      `
import fs from "node:fs";
import { loadConfigs } from ${JSON.stringify(CONFIG_MODULE)};
import { configuredSemaphoreLease } from ${JSON.stringify(SEMAPHORE_LEASES_MODULE)};
import { semaphoreLimits } from ${JSON.stringify(SEMAPHORES_MODULE)};
import { runDeclaredGate } from ${JSON.stringify(GATES_MODULE)};
const dbPath = ${JSON.stringify(dbPath)};
const hadToken = process.env.FACTORY_LEASE_TOKEN !== undefined;
const hadFile = process.env.FACTORY_LEASE_FILE !== undefined;
process.env.FACTORY_LEASE_DB = dbPath;
const cwd = process.cwd();
const configs = loadConfigs(cwd);
const started = Date.now();
const { check, res } = await runDeclaredGate(
  cwd,
  {
    id: "cleared-gate",
    command: "echo NESTED-CLEARED-OK",
    semaphores: ["step-sem"],
    timeoutSec: 10,
  },
  semaphoreLimits([{ name: "step-sem", max: 1 }]),
  undefined,
  undefined,
  undefined,
  1500,
  {
    declaredIn: configs.files?.repo,
    resolve: (name) => configuredSemaphoreLease(name, configs, cwd),
  },
);
fs.writeFileSync(${JSON.stringify(gateResult)}, JSON.stringify({
  ok: check.ok,
  code: res.code,
  stdout: res.stdout.trim(),
  elapsedMs: Date.now() - started,
  hadToken,
  hadFile,
}));
`,
    );
    const wrapper = writeStubExecutable(
      dir,
      "acpx-wrapper.mts",
      `
import fs from "node:fs";
import { spawnSync } from "node:child_process";
const args = process.argv.slice(2);
let prompt = false;
for (let i = 0; i + 1 < args.length; i += 1) {
  if (args[i] === "-f" && args[i + 1] === "-") prompt = true;
}
if (prompt) {
  await new Promise((resolve) => setTimeout(resolve, 100));
  const gate = spawnSync(${JSON.stringify(process.execPath)}, [${JSON.stringify(gateScript)}], {
    cwd: process.cwd(),
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: process.env.HOME ?? ${JSON.stringify(dir)},
    },
    encoding: "utf8",
    timeout: ${scaledWaitMs(8_000)},
  });
  fs.writeFileSync(${JSON.stringify(wrapperResult)}, JSON.stringify({
    status: gate.status,
    signal: gate.signal,
    error: gate.error?.message,
    stdout: gate.stdout ?? "",
    stderr: gate.stderr ?? "",
  }));
}
const stub = spawnSync(${JSON.stringify(stub.binary)}, args, { stdio: "inherit" });
process.exit(stub.status ?? 1);
`,
    );
    try {
      const runtime = await makeRuntime(
        repo,
        goal,
        { fake: new FakeHarness({ id: "fake" }) },
        { prepareIntegrationCheckout: false },
      );
      const harness = new AcpxHarness({
        retention: "short" as const,
        id: "acpx-test",
        binary: wrapper,
        sessionDir: path.join(dir, "sessions"),
        acpx: { agent: "agent-a" },
      });
      runtime.harnesses = new Map([
        ...runtime.harnesses,
        ["acpx-test", harness],
      ]);
      runtime.configs.run.aliases.architect = {
        harness: "acpx-test",
        model: "fake-host/lamp-mini-free",
      };
      const planPath = path.join(runtime.store.goalDir, "plan.md");
      fs.mkdirSync(path.dirname(planPath), { recursive: true });
      fs.writeFileSync(planPath, "# Plan\n", "utf8");
      await withLeaseDb(dbPath, async () => {
        const result = await runAgentTurn(runtime, {
          target: boundaryTarget(runtime, "architect"),
          cwd: repo.dir,
          meta: { iteration: 1, step: "architect", round: 1 },
          vars: {
            turn: "boundary",
            iteration: "1",
            intent_path: "/g/intent.md",
            plan_path: planPath,
            checkout: "/wt",
            pack_path: "/g/pack.md",
            digest_path: "",
            steers_index: "none",
          },
          expectation: "architect",
          semaphores: ["step-sem"],
        });
        expect(result.record.stop).toEqual({ kind: "done" });
        expect(result.outcome?.status).toBe("done");
      });
      const captured = JSON.parse(fs.readFileSync(wrapperResult, "utf8")) as {
        status: number | null;
        signal: string | null;
        error?: string;
        stdout: string;
        stderr: string;
      };
      expect(captured.status).toBe(0);
      const gate = JSON.parse(fs.readFileSync(gateResult, "utf8")) as {
        ok: boolean;
        code: number;
        stdout: string;
        elapsedMs: number;
        hadToken: boolean;
        hadFile: boolean;
      };
      expect(gate).toMatchObject({
        ok: true,
        code: 0,
        stdout: "NESTED-CLEARED-OK",
        hadToken: false,
        hadFile: false,
      });
      expect(leaseHoldNames(dbPath)).toEqual([]);
    } finally {
      stub.cleanup();
    }
  });
});
