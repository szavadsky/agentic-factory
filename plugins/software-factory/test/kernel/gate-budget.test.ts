import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parseHostSpeedMeasurement } from "../../src/core/host-speed.js";
import {
  acquireLease,
  readLeaseStoreStatus,
} from "../../src/core/lease-store.js";
import {
  parseRunBudget,
  RUN_WAITS_PATH_ENV,
  runWaitsMs,
} from "../../src/core/run-budget.js";
import { shellQuote } from "../../src/core/shell-quote.js";
import {
  readTestDurations,
  testDurationsPath,
  writeTestDurations,
} from "../../src/core/test-durations.js";
import { resolveGateRunBudget } from "../../src/kernel/gate-budget.js";
import {
  gateRunWallSec,
  runGateCommand,
} from "../../src/kernel/gate-command.js";
import { isInfraCheck, runDeclaredGate } from "../../src/kernel/gates.js";
import { FACTORY_BIN } from "../helpers/lease-cli.js";
import { waitFor } from "../helpers/lease-process.js";
import { makeTmp } from "../helpers/tmp.js";

const PACKAGE_ROOT = path.resolve(import.meta.dir, "../..");
const GATES_SH = path.join(PACKAGE_ROOT, "scripts/gates.sh");
const REAL_RUNNER = path.join(PACKAGE_ROOT, "scripts/run-tests.ts");

function fixturePackage(): { root: string; pkg: string } {
  const root = makeTmp("gate-budget-");
  const pkg = path.join(root, "pkg");
  fs.mkdirSync(path.join(pkg, "config"), { recursive: true });
  fs.mkdirSync(path.join(pkg, "test"), { recursive: true });
  fs.writeFileSync(path.join(pkg, "test/a.test.ts"), "");
  fs.writeFileSync(path.join(pkg, "test/b.test.ts"), "");
  fs.writeFileSync(
    path.join(pkg, "config/test-suites.json"),
    JSON.stringify({
      suites: [
        {
          name: "fast",
          description: "fast fixture suite",
          hangBoundSec: 60,
          files: ["test/a.test.ts", "test/b.test.ts"],
        },
      ],
    }),
  );
  fs.writeFileSync(
    path.join(pkg, "print-budget.ts"),
    [
      "console.log(JSON.stringify({",
      "  budget: process.env.FACTORY_RUN_BUDGET ?? null,",
      "  seed: process.env.FACTORY_HOST_SPEED_MEASUREMENT ?? null,",
      "  deadline: process.env.FACTORY_GATE_DEADLINE_AT_MS ?? null,",
      "  durations: process.env.FACTORY_TEST_DURATIONS_PATH ?? null,",
      "}));",
      "",
    ].join("\n"),
  );
  return { root, pkg };
}

function part(budget: ReturnType<typeof parseRunBudget>, name: string) {
  return budget.parts.find((entry) => entry.name === name)?.value;
}

const healthy = { platform: "linux" as const, shellScratchProblems: () => [] };

