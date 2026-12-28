import { describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { slotRefusalHolders } from "../../scripts/run-tests-cached-core.js";
import {
  remainingSuiteTimeoutSec,
  SLOT_RUN_RESERVE_MS,
  slotWaitBudgetMs,
  slowSlotCount,
} from "../../scripts/run-tests-slot-admission.js";
import { hostOs } from "../../src/core/os/index.js";
import { acquireTestSlot } from "../../src/core/test-slots.js";
import { GATE_DEADLINE_ENV } from "../../src/kernel/gates-deadline.js";
import { writeStubExecutable } from "../helpers/stub-exe.js";
import { makeTmp } from "../helpers/tmp.js";

const PACKAGE_ROOT = path.resolve(import.meta.dir, "../..");
const RUNNER = path.resolve(PACKAGE_ROOT, "scripts/run-tests.ts");

/**
 * A `bun` stand-in that logs start/end events with the suite label and writes
 * a valid passing JUnit report covering every forwarded test file.
 */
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
      "await Bun.sleep(sleepMs);",
      "fs.appendFileSync(log, `${label}:end:${Date.now()}\\n`);",
      'const suites = files.map((file) => `<testsuite name="${file}" file="${file}" tests="1" failures="0"><testcase name="ok" file="${file}"/></testsuite>`).join("");',
      'fs.writeFileSync(outfile, `<?xml version="1.0"?>\\n<testsuites>${suites}</testsuites>\\n`);',
    ].join("\n"),
  );
}

interface Fixture {
  dir: string;
  slotDir: string;
  log: string;
}

function setup(): Fixture {
  const dir = makeTmp("run-tests-admission-");
  writeSuiteShim(dir);
  return {
    dir,
    slotDir: path.join(dir, "slots"),
    log: path.join(dir, "events.log"),
  };
}

function runnerEnv(
  fixture: Fixture,
  extra: Record<string, string>,
): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of [
    "FACTORY_TEST_SLOT_HELD",
    "FACTORY_GATE_CPUS",
    "FACTORY_JUNIT_PATH",
    "FACTORY_FLAKE_PATH",
    "FACTORY_SLOT_REFUSAL_PATH",
    "FACTORY_SLOT_WAIT_SEC",
    "FACTORY_SUITE_TIMEOUT_SEC",
    "FACTORY_RUN_WAITS_PATH",
    "FACTORY_RUN_BUDGET",
    GATE_DEADLINE_ENV,
  ]) {
    delete env[name];
  }
  return {
    ...env,
    PATH: `${fixture.dir}${path.delimiter}${process.env.PATH ?? ""}`,
    FACTORY_TEST_SLOT_DIR: fixture.slotDir,
    SHIM_LOG: fixture.log,
    ...extra,
  };
}

function runSuite(
  fixture: Fixture,
  suite: string,
  extra: Record<string, string>,
): Promise<{ code: number; stderr: string }> {
  return new Promise((resolve) => {
    let stderr = "";
    const child = spawn(process.execPath, [RUNNER, "--suite", suite], {
      cwd: PACKAGE_ROOT,
      env: runnerEnv(fixture, extra),
      stdio: ["ignore", "ignore", "pipe"],
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("close", (code) => resolve({ code: code ?? -1, stderr }));
  });
}

function parseEvents(
  log: string,
): Array<{ label: string; kind: "start" | "end"; ts: number }> {
  return fs
    .readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [label, kind, ts] = line.split(":");
      return {
        label: label ?? "",
        kind: (kind ?? "start") as "start" | "end",
        ts: Number(ts ?? "0"),
      };
    });
}

function slotFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((name) => name.startsWith("slot-"));
}

async function waitForLog(log: string, needle: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (fs.existsSync(log) && fs.readFileSync(log, "utf8").includes(needle)) {
      return;
    }
    await Bun.sleep(25);
  }
  throw new Error(`timed out waiting for ${needle} in ${log}`);
}

