import { afterEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import yaml from "yaml";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import {
  acquireLease,
  readLeaseStoreStatus,
  repoLeaseScope,
} from "../../src/core/lease-store.js";
import { semaphoreLimits } from "../../src/kernel/semaphores.js";
import { loadConfigs } from "../../src/kernel/config.js";
import { runDeclaredGate, runGates } from "../../src/kernel/gates.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { waitFor, withLeaseDb } from "../helpers/lease-process.js";

const STORE_MODULE = path.resolve(
  import.meta.dir,
  "../../src/core/lease-store.ts",
);
const RUNNER = path.resolve(import.meta.dir, "../../scripts/run-tests.ts");
const GATES_TS = path.resolve(import.meta.dir, "../../scripts/gates.ts");
const FACTORY_BIN = path.resolve(import.meta.dir, "../../bin/factory.ts");

const tempDirs: string[] = [];

function makeTempDir(prefix = "lease-repo-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function writeRepoGateConfig(
  repoDir: string,
  options: {
    gateId?: string;
    command: string;
    semaphore: { name: string; max: number };
    env?: Record<string, string>;
    includeTestsGate?: boolean;
  },
): string {
  fs.mkdirSync(path.join(repoDir, ".factory"), { recursive: true });
  const configPath = path.join(repoDir, ".factory", "repo.yaml");
  fs.writeFileSync(
    configPath,
    yaml.stringify({
      baseBranch: "main",
      semaphores: [options.semaphore],
      gates: [
        {
          id: options.gateId ?? "repo-gate",
          command: options.command,
          semaphores: [options.semaphore.name],
          timeoutSec: 30,
          ...(options.env ? { env: options.env } : {}),
        },
        ...(options.includeTestsGate
          ? [
              {
                id: "tests",
                command: "true",
                semaphores: [options.semaphore.name],
                timeoutSec: 30,
              },
            ]
          : []),
      ],
    }),
  );
  return configPath;
}

function repoRuntime(repoDir: string): KernelRuntime {
  const configs = loadConfigs(repoDir);
  const goalDir = path.join(repoDir, ".factory", "artifacts", "goal");
  fs.mkdirSync(goalDir, { recursive: true });
  return {
    configs,
    paths: { repoRoot: repoDir, goalDir },
    store: { goalDir },
  } as unknown as KernelRuntime;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    removeTreeSync(tempDirs.pop()!);
  }
});