describe("kernel gate run budget", () => {
  it("computes a suite gate budget, hands it to the command, and removes the fixed deadline", async () => {
    const { root, pkg } = fixturePackage();
    writeTestDurations(testDurationsPath(pkg), {
      version: 1,
      files: { "test/a.test.ts": { durationMs: 10_000, hostSlowdown: 1 } },
    });
    const gate = {
      id: "tests",
      command: "cd pkg && bun print-budget.ts --suite fast",
    };
    const run = await runGateCommand(
      root,
      gate,
      gate.command,
      { FACTORY_TEST_SLOTS: "1", FACTORY_GATE_CPUS: "1" },
      undefined,
      healthy,
    );
    expect(run.result.code).toBe(0);
    const printed = JSON.parse(run.result.stdout) as {
      budget: string | null;
      seed: string | null;
      deadline: string | null;
      durations: string | null;
    };
    expect(printed.deadline).toBeNull();
    expect(printed.budget).not.toBeNull();
    expect(printed.seed).not.toBeNull();
    expect(printed.durations).toBe(testDurationsPath(pkg));
    const budget = parseRunBudget(printed.budget as string);
    expect(run.runBudget).toEqual(budget);
    expect(budget.limitMs).toBeGreaterThan(0);
    expect(part(budget, "selected")).toBe("2");
    expect(part(budget, "recorded")).toBe("1");
    expect(part(budget, "unknown")).toBe("1");
    expect(part(budget, "unknownDefault")).toBe("60s");
    expect(part(budget, "workers")).toBe("1");
    expect(part(budget, "overhead")).toBe("30s");
    expect(part(budget, "repeatRoom")).toBe("2x");
    expect(part(budget, "safetyMargin")).toBe("1.5x");
    const seed = parseHostSpeedMeasurement(printed.seed as string);
    expect(seed.slowdown).toBeGreaterThanOrEqual(1);

    const declared = { ...gate, timeoutSec: 60 };
    await expect(
      resolveGateRunBudget({
        cwd: root,
        gate: declared,
        command: declared.command,
        platform: "linux",
        env: { FACTORY_TEST_SLOTS: "1", FACTORY_GATE_CPUS: "1" },
      }),
    ).resolves.toBeUndefined();
  });

  it("uses a declared gate wall as a run budget without exporting a wall deadline", async () => {
    const { root } = fixturePackage();
    const gate = {
      id: "declared-tests",
      command: "cd pkg && bun print-budget.ts",
      timeoutSec: 45,
    };
    const run = await runGateCommand(
      root,
      gate,
      gate.command,
      { FACTORY_TEST_SLOTS: "1", FACTORY_GATE_CPUS: "1" },
      undefined,
      healthy,
    );
    expect(run.result.code).toBe(0);
    const printed = JSON.parse(run.result.stdout) as {
      budget: string | null;
      deadline: string | null;
    };
    expect(printed.deadline).toBeNull();
    const budget = parseRunBudget(printed.budget as string);
    expect(run.runBudget).toEqual(budget);
    expect(budget.limitMs).toBe(45_000);
    expect(part(budget, "declared")).toBe("45s");
  });

  it("counts a suite with no history by the generous default instead of refusing", async () => {
    const { root } = fixturePackage();
    const budget = await resolveGateRunBudget({
      cwd: root,
      gate: { id: "tests", command: "cd pkg && bun x --suite fast" },
      command: "cd pkg && bun x --suite fast",
      platform: "linux",
      env: { FACTORY_TEST_SLOTS: "1", FACTORY_GATE_CPUS: "1" },
    });
    expect(budget).toBeDefined();
    expect(part(budget!.budget, "selected")).toBe("2");
    expect(part(budget!.budget, "recorded")).toBe("0");
    expect(part(budget!.budget, "unknown")).toBe("2");
    expect(part(budget!.budget, "unknownDefault")).toBe("60s");
    expect(budget!.budget.limitMs).toBeGreaterThanOrEqual(390_000);
    expect(part(budget!.budget, "workers")).toBe("1");
  });

  it("gives the package gates the fast suite budget plus their extra overhead", async () => {
    const { root, pkg } = fixturePackage();
    writeTestDurations(testDurationsPath(pkg), {
      version: 1,
      files: { "test/a.test.ts": { durationMs: 5_000, hostSlowdown: 1 } },
    });
    const command = "pkg/scripts/gates.sh pkg fast";
    const resolved = await resolveGateRunBudget({
      cwd: root,
      gate: { id: "package-gates", command },
      command,
      platform: "linux",
      env: { FACTORY_TEST_SLOTS: "1", FACTORY_GATE_CPUS: "1" },
    });
    expect(resolved).toBeDefined();
    expect(part(resolved!.budget, "selected")).toBe("2");
    expect(part(resolved!.budget, "overhead")).toBe("210s");
  });

  it("resolves package gates with spaces and backslashes in the package path", async () => {
    const root = makeTmp("gate-budget-path-");
    const pkg =
      process.platform === "win32"
        ? path.join(root, "pkg's dir")
        : path.join(root, "C:\\Users\\dev\\pkg's dir");
    const pkgToken =
      process.platform === "win32" ? pkg : "C:\\Users\\dev\\pkg's dir";
    fs.mkdirSync(path.join(pkg, "config"), { recursive: true });
    fs.writeFileSync(
      path.join(pkg, "config/test-suites.json"),
      JSON.stringify({
        suites: [
          {
            name: "fast",
            description: "fast fixture suite",
            hangBoundSec: 60,
            files: ["test/a.test.ts"],
          },
        ],
      }),
    );
    writeTestDurations(testDurationsPath(pkg), {
      version: 1,
      files: { "test/a.test.ts": { durationMs: 5_000, hostSlowdown: 1 } },
    });
    const command = `${shellQuote(GATES_SH)} ${shellQuote(pkgToken)} fast`;
    const resolved = await resolveGateRunBudget({
      cwd: root,
      gate: { id: "package-gates", command },
      command,
      platform: "linux",
      env: { FACTORY_TEST_SLOTS: "1", FACTORY_GATE_CPUS: "1" },
    });
    expect(resolved).toBeDefined();
    expect(part(resolved!.budget, "selected")).toBe("1");
    expect(part(resolved!.budget, "overhead")).toBe("210s");
  });
});

