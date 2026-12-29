import { expect } from "bun:test";
import { readPids, waitDead } from "../helpers/process.js";
import fs from "node:fs";
import path from "node:path";
import { LEASE_PRIORITY_ENV } from "../../src/core/lease-priority.js";
import { runDevPipeline } from "../../src/kernel/dev-cicd.js";
import { recoverCicdConcern } from "../../src/kernel/dev-cicd-flaky.js";
import type { OpenDevCicdConcern } from "../../src/kernel/types.js";
import { taskWorktreePath } from "../../src/kernel/worktree/names.js";
import { seedCommittedTask } from "./dev-cicd-dispatch-helpers.js";
import { cleanupFlowRepo, makeRuntime, setupFlowRepo } from "./s2-helpers.js";

export const GATE_COMMAND = "bash .factory/tests-gate.sh pkg";

export function concern(slug: string, summary: string): OpenDevCicdConcern {
  return {
    concernSeq: 1,
    slug,
    step: "implement",
    kind: "flaky",
    summary,
  };
}

export const fallbackRepos: ReturnType<typeof setupFlowRepo>["repo"][] = [];

/** Removes every repo registered by setup() in the calling test file. */
export function cleanupFallbackRepos(): void {
  for (const repo of fallbackRepos.splice(0)) cleanupFlowRepo(repo);
}

/** A repo whose `tests` gate script logs its cwd and exits `gateExit`. */
export async function setup(opts: {
  runnerExit?: number;
  gateExit?: number;
  runnerSleep?: boolean;
  /** Simulation sleep for a slow runner, in milliseconds. */
  runnerSleepMs?: number;
  tier?: "fast" | "slow";
  runnerStderr?: readonly string[];
  runnerIgnoreSigterm?: boolean;
  gateStderr?: string;
}) {
  const flowRepo = setupFlowRepo({
    gates: [{ id: "tests", command: GATE_COMMAND, tier: opts.tier }],
  });
  fallbackRepos.push(flowRepo.repo);
  const { repo, goal } = flowRepo;
  const runnerLog = path.join(repo.dir, "runner.log");
  const gateLog = path.join(repo.dir, "gate.log");
  const priorityLog = path.join(repo.dir, "runner-priority.log");
  repo.writeFile(
    ".factory/tests-gate.sh",
    [
      `echo "$PWD" >> ${JSON.stringify(gateLog)}`,
      ...((opts.gateStderr ?? "gate red") === ""
        ? []
        : [`echo ${JSON.stringify(opts.gateStderr ?? "gate red")} >&2`]),
      `exit ${opts.gateExit ?? 0}`,
      "",
    ].join("\n"),
  );
  if (opts.runnerExit !== undefined) {
    repo.writeFile(
      "pkg/scripts/run-tests.ts",
      [
        ...(opts.runnerIgnoreSigterm
          ? ['process.on("SIGTERM", () => {});']
          : []),
        'import fs from "node:fs";',
        `fs.appendFileSync(${JSON.stringify(runnerLog)}, JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(2) }) + "\\n");`,
        `fs.appendFileSync(${JSON.stringify(priorityLog)}, (process.env[${JSON.stringify(LEASE_PRIORITY_ENV)}] ?? "unset") + "\\n");`,
        (opts.runnerSleepMs ?? (opts.runnerSleep ? 30_000 : 0)) > 0
          ? `// simulation sleep for a slow runner\nawait Bun.sleep(${opts.runnerSleepMs ?? (opts.runnerSleep ? 30_000 : 0)});`
          : "",
        ...(opts.runnerStderr ?? ["runner red"]).map(
          (line) => `console.error(${JSON.stringify(line)});`,
        ),
        `process.exit(${opts.runnerExit});`,
      ].join("\n"),
    );
  }
  repo.writeFile("pkg/test/a.test.ts", "// named by the concern\n");
  repo.writeFile("pkg/test/b.test.ts", "// named by the concern\n");
  repo.commit("add runner and tests");
  const runtime = await makeRuntime(repo, goal, {});
  await seedCommittedTask(repo, runtime, "dev-1");
  return { repo, runtime, runnerLog, gateLog, runnerPriorityLog: priorityLog };
}

export const readLines = (file: string): string[] =>
  fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n") : [];

/** Verifies a fixture wrote at least one PID to `pidFile` and every PID exited. */
export async function expectPidFileDead(pidFile: string): Promise<void> {
  const pids = readPids(pidFile);
  expect(pids.length).toBeGreaterThan(0);
  expect(await waitDead(pids)).toEqual([]);
}

export async function runDeadlineScenario(opts: {
  kind?: string;
  sleepMs: number;
  runnerExit?: number;
  summary: string;
  windowsTimeoutSec?: number;
  platform?: "windows" | "linux" | "darwin";
  runnerStderr?: readonly string[];
  runnerIgnoreSigterm?: boolean;
}) {
  const { runtime, runnerLog } = await setup({
    runnerExit: opts.runnerExit ?? 0,
    runnerSleepMs: opts.sleepMs,
    ...(opts.runnerStderr ? { runnerStderr: opts.runnerStderr } : {}),
    ...(opts.runnerIgnoreSigterm
      ? { runnerIgnoreSigterm: opts.runnerIgnoreSigterm }
      : {}),
  });
  const gate = runtime.configs.repo.gates.find((g) => g.id === "tests")!;
  gate.timeoutSec = 3;
  if (opts.windowsTimeoutSec !== undefined) {
    gate.windowsTimeoutSec = opts.windowsTimeoutSec;
  }
  const concernForRun: OpenDevCicdConcern =
    opts.kind === "failing" || opts.kind === "too-slow" || opts.kind === "flaky"
      ? {
          concernSeq: 1,
          slug: "dev-1",
          step: "implement",
          kind: opts.kind,
          summary: opts.summary,
        }
      : concern("dev-1", opts.summary);
  const res = await runDevPipeline(
    runtime,
    1,
    concernForRun,
    [],
    opts.platform,
  );
  return {
    runtime,
    res,
    runnerLog,
    summary: res.record.cicdPipeline?.summary ?? "",
  };
}

export async function runGenuineSlowScenario(opts: {
  sleepMs: number;
  windowsTimeoutSec?: number;
  platform?: "windows" | "linux" | "darwin";
}) {
  const { runtime, runnerLog } = await setup({
    runnerExit: 0,
    runnerSleepMs: opts.sleepMs,
  });
  const gate = runtime.configs.repo.gates.find((g) => g.id === "tests")!;
  gate.timeoutSec = 3;
  if (opts.windowsTimeoutSec !== undefined) {
    gate.windowsTimeoutSec = opts.windowsTimeoutSec;
  }
  const recovered = await recoverCicdConcern(
    runtime,
    {
      concernSeq: 1,
      slug: "dev-1",
      step: "implement",
      kind: "too-slow",
      summary: "pkg/test/a.test.ts is slow",
    },
    taskWorktreePath(runtime, "dev-1"),
    10,
    {
      iteration: 1,
      ...(opts.platform ? { platform: opts.platform } : {}),
    },
  );
  return {
    runtime,
    recovered,
    runnerLog,
    summary: "error" in recovered ? recovered.error : recovered.summary,
    skipTests: "error" in recovered ? undefined : recovered.skipTests,
  };
}