describe("repo-scoped gate and runner leases", () => {
  it("leases a max-1 repo-declared gate in repo scope and covers a same-scope script once", async () => {
    const dir = makeTempDir("repo-gate-nest-");
    const dbPath = path.join(dir, "leases.sqlite");
    const configPath = path.join(dir, ".factory", "repo.yaml");
    const resultPath = path.join(dir, "result.json");
    const script = path.join(dir, "child.ts");
    fs.writeFileSync(
      script,
      `
import fs from "node:fs";
import { acquireLease, readLeaseStoreStatus } from ${JSON.stringify(STORE_MODULE)};
const dbPath = ${JSON.stringify(dbPath)};
const lease = await acquireLease(
  {
    semaphores: [{
      name: "gate",
      max: 1,
      declaredIn: ${JSON.stringify(configPath)},
      scope: ${JSON.stringify(repoLeaseScope(dir))},
    }],
    priority: 0,
    waitLimitMs: 1500,
  },
  { dbPath, pollMs: 10 },
);
const holds = readLeaseStoreStatus({ dbPath }).holds.flatMap((hold) => hold.semaphores);
fs.writeFileSync(
  ${JSON.stringify(resultPath)},
  JSON.stringify({
    nested: lease.nested,
    covered: lease.coveredSemaphores,
    acquired: lease.semaphores.map((sem) => sem.name),
    holds,
  }),
);
await lease.release();
`,
    );
    writeRepoGateConfig(dir, {
      gateId: "repo-gate",
      command: `${shellQuote(process.execPath)} ${shellQuote(script)}`,
      semaphore: { name: "gate", max: 1 },
    });

    const checks = await withLeaseDb(dbPath, async () =>
      runGates(repoRuntime(dir), dir),
    );
    expect(checks).toHaveLength(1);
    expect(checks[0]?.ok).toBe(true);
    const parsed = JSON.parse(fs.readFileSync(resultPath, "utf8")) as {
      nested: boolean;
      covered: { scope: string; name: string }[];
      acquired: string[];
      holds: {
        scope: string;
        name: string;
        max: number;
        declaredIn: string;
        tier: number;
      }[];
    };
    const scope = repoLeaseScope(dir);
    expect(parsed.nested).toBe(true);
    expect(parsed.covered).toEqual([{ scope, name: "gate" }]);
    expect(parsed.acquired).toEqual([]);
    expect(parsed.holds).toEqual([
      { scope, name: "gate", max: 1, declaredIn: configPath, tier: 5 },
    ]);
    expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(0);
  });

  it("covers a repo-config-scoped factory lease command inside a max-1 kernel gate", async () => {
    const dir = makeTempDir("repo-gate-cli-");
    const dbPath = path.join(dir, "leases.sqlite");
    const marker = path.join(dir, "cli-ran.txt");
    // Git sh on Windows halves doubled backslashes in its command line.
    const inner = `require("node:fs").writeFileSync(${JSON.stringify(marker.replaceAll("\\", "/"))}, "done")`;
    const command = [
      shellQuote(process.execPath),
      shellQuote(FACTORY_BIN),
      "lease",
      "run",
      "--repo",
      shellQuote(dir),
      "--semaphore",
      "gate",
      "--wait-ms",
      "1200",
      "--",
      shellQuote(process.execPath),
      "-e",
      shellQuote(inner),
    ].join(" ");
    writeRepoGateConfig(dir, {
      gateId: "cli-gate",
      command,
      semaphore: { name: "gate", max: 1 },
    });

    const checks = await withLeaseDb(dbPath, async () =>
      runGates(repoRuntime(dir), dir),
    );
    expect(checks[0]?.ok).toBe(true);
    expect(fs.readFileSync(marker, "utf8")).toBe("done");
    expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(0);
  });

  it("isolates repo-declared gates of different repos", async () => {
    const root = makeTempDir("repo-gate-isolation-");
    const dbPath = path.join(root, "leases.sqlite");
    const repoA = path.join(root, "repo-a");
    const repoB = path.join(root, "repo-b");
    fs.mkdirSync(repoA);
    fs.mkdirSync(repoB);
    const ready = path.join(root, "a-ready");
    const release = path.join(root, "release");
    const ranB = path.join(root, "b-ran");
    const scriptA = path.join(root, "hold-a.ts");
    const scriptB = path.join(root, "run-b.ts");
    fs.writeFileSync(
      scriptA,
      `import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(ready)}, "1");
while (!fs.existsSync(${JSON.stringify(release)})) await Bun.sleep(20);
`,
    );
    fs.writeFileSync(
      scriptB,
      `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(ranB)}, "1");\n`,
    );
    writeRepoGateConfig(repoA, {
      gateId: "gate-a",
      command: `${shellQuote(process.execPath)} ${shellQuote(scriptA)}`,
      semaphore: { name: "gate", max: 1 },
    });
    writeRepoGateConfig(repoB, {
      gateId: "gate-b",
      command: `${shellQuote(process.execPath)} ${shellQuote(scriptB)}`,
      semaphore: { name: "gate", max: 1 },
    });

    await withLeaseDb(dbPath, async () => {
      const aRun = runGates(repoRuntime(repoA), repoA);
      await waitFor(
        () => (fs.existsSync(ready) ? true : undefined),
        "repo A gate ready",
      );
      const bRun = runGates(repoRuntime(repoB), repoB);
      let waitError: unknown;
      try {
        await waitFor(
          () => (fs.existsSync(ranB) ? true : undefined),
          "repo B gate ran while repo A held",
          3000,
        );
      } catch (error) {
        waitError = error;
      } finally {
        fs.writeFileSync(release, "go\n");
      }
      const [aChecks, bChecks] = await Promise.all([aRun, bRun]);
      if (waitError) throw waitError;
      expect(aChecks[0]?.ok).toBe(true);
      expect(bChecks[0]?.ok).toBe(true);
    });
    expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(0);
  });

  it("run-tests.ts takes repo-scoped tests-gate from config and nests under the kernel gate", async () => {
    const dir = makeTempDir("runner-repo-nest-");
    const dbPath = path.join(dir, "leases.sqlite");
    const configPath = path.join(dir, ".factory", "repo.yaml");
    const probe = path.join(dir, "probe.test.ts");
    fs.writeFileSync(
      probe,
      `import { expect, it } from "bun:test";
import { readLeaseStoreStatus, repoLeaseScope } from ${JSON.stringify(STORE_MODULE)};
it("sees the outer repo-scoped tests-gate hold", () => {
  const holds = readLeaseStoreStatus({ dbPath: process.env.FACTORY_LEASE_DB! })
    .holds.flatMap((hold) => hold.semaphores)
    .filter((sem) => sem.name === "tests-gate");
  expect(holds).toHaveLength(1);
  expect(holds[0]?.scope).toBe(repoLeaseScope(${JSON.stringify(dir)}));
  expect(holds[0]?.max).toBe(1);
  expect(holds[0]?.declaredIn).toBe(${JSON.stringify(configPath)});
});
`,
    );
    writeRepoGateConfig(dir, {
      gateId: "repo-tests",
      command: `${shellQuote(process.execPath)} ${shellQuote(RUNNER)} probe.test.ts`,
      semaphore: { name: "tests-gate", max: 1 },
      env: {
        FACTORY_TESTS_GATE_WAIT_SEC: "2",
      },
      includeTestsGate: true,
    });

    const checks = await withLeaseDb(dbPath, async () =>
      runGates(repoRuntime(dir), dir),
    );
    expect(checks[0]?.ok).toBe(true);
    expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(0);
  });

  it("run-tests.ts uses repo declaration scope: another repo's hold does not block it", async () => {
    const root = makeTempDir("runner-repo-isolation-");
    const dbPath = path.join(root, "leases.sqlite");
    const repoA = path.join(root, "repo-a");
    const repoB = path.join(root, "repo-b");
    fs.mkdirSync(repoA);
    fs.mkdirSync(repoB);
    const green = `import { expect, it } from "bun:test";\nit("ok", () => expect(1).toBe(1));\n`;
    fs.writeFileSync(path.join(repoA, "green.test.ts"), green);
    fs.writeFileSync(path.join(repoB, "green.test.ts"), green);
    const configA = writeRepoGateConfig(repoA, {
      gateId: "unused-a",
      command: "true",
      semaphore: { name: "tests-gate", max: 1 },
      includeTestsGate: true,
    });
    writeRepoGateConfig(repoB, {
      gateId: "unused-b",
      command: "true",
      semaphore: { name: "tests-gate", max: 1 },
      includeTestsGate: true,
    });
    const hold = await acquireLease(
      {
        semaphores: [
          {
            name: "tests-gate",
            max: 1,
            declaredIn: configA,
            scope: repoLeaseScope(repoA),
          },
        ],
        priority: 0,
        waitLimitMs: 1000,
      },
      { dbPath, pollMs: 10 },
    );
    const env = {
      ...process.env,
      FACTORY_LEASE_DB: dbPath,
      FACTORY_TESTS_GATE_WAIT_SEC: "0.4",
      FACTORY_LEASE_TOKEN: "",
      FACTORY_LEASE_FILE: "",
    };
    try {
      const other = spawnSync(process.execPath, [RUNNER, "green.test.ts"], {
        cwd: repoB,
        encoding: "utf8",
        env,
      });
      expect(other.status).toBe(0);
      const blocked = spawnSync(process.execPath, [RUNNER, "green.test.ts"], {
        cwd: repoA,
        encoding: "utf8",
        env,
      });
      expect(blocked.status).toBe(126);
      expect(blocked.stderr).toContain("tests gate: lease wait exceeded:");
      expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(1);
    } finally {
      await hold.release();
    }
  });

  it("gates.ts takes repo-scoped tests-gate from config and exits 126 behind a repo holder", async () => {
    const dir = makeTempDir("gates-repo-scope-");
    const dbPath = path.join(dir, "leases.sqlite");
    fs.mkdirSync(path.join(dir, ".factory"), { recursive: true });
    const configPath = path.join(dir, ".factory", "repo.yaml");
    fs.writeFileSync(
      configPath,
      yaml.stringify({
        baseBranch: "main",
        semaphores: [{ name: "tests-gate", max: 1 }],
        gates: [
          {
            id: "tests",
            command: "true",
            semaphores: ["tests-gate"],
          },
        ],
      }),
    );
    const hold = await acquireLease(
      {
        semaphores: [
          {
            name: "tests-gate",
            max: 1,
            declaredIn: configPath,
            scope: repoLeaseScope(dir),
          },
        ],
        priority: 0,
        waitLimitMs: 1000,
      },
      { dbPath, pollMs: 10 },
    );
    try {
      const result = spawnSync(
        process.execPath,
        [GATES_TS, path.join(dir, "pkg"), "tests"],
        {
          cwd: dir,
          encoding: "utf8",
          env: {
            ...process.env,
            FACTORY_LEASE_DB: dbPath,
            FACTORY_TESTS_GATE_WAIT_SEC: "0.4",
            FACTORY_LEASE_TOKEN: "",
            FACTORY_LEASE_FILE: "",
          },
        },
      );
      expect(result.status).toBe(126);
      expect(result.stderr).toContain("gates: lease wait exceeded:");
    } finally {
      await hold.release();
    }
  });
});