describe("kernel gate run budget storage and queueing", () => {
  it("exports durations to the shared store cleanly from an isolated gate run", async () => {
    const root = makeTmp("gate-budget-export-");
    const pkg = path.join(root, "pkg");
    fs.mkdirSync(path.join(root, ".git"));
    fs.mkdirSync(path.join(pkg, "config"), { recursive: true });
    fs.mkdirSync(path.join(pkg, "scripts"), { recursive: true });
    fs.mkdirSync(path.join(pkg, "test"), { recursive: true });
    fs.writeFileSync(
      path.join(pkg, "package.json"),
      JSON.stringify({
        name: "gate-budget-fixture",
        private: true,
        scripts: {
          typecheck: "bun noop.ts",
          format: "bun noop.ts",
          lint: "bun noop.ts",
          "schema-validation": "bun noop.ts",
        },
      }),
    );
    fs.writeFileSync(path.join(pkg, "noop.ts"), "");
    fs.writeFileSync(
      path.join(pkg, "config/test-suites.json"),
      JSON.stringify({
        suites: [
          {
            name: "fast",
            description: "fast fixture suite",
            hangBoundSec: 60,
            files: ["test/a.test.ts"],
          },
        ],
      }),
    );
    fs.writeFileSync(
      path.join(pkg, "test/a.test.ts"),
      [
        'import { expect, test } from "bun:test";',
        'test("passes", () => { expect(1).toBe(1); });',
        "",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(pkg, "scripts/run-tests.ts"),
      [
        'import { spawnSync } from "node:child_process";',
        `const result = spawnSync(process.execPath, [${JSON.stringify(REAL_RUNNER)}, "./test/a.test.ts"], { stdio: "inherit", env: process.env });`,
        "process.exit(result.status ?? 1);",
        "",
      ].join("\n"),
    );

    const home = makeTmp("gate-budget-home-");
    const previousHome = process.env.HOME;
    const previousUserProfile = process.env.USERPROFILE;
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    try {
      const install = spawnSync(process.execPath, ["install", "--silent"], {
        cwd: pkg,
      });
      expect(install.status).toBe(0);

      const command = `${shellQuote(GATES_SH)} ${shellQuote(pkg)} fast`;
      const run = await runGateCommand(
        root,
        { id: "package-gates", command, env: { TMPDIR: ".cache/gate" } },
        command,
        { FACTORY_TEST_SLOTS: "1", FACTORY_GATE_CPUS: "1" },
        undefined,
        healthy,
      );
      expect(run.result.code).toBe(0);
      expect(run.result.stderr).toMatch(/run budget/i);
      const store = testDurationsPath(pkg);
      expect(
        readTestDurations(store).files["test/a.test.ts"]?.durationMs,
      ).toBeGreaterThan(0);
      expect(fs.readdirSync(path.dirname(store))).toEqual([
        path.basename(store),
      ]);

      const secondBudget = await resolveGateRunBudget({
        cwd: root,
        gate: { id: "package-gates", command, env: { TMPDIR: ".cache/gate" } },
        command,
        platform: "linux",
        env: { FACTORY_TEST_SLOTS: "1", FACTORY_GATE_CPUS: "1" },
      });
      expect(part(secondBudget!.budget, "recorded")).toBe("1");
      expect(part(secondBudget!.budget, "unknown")).toBe("0");

      const legacyRun = await runGateCommand(
        root,
        {
          id: "package-gates",
          command,
          env: { TMPDIR: ".cache/gate" },
          timeoutSec: 60,
        },
        command,
        { FACTORY_TEST_SLOTS: "1", FACTORY_GATE_CPUS: "1" },
        undefined,
        healthy,
      );
      expect(legacyRun.result.code).toBe(0);
      expect(
        readTestDurations(store).files["test/a.test.ts"]?.durationMs,
      ).toBeGreaterThan(0);
      expect(fs.readdirSync(path.dirname(store))).toEqual([
        path.basename(store),
      ]);
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = previousUserProfile;
    }
  });
});

describe("kernel gate run budget lease waits", () => {
  it("counts a gate's lease queue wait separately from its active wall", async () => {
    const root = makeTmp("gate-wait-budget-");
    const dbPath = path.join(root, "leases.sqlite");
    const marker = path.join(root, "ran.txt");
    const waitsPathFile = path.join(root, "waits-path.txt");
    const tmpWaitsPathFile = `${waitsPathFile}.tmp`;
    const hold = await acquireLease(
      {
        semaphores: [{ name: "waitgate", max: 1, declaredIn: "test.yaml" }],
        priority: 0,
        waitLimitMs: 5_000,
      },
      { dbPath },
    );
    try {
      const cli = `${shellQuote(process.execPath)} ${shellQuote(FACTORY_BIN)}`;
      // Git sh on Windows halves doubled backslashes in its command line.
      const recordWaitsPath = shellQuote(
        [
          'const fs = require("node:fs");',
          `fs.writeFileSync(${JSON.stringify(tmpWaitsPathFile.replaceAll("\\", "/"))}, process.env[${JSON.stringify(RUN_WAITS_PATH_ENV)}] ?? "");`,
          `fs.renameSync(${JSON.stringify(tmpWaitsPathFile.replaceAll("\\", "/"))}, ${JSON.stringify(waitsPathFile.replaceAll("\\", "/"))});`,
        ].join(" "),
      );
      const inner = shellQuote(
        `require("node:fs").writeFileSync(${JSON.stringify(marker.replaceAll("\\", "/"))}, "ran")`,
      );
      const command = `${shellQuote(process.execPath)} -e ${recordWaitsPath} && ${cli} lease run --semaphore waitgate=1 --wait-ms 15000 -- ${shellQuote(process.execPath)} -e ${inner}`;
      let settled = false;
      const running = runDeclaredGate(
        root,
        // Wall well above CLI startup on Windows; the hold outlasts it.
        { id: "wait-gate", command, timeoutSec: 6 },
        undefined,
        undefined,
        { FACTORY_LEASE_DB: dbPath },
      ).then(
        (value) => {
          settled = true;
          return { ok: true as const, value };
        },
        (error: unknown) => {
          settled = true;
          return { ok: false as const, error };
        },
      );
      await waitFor(
        () =>
          settled || readLeaseStoreStatus({ dbPath }).waiting.length === 1
            ? true
            : undefined,
        "gate lease waiter queued",
        20_000,
      );
      if (!settled) {
        await waitFor(
          () => {
            if (settled) return true;
            if (!fs.existsSync(waitsPathFile)) return undefined;
            const waitsPath = fs.readFileSync(waitsPathFile, "utf8").trim();
            return waitsPath !== "" && runWaitsMs(waitsPath) >= 6_000
              ? true
              : undefined;
          },
          "gate lease wait exceeding the active wall",
          12_000,
        );
      }
      await hold.release();
      const outcome = await running;
      if (!outcome.ok) throw outcome.error;
      const run = outcome.value;
      expect(run.res.code).toBe(0);
      expect(run.check.ok).toBe(true);
      expect(fs.readFileSync(marker, "utf8")).toBe("ran");
      expect(run.res.waitedMs ?? 0).toBeGreaterThanOrEqual(6_000);
      const details = run.check.details as Record<string, unknown>;
      expect(details.gateQueueWaitMs).toBeGreaterThanOrEqual(6_000);
      expect(details.gateWallMs).toBeLessThan(6_000);
    } finally {
      await hold.release();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("routes an expired lease queue wait to the infrastructure path", async () => {
    const root = makeTmp("gate-wait-timeout-");
    const dbPath = path.join(root, "leases.sqlite");
    const hold = await acquireLease(
      {
        semaphores: [{ name: "waitgate", max: 1, declaredIn: "test.yaml" }],
        priority: 0,
        waitLimitMs: 5_000,
      },
      { dbPath },
    );
    try {
      const cli = `${shellQuote(process.execPath)} ${shellQuote(FACTORY_BIN)}`;
      const command = `${cli} lease acquire --semaphore waitgate=1 --wait-ms 120`;
      const run = await runDeclaredGate(
        root,
        { id: "wait-gate", command },
        undefined,
        undefined,
        { FACTORY_LEASE_DB: dbPath },
      );
      expect(run.check.ok).toBe(false);
      expect(run.check.summary).toBe("lease wait timed out");
      expect(isInfraCheck(run.check)).toBe(true);
      const details = run.check.details as Record<string, unknown>;
      expect(details.kind).toBe("infra");
      expect(details.cause).toBe("lease wait timed out");
      expect(
        (details.firstRun as { summary?: string } | undefined)?.summary,
      ).toBe("lease wait timed out");
    } finally {
      await hold.release();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("formats a budget wall with the same precision as a declared wall", () => {
    expect(
      gateRunWallSec({ timeoutSec: 60 }, "linux", {
        version: 1,
        limitMs: 123_400,
        parts: [],
      }),
    ).toBe(123.4);
    expect(gateRunWallSec({ timeoutSec: 60 }, "linux")).toBe(60);
  });
});