/** Occupy both slots of a 2-slot pool using two distinct live processes. */
async function occupyTwoSlots(slotDir: string): Promise<() => void> {
  const release0 = await acquireTestSlot({
    dir: slotDir,
    slots: 2,
    hostOs: hostOs(),
  });
  const holder = spawn(
    process.execPath,
    [
      "-e",
      `const { acquireTestSlot } = await import(${JSON.stringify(path.resolve(PACKAGE_ROOT, "src/core/test-slots.js"))});
       const { hostOs } = await import(${JSON.stringify(path.resolve(PACKAGE_ROOT, "src/core/os/index.js"))});
       await acquireTestSlot({ dir: ${JSON.stringify(slotDir)}, slots: 2, hostOs: hostOs() });
       console.log("held");
       setInterval(() => {}, 1000);`,
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  await new Promise<void>((resolve, reject) => {
    holder.stdout.once("data", () => resolve());
    holder.once("exit", (code) =>
      reject(new Error(`slot holder exited early (${code})`)),
    );
  });
  return () => {
    release0?.();
    holder.kill("SIGKILL");
  };
}

describe("slot admission budgets", () => {
  const now = 1_700_000_000_000;
  const at = (offsetMs: number) => String(now + offsetMs);

  it("reserves one slot for non-slow runs only when the pool has multiple slots", () => {
    expect(slowSlotCount(1)).toBe(1);
    expect(slowSlotCount(2)).toBe(1);
    expect(slowSlotCount(3)).toBe(2);
    expect(slowSlotCount(4)).toBe(3);
  });

  it("sizes slot wait to remaining gate wall minus run reserve unless overridden", () => {
    expect(slotWaitBudgetMs({}, now)).toBe(600_000);
    expect(slotWaitBudgetMs({ [GATE_DEADLINE_ENV]: at(900_000) }, now)).toBe(
      900_000 - SLOT_RUN_RESERVE_MS,
    );
    expect(slotWaitBudgetMs({ [GATE_DEADLINE_ENV]: at(1_800_000) }, now)).toBe(
      1_800_000 - SLOT_RUN_RESERVE_MS,
    );
    expect(
      slotWaitBudgetMs(
        { [GATE_DEADLINE_ENV]: at(SLOT_RUN_RESERVE_MS - 10_000) },
        now,
      ),
    ).toBe(0);
    expect(
      slotWaitBudgetMs(
        {
          FACTORY_SLOT_WAIT_SEC: "12",
          [GATE_DEADLINE_ENV]: at(900_000),
        },
        now,
      ),
    ).toBe(12_000);
    expect(
      slotWaitBudgetMs(
        {
          FACTORY_SLOT_WAIT_SEC: "0",
          [GATE_DEADLINE_ENV]: at(900_000),
        },
        now,
      ),
    ).toBe(900_000 - SLOT_RUN_RESERVE_MS);
    for (const raw of ["", "abc", "0", "-10"]) {
      expect(slotWaitBudgetMs({ [GATE_DEADLINE_ENV]: raw }, now)).toBe(600_000);
    }
  });

  it("clamps suite timeout to remaining gate wall after slot wait", () => {
    expect(remainingSuiteTimeoutSec(900, {}, now)).toBe(900);
    expect(
      remainingSuiteTimeoutSec(900, { [GATE_DEADLINE_ENV]: at(342_000) }, now),
    ).toBe(342);
    expect(
      remainingSuiteTimeoutSec(300, { [GATE_DEADLINE_ENV]: at(700_000) }, now),
    ).toBe(300);
    expect(
      remainingSuiteTimeoutSec(
        0.001,
        { [GATE_DEADLINE_ENV]: at(-60_000) },
        now,
      ),
    ).toBe(0.001);
    expect(
      remainingSuiteTimeoutSec(
        Number.POSITIVE_INFINITY,
        { [GATE_DEADLINE_ENV]: at(123_456) },
        now,
      ),
    ).toBe(123.456);
    for (const raw of ["", "abc", "0", "-10"]) {
      expect(
        remainingSuiteTimeoutSec(900, { [GATE_DEADLINE_ENV]: raw }, now),
      ).toBe(900);
    }
  });
});

describe("slow-suite slot reservation", () => {
  it("serializes two slow suites on a 2-slot pool so fast runs alongside the first slow suite", async () => {
    const fixture = setup();
    const slowA = runSuite(fixture, "kernel-contracts", {
      FACTORY_TEST_SLOTS: "2",
      SHIM_LABEL: "slowA",
      SHIM_SLEEP_MS: "2500",
    });
    await waitForLog(fixture.log, "slowA:start:");
    const slowB = runSuite(fixture, "cli-tooling", {
      FACTORY_TEST_SLOTS: "2",
      SHIM_LABEL: "slowB",
      SHIM_SLEEP_MS: "500",
    });
    const fast = runSuite(fixture, "fast", {
      FACTORY_TEST_SLOTS: "2",
      SHIM_LABEL: "fast",
      SHIM_SLEEP_MS: "500",
    });
    const [resA, resB, resF] = await Promise.all([slowA, slowB, fast]);
    expect(resA.code).toBe(0);
    expect(resB.code).toBe(0);
    expect(resF.code).toBe(0);

    const events = parseEvents(fixture.log);
    const byKey = (label: string, kind: "start" | "end") =>
      events.find((event) => event.label === label && event.kind === kind)
        ?.ts ?? 0;
    // Fast ran inside slowA's window while slowB waited for slowA to finish.
    expect(byKey("fast", "end")).toBeLessThan(byKey("slowA", "end"));
    expect(byKey("slowB", "start")).toBeGreaterThanOrEqual(
      byKey("slowA", "end"),
    );
    expect(slotFiles(fixture.slotDir)).toEqual([]);
    expect(slotFiles(path.join(fixture.slotDir, "slow"))).toEqual([]);
  });

  it("lets a slow suite run on a 1-slot pool without creating a slow subdir", async () => {
    const fixture = setup();
    const res = await runSuite(fixture, "kernel-contracts", {
      FACTORY_TEST_SLOTS: "1",
      SHIM_LABEL: "slowOnly",
      SHIM_SLEEP_MS: "200",
    });
    expect(res.code).toBe(0);
    expect(fs.existsSync(path.join(fixture.slotDir, "slow"))).toBe(false);
    expect(slotFiles(fixture.slotDir)).toEqual([]);
  });

  it("releases the slow slot when a slow suite times out waiting on occupied host slots", async () => {
    const fixture = setup();
    const releaseBoth = await occupyTwoSlots(fixture.slotDir);
    const record = path.join(fixture.dir, "refusal.json");
    try {
      const res = await runSuite(fixture, "kernel-contracts", {
        FACTORY_TEST_SLOTS: "2",
        FACTORY_SLOT_WAIT_SEC: "1",
        FACTORY_SLOT_REFUSAL_PATH: record,
        SHIM_LABEL: "slowBlocked",
      });
      expect(res.code).toBe(126);
      expect(res.stderr).toContain("tests gate: test slot wait exceeded:");
      expect(slotRefusalHolders(fs.readFileSync(record, "utf8"))?.length).toBe(
        2,
      );
      expect(slotFiles(path.join(fixture.slotDir, "slow"))).toEqual([]);
    } finally {
      releaseBoth();
    }
  });

  it("exits 126 immediately on a full pool when remaining gate wall is inside the run reserve", async () => {
    const fixture = setup();
    const releaseBoth = await occupyTwoSlots(fixture.slotDir);
    try {
      const started = Date.now();
      const res = await runSuite(fixture, "fast", {
        FACTORY_TEST_SLOTS: "2",
        [GATE_DEADLINE_ENV]: String(Date.now() + 60_000),
        SHIM_LABEL: "fastTight",
      });
      expect(res.code).toBe(126);
      expect(res.stderr).toContain("tests gate: test slot wait exceeded:");
      expect(Date.now() - started).toBeLessThan(15_000);
      expect(fs.existsSync(fixture.log)).toBe(false);
    } finally {
      releaseBoth();
    }
  });

  it("claims a free slot even when remaining gate wall is inside the run reserve", async () => {
    const fixture = setup();
    const res = await runSuite(fixture, "fast", {
      FACTORY_TEST_SLOTS: "2",
      [GATE_DEADLINE_ENV]: String(Date.now() + 60_000),
      SHIM_LABEL: "fastFree",
      SHIM_SLEEP_MS: "200",
    });
    expect(res.code).toBe(0);
    expect(fs.existsSync(fixture.log)).toBe(true);
  });
});
