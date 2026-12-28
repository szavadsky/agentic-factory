import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  acquireLease,
  readLeaseStoreStatus,
  repoLeaseScope,
} from "../../src/core/lease-store.js";
import type { LeaseResourceMinimum } from "../../src/core/lease-store-types.js";
import { waitFor } from "./lease-process.js";
import { makeTmp } from "./tmp.js";

export const PACKAGE_ROOT = path.resolve(import.meta.dir, "../..");
const CLEAN_ENV = path.resolve(PACKAGE_ROOT, "test/setup/clean-env.ts");
export const STORE_MODULE = path.resolve(
  PACKAGE_ROOT,
  "src/core/lease-store.ts",
);
export const RUNNER = path.resolve(PACKAGE_ROOT, "scripts/run-tests.ts");

export interface GateFixture {
  dir: string;
  configPath: string;
  dbPath: string;
  gateMinimum?: LeaseResourceMinimum;
}

export function setupGateFixture(
  options: {
    max?: number;
    minimum?: LeaseResourceMinimum;
    gate?: boolean;
    config?: boolean;
  } = {},
): GateFixture {
  const dir = makeTmp("clean-env-gate-");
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
      `    max: ${options.max ?? 1}`,
      "",
    );
    fs.writeFileSync(configPath, lines.join("\n"));
  }
  fs.writeFileSync(
    path.join(dir, "bunfig.toml"),
    `[test]\npreload = [${JSON.stringify(CLEAN_ENV)}]\n`,
  );
  return {
    dir,
    configPath,
    dbPath: path.join(dir, "leases.sqlite"),
    ...(options.gate !== false ? { gateMinimum: minimum } : {}),
  };
}

export function fixtureEnv(
  fixture: GateFixture,
  extra: Record<string, string> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of [
    "BUN_TEST_WORKER_ID",
    "FACTORY_JUNIT_PATH",
    "FACTORY_FLAKE_PATH",
    "FACTORY_RUN_CONDITIONS_PATH",
    "FACTORY_RUN_WAITS_PATH",
    "FACTORY_RUN_BUDGET",
    "FACTORY_GATE_CPUS",
    "FACTORY_SUITE_TIMEOUT_SEC",
    "FACTORY_GATE_DEADLINE_AT_MS",
    "FACTORY_TESTS_GATE_WAIT_SEC",
    "FACTORY_TESTS_GATE_REFUSAL_PATH",
    "FACTORY_LEASE_TOKEN",
    "FACTORY_LEASE_FILE",
    "FACTORY_TREE_ROOT",
  ]) {
    delete env[name];
  }
  return {
    ...env,
    FACTORY_LEASE_DB: fixture.dbPath,
    FIXTURE_LEASE_DB: fixture.dbPath,
    ...extra,
  };
}

export function writeTestFile(dir: string, name: string, body: string): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, body);
  return file;
}

export function writePassingTest(
  dir: string,
  name: string,
  marker?: string,
): string {
  return writeTestFile(
    dir,
    name,
    [
      'import { expect, it } from "bun:test";',
      'import fs from "node:fs";',
      `it(${JSON.stringify(name)}, () => {`,
      ...(marker
        ? [`  fs.writeFileSync(${JSON.stringify(marker)}, "ran");`]
        : []),
      "  expect(1).toBe(1);",
      "});",
      "",
    ].join("\n"),
  );
}

export function writeObserverTest(
  dir: string,
  name: string,
  observed: string,
): string {
  return writeTestFile(
    dir,
    name,
    [
      'import { expect, it } from "bun:test";',
      'import fs from "node:fs";',
      `import { readLeaseStoreStatus } from ${JSON.stringify(STORE_MODULE)};`,
      `it(${JSON.stringify(name)}, () => {`,
      '  const status = readLeaseStoreStatus({ dbPath: process.env.FIXTURE_LEASE_DB ?? "" });',
      '  const rows = status.holds.filter((hold) => hold.semaphores.some((sem) => sem.name === "tests-gate"));',
      `  fs.appendFileSync(${JSON.stringify(observed)}, JSON.stringify(rows.map((hold) => hold.ownerPid)) + "\\n");`,
      "  expect(true).toBe(true);",
      "});",
      "",
    ].join("\n"),
  );
}

export async function occupyGate(
  fixture: GateFixture,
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

export async function waitForFixtureFile(
  file: string,
  timeoutMs = 20_000,
): Promise<void> {
  await waitFor(
    () => (fs.existsSync(file) ? true : undefined),
    `file ${file}`,
    timeoutMs,
  );
}

export function gateHolders(
  dbPath: string,
): Array<{ ownerPid: number; semaphores: string[] }> {
  return readLeaseStoreStatus({ dbPath })
    .holds.filter((hold) =>
      hold.semaphores.some((sem) => sem.name === "tests-gate"),
    )
    .map((hold) => ({
      ownerPid: hold.ownerPid,
      semaphores: hold.semaphores.map((sem) => sem.name),
    }));
}

export function waitPreloadExit(
  child: ReturnType<typeof spawn>,
): Promise<{ code: number; stderr: string; stdout: string }> {
  let stderr = "";
  let stdout = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  child.stdout?.on("data", (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  return new Promise((resolve) => {
    child.on("error", (error) =>
      resolve({ code: -1, stderr: `${stderr}${error}`, stdout }),
    );
    child.on("close", (code) => resolve({ code: code ?? -1, stderr, stdout }));
  });
}

/** Runs a raw `bun test` in the fixture package with the package preload. */
export function runFixtureTest(
  fixture: GateFixture,
  args: string[],
  extra: Record<string, string> = {},
) {
  return spawnSync(process.execPath, ["test", ...args], {
    cwd: fixture.dir,
    encoding: "utf8",
    env: fixtureEnv(fixture, extra),
    timeout: 60_000,
  });
}
