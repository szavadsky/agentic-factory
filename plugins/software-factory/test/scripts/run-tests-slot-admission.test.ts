import { describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { slotRefusalHolders } from "../../scripts/run-tests-cached-core.js";
import {
  remainingSuiteTimeoutSec,
  slotWaitBudgetMs,
  slowSlotCount,
} from "../../scripts/run-tests-slot-admission.js";
import { HOST_SPEED_MEASUREMENT_ENV } from "../../src/core/host-speed.js";
import {
  launchScratchRoot,
  setLaunchScratchRoot,
} from "../../src/core/launch-scratch.js";
import { hostOs } from "../../src/core/os/index.js";
import { shellQuote } from "../../src/core/shell-quote.js";
import { acquireTestSlot } from "../../src/core/test-slots.js";
import { runGateCommand } from "../../src/kernel/gate-command.js";
import { GATE_DEADLINE_ENV } from "../../src/kernel/gates-deadline.js";
import { releaseWhenWaitStarts } from "../helpers/gate-wait.js";
import { hostSpeed } from "../helpers/host-speed.js";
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

  it("uses the slot wait limit and ignores an exported gate deadline", () => {
    expect(slotWaitBudgetMs({})).toBe(600_000);
    expect(slotWaitBudgetMs({ FACTORY_SLOT_WAIT_SEC: "12" })).toBe(12_000);
    expect(
      slotWaitBudgetMs({
        FACTORY_SLOT_WAIT_SEC: "12",
        [GATE_DEADLINE_ENV]: at(60_000),
      }),
    ).toBe(12_000);
    for (const raw of ["", "abc", "0", "-10"]) {
      expect(slotWaitBudgetMs({ FACTORY_SLOT_WAIT_SEC: raw })).toBe(600_000);
      expect(
        slotWaitBudgetMs({
          FACTORY_SLOT_WAIT_SEC: raw,
          [GATE_DEADLINE_ENV]: at(60_000),
        }),
      ).toBe(600_000);
    }
    for (const offset of [-60_000, 60_000, 900_000, 1_800_000]) {
      expect(slotWaitBudgetMs({ [GATE_DEADLINE_ENV]: at(offset) })).toBe(
        600_000,
      );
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

  it("waits for the slot limit rather than a tight gate deadline on a full pool", async () => {
    const fixture = setup();
    const releaseBoth = await occupyTwoSlots(fixture.slotDir);
    const record = path.join(fixture.dir, "refusal.json");
    try {
      const started = Date.now();
      const res = await runSuite(fixture, "fast", {
        FACTORY_TEST_SLOTS: "2",
        FACTORY_SLOT_WAIT_SEC: "1",
        FACTORY_SLOT_REFUSAL_PATH: record,
        [GATE_DEADLINE_ENV]: String(Date.now() + 60_000),
        SHIM_LABEL: "fastTight",
      });
      expect(res.code).toBe(126);
      expect(res.stderr).toContain("tests gate: test slot wait exceeded:");
      expect(Date.now() - started).toBeGreaterThanOrEqual(900);
      expect(slotRefusalHolders(fs.readFileSync(record, "utf8"))?.length).toBe(
        2,
      );
      expect(fs.existsSync(fixture.log)).toBe(false);
    } finally {
      releaseBoth();
    }
  });

  it("claims a free slot under a tight gate deadline", async () => {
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

describe("gate run budget across slot waits", () => {
  const GATE_WALL_SEC = 4;
  const SLOT_WAIT_SEC = 5;
  const RELEASE_DELAY_MS = 4_500;

  function hostSpeedEnv(): Record<string, string> {
    return {
      [HOST_SPEED_MEASUREMENT_ENV]: JSON.stringify(hostSpeed(1)),
    };
  }

  function gateCommand(): string {
    return `${shellQuote(process.execPath)} ${shellQuote(RUNNER)} pass.test.ts`;
  }

  function gateEnv(
    fixture: Fixture,
    extra: NodeJS.ProcessEnv,
  ): NodeJS.ProcessEnv {
    return {
      PATH: `${fixture.dir}${path.delimiter}${process.env.PATH ?? ""}`,
      SHIM_LOG: fixture.log,
      FACTORY_TEST_SLOTS: "2",
      FACTORY_GATE_CPUS: "1",
      FACTORY_TEST_SLOT_DIR: fixture.slotDir,
      FACTORY_TEST_SLOT_HELD: undefined,
      ...extra,
    };
  }

  it("waits within the slot limit and expires as infra from it without touching the gate wall", async () => {
    const fixture = setup();
    fs.writeFileSync(path.join(fixture.dir, "pass.test.ts"), "");
    const releaseBoth = await occupyTwoSlots(fixture.slotDir);
    const record = path.join(fixture.dir, "refusal.json");
    const command = gateCommand();
    try {
      const run = await runGateCommand(
        fixture.dir,
        { id: "tests", command, timeoutSec: GATE_WALL_SEC },
        command,
        gateEnv(fixture, {
          ...hostSpeedEnv(),
          FACTORY_SLOT_WAIT_SEC: String(SLOT_WAIT_SEC),
          FACTORY_SLOT_REFUSAL_PATH: record,
        }),
        undefined,
        { platform: "linux", shellScratchProblems: () => [] },
      );
      expect(run.result.code).toBe(126);
      expect(run.result.timedOut).toBe(false);
      expect(run.result.stderr).toContain(
        "tests gate: test slot wait exceeded:",
      );
      expect(run.result.waitedMs ?? 0).toBeGreaterThanOrEqual(
        SLOT_WAIT_SEC * 1000 - 200,
      );
      expect(run.result.waitedMs ?? 0).toBeGreaterThan(GATE_WALL_SEC * 1000);
      expect(slotRefusalHolders(fs.readFileSync(record, "utf8"))?.length).toBe(
        2,
      );
      expect(fs.existsSync(fixture.log)).toBe(false);
    } finally {
      releaseBoth();
    }
  });

  it("passes after a slot wait outlasts a small declared gate wall", async () => {
    const fixture = setup();
    fs.writeFileSync(path.join(fixture.dir, "pass.test.ts"), "");
    const releaseBoth = await occupyTwoSlots(fixture.slotDir);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      releaseBoth();
    };
    const previousScratchRoot = launchScratchRoot();
    let cancel: (() => void) | undefined;
    const command = gateCommand();
    try {
      setLaunchScratchRoot(fixture.dir);
      cancel = releaseWhenWaitStarts(fixture.dir, RELEASE_DELAY_MS, release);
      const run = await runGateCommand(
        fixture.dir,
        { id: "tests", command, timeoutSec: GATE_WALL_SEC },
        command,
        gateEnv(fixture, {
          ...hostSpeedEnv(),
          SHIM_SLEEP_MS: "200",
          FACTORY_SLOT_WAIT_SEC: String(SLOT_WAIT_SEC + 5),
        }),
        undefined,
        { platform: "linux", shellScratchProblems: () => [] },
      );
      expect(run.result.code).toBe(0);
      expect(run.result.timedOut).toBe(false);
      expect(run.result.waitedMs ?? 0).toBeGreaterThan(GATE_WALL_SEC * 1000);
      expect(run.result.waitedMs ?? 0).toBeGreaterThanOrEqual(
        RELEASE_DELAY_MS - 200,
      );
      expect(fs.readFileSync(fixture.log, "utf8")).toContain("run:end");
    } finally {
      cancel?.();
      release();
      setLaunchScratchRoot(previousScratchRoot);
    }
  });
});
