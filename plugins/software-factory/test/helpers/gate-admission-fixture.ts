import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { acquireLease, repoLeaseScope } from "../../src/core/lease-store.js";
import type { LeaseResourceMinimum } from "../../src/core/lease-store-types.js";
import { GATE_DEADLINE_ENV } from "../../src/kernel/gates-deadline.js";
import { writeStubExecutable } from "./stub-exe.js";
import { makeTmp } from "./tmp.js";

export const PACKAGE_ROOT = path.resolve(import.meta.dir, "../..");
export const RUNNER = path.resolve(PACKAGE_ROOT, "scripts/run-tests.ts");

/** A `bun` stand-in that logs start/end with the suite label and writes passing JUnit. */
function writeSuiteShim(dir: string): void {
  writeStubExecutable(
    dir,
    "bun",
    [
      'import fs from "node:fs";',
      "const args = process.argv.slice(2);",
      'const outfile = args.find((arg) => arg.startsWith("--reporter-outfile="))?.slice("--reporter-outfile=".length);',
      'const files = args.filter((arg) => arg.endsWith(".test.ts"));',
      'const label = process.env.SHIM_LABEL ?? "run";',
      'const sleepMs = Number(process.env.SHIM_SLEEP_MS ?? "1500");',
      'const log = process.env.SHIM_LOG ?? "";',
      "fs.appendFileSync(log, `${label}:start:${Date.now()}\\n`);",
      'const workersLog = process.env.SHIM_WORKERS_LOG ?? "";',
      "if (workersLog) {",
      '  const parallel = args.find((arg) => arg.startsWith("--parallel="));',
      "  const workers = parallel === undefined ? null : Number(parallel.slice('--parallel='.length));",
      "  fs.appendFileSync(workersLog, JSON.stringify({ label, workers }) + '\\n');",
      "}",
      "await Bun.sleep(sleepMs);",
      "fs.appendFileSync(log, `${label}:end:${Date.now()}\\n`);",
      'const suites = files.map((file) => `<testsuite name="${file}" file="${file}" tests="1" failures="0"><testcase name="ok" file="${file}"/></testsuite>`).join("");',
      'fs.writeFileSync(outfile, `<?xml version="1.0"?>\\n<testsuites>${suites}</testsuites>\\n`);',
    ].join("\n"),
  );
}

export interface GateAdmissionFixture {
  dir: string;
  configPath: string;
  dbPath: string;
  log: string;
  gateMinimum?: LeaseResourceMinimum;
}

export function setupGateAdmission(
  options: {
    max?: number;
    minimum?: LeaseResourceMinimum;
    config?: boolean;
    gate?: boolean;
  } = {},
): GateAdmissionFixture {
  const dir = makeTmp("run-tests-gate-admission-");
  writeSuiteShim(dir);
  const configPath = path.join(dir, ".factory", "repo.yaml");
  const minimum = options.minimum ?? { memoryMb: 512 };
  if (options.config !== false) {
    fs.mkdirSync(path.join(dir, ".factory"), { recursive: true });
    const lines = ["baseBranch: main"];
    if (options.gate !== false) {
      lines.push(
        "gates:",
        "  - id: tests",
        "    command: bun test",
        "    semaphores: [tests-gate]",
        "    minimum:",
        ...Object.entries(minimum).map(
          ([key, value]) => `      ${key}: ${value}`,
        ),
      );
    }
    lines.push(
      "semaphores:",
      "  - name: tests-gate",
      `    max: ${options.max ?? 2}`,
      "",
    );
    fs.writeFileSync(configPath, lines.join("\n"));
  }
  fs.writeFileSync(
    path.join(dir, "green.test.ts"),
    'import { expect, it } from "bun:test";\nit("green", () => expect(1).toBe(1));\n',
  );
  return {
    dir,
    configPath,
    dbPath: path.join(dir, "leases.sqlite"),
    log: path.join(dir, "events.log"),
    ...(options.gate !== false ? { gateMinimum: minimum } : {}),
  };
}

export function runnerEnv(
  fixture: GateAdmissionFixture,
  extra: Record<string, string | undefined>,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of [
    "FACTORY_GATE_CPUS",
    "FACTORY_JUNIT_PATH",
    "FACTORY_FLAKE_PATH",
    "FACTORY_TESTS_GATE_REFUSAL_PATH",
    "FACTORY_TESTS_GATE_WAIT_SEC",
    "FACTORY_SUITE_TIMEOUT_SEC",
    "FACTORY_RUN_WAITS_PATH",
    "FACTORY_RUN_BUDGET",
    "FACTORY_LEASE_TOKEN",
    "FACTORY_LEASE_FILE",
    "FACTORY_TREE_ROOT",
    GATE_DEADLINE_ENV,
  ]) {
    delete env[name];
  }
  return {
    ...env,
    PATH: `${fixture.dir}${path.delimiter}${process.env.PATH ?? ""}`,
    FACTORY_LEASE_DB: fixture.dbPath,
    SHIM_LOG: fixture.log,
    ...extra,
  };
}

export function startRunner(
  fixture: GateAdmissionFixture,
  args: string[],
  extra: Record<string, string | undefined>,
): {
  child: ReturnType<typeof spawn>;
  pid: number;
  done: Promise<{ code: number; stderr: string }>;
} {
  const child = spawn(process.execPath, [RUNNER, ...args], {
    cwd: fixture.dir,
    env: runnerEnv(fixture, extra),
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const done = new Promise<{ code: number; stderr: string }>((resolve) => {
    child.on("error", (error) =>
      resolve({ code: -1, stderr: `${stderr}${error}` }),
    );
    child.on("close", (code) => resolve({ code: code ?? -1, stderr }));
  });
  return { child, pid: child.pid ?? -1, done };
}

export function startSuite(
  fixture: GateAdmissionFixture,
  suite: string,
  extra: Record<string, string | undefined>,
) {
  return startRunner(fixture, ["--suite", suite], extra);
}

export async function occupyGateUnits(
  fixture: GateAdmissionFixture,
  max: number,
  count: number,
): Promise<Array<() => Promise<void>>> {
  const releases: Array<() => Promise<void>> = [];
  for (let index = 0; index < count; index += 1) {
    const lease = await acquireLease(
      {
        semaphores: [
          {
            name: "tests-gate",
            max,
            declaredIn: fixture.configPath,
            scope: repoLeaseScope(fixture.dir),
          },
        ],
        priority: 0,
        waitLimitMs: 5_000,
      },
      { dbPath: fixture.dbPath },
    );
    releases.push(() => lease.release());
  }
  return releases;
}