describe("legacy runDeclaredGate declaredIn scope", () => {
  it("infers repo scope from a repo-config declaredIn path", async () => {
    const dir = makeTempDir("gate-declared-in-");
    const dbPath = path.join(dir, "leases.sqlite");
    const configPath = path.join(dir, ".factory", "repo.yaml");
    const resultPath = path.join(dir, "result.json");
    const script = path.join(dir, "child.ts");
    fs.writeFileSync(
      script,
      `import fs from "node:fs";
import { acquireLease } from ${JSON.stringify(STORE_MODULE)};
const lease = await acquireLease({
  semaphores: [{ name: "gate", max: 1, declaredIn: ${JSON.stringify(configPath)}, scope: ${JSON.stringify(repoLeaseScope(dir))} }],
  priority: 0,
  waitLimitMs: 1500,
}, { dbPath: ${JSON.stringify(dbPath)}, pollMs: 10 });
fs.writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify({ nested: lease.nested, covered: lease.coveredSemaphores }));
await lease.release();
`,
    );
    writeRepoGateConfig(dir, {
      gateId: "declared-in",
      command: `${shellQuote(process.execPath)} ${shellQuote(script)}`,
      semaphore: { name: "gate", max: 1 },
    });

    const { check, res } = await withLeaseDb(dbPath, () =>
      runDeclaredGate(
        dir,
        {
          id: "declared-in",
          command: `${shellQuote(process.execPath)} ${shellQuote(script)}`,
          semaphores: ["gate"],
          timeoutSec: 10,
        },
        semaphoreLimits([{ name: "gate", max: 1 }]),
        undefined,
        undefined,
        undefined,
        undefined,
        configPath,
      ),
    );
    expect(res.code).toBe(0);
    expect(check.ok).toBe(true);
    const parsed = JSON.parse(fs.readFileSync(resultPath, "utf8")) as {
      nested: boolean;
      covered: { scope: string; name: string }[];
    };
    expect(parsed.nested).toBe(true);
    expect(parsed.covered).toEqual([
      { scope: repoLeaseScope(dir), name: "gate" },
    ]);
    expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(0);
  });
});
