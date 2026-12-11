import { describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hostOs } from "../../src/core/os/index.js";
import { acquireTestSlot } from "../../src/core/test-slots.js";
import { writeStubExecutable } from "../helpers/stub-exe.js";
import { makeTmp } from "../helpers/tmp.js";

const PACKAGE_ROOT = path.resolve(import.meta.dir, "../..");
const RUNNER = path.resolve(PACKAGE_ROOT, "scripts/run-tests.ts");

/** The JUnit report the shim writes: one green test file. */
const JUNIT =
  '<?xml version="1.0"?>\n<testsuites><testsuite name="a.test.ts" file="a.test.ts" tests="1" failures="0"><testcase name="ok" file="a.test.ts"/></testsuite></testsuites>\n';

/** The reporter file the runner asked for, read from the shim's arguments. */
const REPORTER_OUTFILE =
  'const outfile = args.find((arg) => arg.startsWith("--reporter-outfile="))?.slice("--reporter-outfile=".length);';

/** A single-quoted POSIX shell word. */
function shQuote(word: string): string {
  return `'${word.replaceAll("'", `'\\''`)}'`;
}

/**
 * A `bun` stand-in the runner spawns. The shim body is a Bun file with
 * another name; on POSIX a `sh` launcher starts it, because a `bun`-named
 * `#!/usr/bin/env bun` script first on PATH would re-enter itself.
 */
function writeBunShim(dir: string, script: string): void {
  if (process.platform === "win32") {
    writeStubExecutable(dir, "bun", script);
    return;
  }
  const launch = path.join(dir, "bun-shim.ts");
  fs.writeFileSync(launch, `${script}\n`, "utf8");
  fs.writeFileSync(
    path.join(dir, "bun"),
    `#!/bin/sh\nexec ${shQuote(process.execPath)} ${shQuote(launch)} "$@"\n`,
    { mode: 0o755 },
  );
}

/** A `bun` stand-in that logs start and end around a short sleep and passes. */
function writeSleepShim(dir: string): void {
  writeBunShim(
    dir,
    [
      'import fs from "node:fs";',
      "const args = process.argv.slice(2);",
      REPORTER_OUTFILE,
      'fs.appendFileSync(process.env.SHIM_ARGS ?? "", args.join(" ") + "\\n");',
      'fs.appendFileSync(process.env.SHIM_LOG ?? "", "start\\n");',
      "await Bun.sleep(1500);",
      'fs.appendFileSync(process.env.SHIM_LOG ?? "", "end\\n");',
      `fs.writeFileSync(outfile, ${JSON.stringify(JUNIT)});`,
    ].join("\n"),
  );
}

interface Env {
  dir: string;
  slotDir: string;
  log: string;
  args: string;
}

function setup(): Env {
  const dir = makeTmp("run-tests-slots-");
  writeSleepShim(dir);
  return {
    dir,
    slotDir: path.join(dir, "slots"),
    log: path.join(dir, "log"),
    args: path.join(dir, "args"),
  };
}

/** Admission runs: no inherited nesting marker, a private slot dir. */
function runnerEnv(env: Env, extra: Record<string, string>): NodeJS.ProcessEnv {
  const result = { ...process.env };
  for (const name of [
    "FACTORY_TEST_SLOT_HELD",
    "FACTORY_GATE_CPUS",
    "FACTORY_JUNIT_PATH",
    "FACTORY_FLAKE_PATH",
  ]) {
    delete result[name];
  }
  return {
    ...result,
    PATH: `${env.dir}${path.delimiter}${process.env.PATH ?? ""}`,
    FACTORY_TEST_SLOT_DIR: env.slotDir,
    SHIM_LOG: env.log,
    SHIM_ARGS: env.args,
    ...extra,
  };
}

function runner(env: Env, extra: Record<string, string>): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [RUNNER, "a.test.ts"], {
      cwd: env.dir,
      env: runnerEnv(env, extra),
      stdio: "ignore",
    });
    child.on("close", (code) => resolve(code ?? -1));
  });
}

function peakConcurrency(log: string): { peak: number; ends: number } {
  let live = 0;
  let peak = 0;
  let ends = 0;
  for (const line of fs.readFileSync(log, "utf8").trim().split("\n")) {
    live += line === "start" ? 1 : -1;
    if (line === "end") ends++;
    peak = Math.max(peak, live);
  }
  return { peak, ends };
}

describe("host test slots", () => {
  it("lets at most `slots` concurrent runs hold bun at once and runs the rest after", async () => {
    const env = setup();
    const codes = await Promise.all(
      [1, 2, 3, 4].map(() => runner(env, { FACTORY_TEST_SLOTS: "2" })),
    );
    expect(codes).toEqual([0, 0, 0, 0]);
    const { peak, ends } = peakConcurrency(env.log);
    expect(ends).toBe(4);
    // Two slots bound the pool; startup jitter can leave a run briefly alone.
    expect(peak).toBeLessThanOrEqual(2);
    expect(
      fs.readdirSync(env.slotDir).filter((name) => name.startsWith("slot-")),
    ).toEqual([]);
  }, 120_000);

  it("caps each holder at floor(cpus / slots) and lets the gate budget only lower it", async () => {
    const env = setup();
    const cores = os.cpus().length;
    const expectedFor = (slots: number, gate?: number): number =>
      Math.min(
        12,
        Math.max(1, Math.floor(cores / slots)),
        gate ?? Number.POSITIVE_INFINITY,
      );
    const cases: Array<[string, string | undefined, number]> = [
      ["2", undefined, expectedFor(2)],
      ["4", "99", expectedFor(4)],
      ["1", "1", 1],
    ];
    for (const [slots, gate, expected] of cases) {
      fs.rmSync(env.args, { force: true });
      const code = await runner(env, {
        FACTORY_TEST_SLOTS: slots,
        ...(gate ? { FACTORY_GATE_CPUS: gate } : {}),
      });
      expect(code).toBe(0);
      expect(fs.readFileSync(env.args, "utf8")).toContain(
        `--parallel=${expected}`,
      );
    }
  }, 120_000);

  it("skips admission when nested, even with every slot held", async () => {
    const env = setup();
    fs.mkdirSync(env.slotDir, { recursive: true });
    fs.writeFileSync(
      path.join(env.slotDir, "slot-0"),
      `${process.pid} ${hostOs().processStartTime(process.pid)}`,
    );
    const code = await runner(env, {
      FACTORY_TEST_SLOTS: "1",
      FACTORY_TEST_SLOT_HELD: "1",
    });
    expect(code).toBe(0);
    expect(fs.existsSync(env.log)).toBe(true);
  }, 60_000);

  it("hands a SIGKILLed holder's slot to the next waiter", async () => {
    const env = setup();
    const holder = spawn(
      process.execPath,
      [
        "-e",
        `const { acquireTestSlot } = await import(${JSON.stringify(path.resolve(import.meta.dir, "../../src/core/test-slots.js"))});
         const { hostOs } = await import(${JSON.stringify(path.resolve(import.meta.dir, "../../src/core/os/index.js"))});
         await acquireTestSlot({ dir: ${JSON.stringify(env.slotDir)}, slots: 1, hostOs: hostOs() });
         console.log("held");
         setInterval(() => {}, 1000);`,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    await new Promise<void>((resolve) =>
      holder.stdout.once("data", () => resolve()),
    );
    let waited = false;
    const waiter = acquireTestSlot({
      dir: env.slotDir,
      slots: 1,
      hostOs: hostOs(),
      onWait: () => {
        waited = true;
        holder.kill("SIGKILL");
      },
    });
    const release = await waiter;
    expect(waited).toBe(true);
    expect(release).toBeDefined();
    release?.();
  });

  it("treats a claim whose pid now names another process as stale", async () => {
    const env = setup();
    fs.mkdirSync(env.slotDir, { recursive: true });
    fs.writeFileSync(
      path.join(env.slotDir, "slot-0"),
      `${process.pid} not-my-start-time`,
    );
    const release = await acquireTestSlot({
      dir: env.slotDir,
      slots: 1,
      hostOs: hostOs(),
    });
    expect(release).toBeDefined();
    release?.();
  });

  it("stops waiting when cancelled", async () => {
    const env = setup();
    const first = await acquireTestSlot({
      dir: env.slotDir,
      slots: 1,
      hostOs: hostOs(),
    });
    let polls = 0;
    const second = await acquireTestSlot({
      dir: env.slotDir,
      slots: 1,
      hostOs: hostOs(),
      cancelled: () => ++polls > 2,
    });
    expect(second).toBeUndefined();
    first?.();
  });

  it("keeps a live holder whose start time contains spaces and evicts a mismatched one", async () => {
    const env = setup();
    fs.mkdirSync(env.slotDir, { recursive: true });
    const spaced = "Thu Dec  3 10:00:01 2026";
    const darwinLike = {
      ...hostOs(),
      processStartTime: () => spaced,
    };
    const claim = path.join(env.slotDir, "slot-0");
    fs.writeFileSync(claim, `${process.pid} ${spaced}`);
    let polls = 0;
    const blocked = await acquireTestSlot({
      dir: env.slotDir,
      slots: 1,
      hostOs: darwinLike,
      cancelled: () => ++polls > 2,
    });
    expect(blocked).toBeUndefined();
    expect(fs.readFileSync(claim, "utf8")).toBe(`${process.pid} ${spaced}`);

    fs.writeFileSync(claim, `${process.pid} Fri Jan  1 00:00:00 2027`);
    const release = await acquireTestSlot({
      dir: env.slotDir,
      slots: 1,
      hostOs: darwinLike,
    });
    expect(release).toBeDefined();
    release?.();
  });

  it("gives the tests bun none of the slot, junit or flake variables", async () => {
    const env = setup();
    writeBunShim(
      env.dir,
      [
        'import fs from "node:fs";',
        "const args = process.argv.slice(2);",
        REPORTER_OUTFILE,
        "const values = [",
        "  process.env.FACTORY_TEST_SLOT_HELD,",
        "  process.env.FACTORY_JUNIT_PATH,",
        "  process.env.FACTORY_FLAKE_PATH,",
        '].map((value) => value ?? "unset");',
        'fs.writeFileSync(process.env.SHIM_LOG ?? "", values.join("|") + "\\n");',
        `fs.writeFileSync(outfile, ${JSON.stringify(JUNIT)});`,
      ].join("\n"),
    );
    const code = await runner(env, {
      FACTORY_TEST_SLOT_HELD: "1",
      FACTORY_JUNIT_PATH: path.join(env.dir, "junit.xml"),
      FACTORY_FLAKE_PATH: path.join(env.dir, "flake.json"),
    });
    expect(code).toBe(0);
    expect(fs.readFileSync(env.log, "utf8").trim()).toBe("unset|unset|unset");
  }, 60_000);
});

describe("shared and unslotted slot admission", () => {
  it("reuses an existing slot when shareClaim is set for the same invocation pid", async () => {
    const env = setup();
    const [first, second] = await Promise.all([
      acquireTestSlot({
        dir: env.slotDir,
        slots: 2,
        hostOs: hostOs(),
        pid: process.pid,
        shareClaim: true,
      }),
      acquireTestSlot({
        dir: env.slotDir,
        slots: 2,
        hostOs: hostOs(),
        pid: process.pid,
        shareClaim: true,
      }),
    ]);
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(
      fs.readdirSync(env.slotDir).filter((name) => name.startsWith("slot-")),
    ).toHaveLength(1);
    first?.();
    second?.();
    expect(
      fs.readdirSync(env.slotDir).filter((name) => name.startsWith("slot-")),
    ).toEqual([]);

    // Also when slot-0 is held by another holder, shareClaim claims slot-1
    // once and reuses it without blocking on slot-0 or taking a third slot.
    const other = await acquireTestSlot({
      dir: env.slotDir,
      slots: 2,
      hostOs: hostOs(),
    });
    expect(other).toBeDefined();
    const sharedA = await acquireTestSlot({
      dir: env.slotDir,
      slots: 2,
      hostOs: hostOs(),
      pid: process.ppid,
      shareClaim: true,
    });
    const sharedB = await acquireTestSlot({
      dir: env.slotDir,
      slots: 2,
      hostOs: hostOs(),
      pid: process.ppid,
      shareClaim: true,
    });
    expect(sharedA).toBeDefined();
    expect(sharedB).toBeDefined();
    expect(
      fs
        .readdirSync(env.slotDir)
        .filter((name) => name.startsWith("slot-"))
        .sort(),
    ).toEqual(["slot-0", "slot-1"]);
    sharedA?.();
    other?.();
  });

  it("lets test workers under a runner slot skip admission without self-deadlock", async () => {
    const env = setup();
    const marker = path.join(env.dir, "worker-env.txt");
    const innerTest = path.join(env.dir, "inner.test.ts");
    fs.writeFileSync(
      innerTest,
      [
        'import { expect, it } from "bun:test";',
        'import fs from "node:fs";',
        `it("records worker markers", () => {`,
        `  fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify({`,
        "    held: process.env.FACTORY_TEST_SLOT_HELD,",
        "    runner: process.env.FACTORY_TEST_SLOT_RUNNER,",
        "    worker: process.env.BUN_TEST_WORKER_ID,",
        "  }));",
        "  expect(process.env.FACTORY_TEST_SLOT_HELD).toBe('1');",
        "});",
      ].join("\n"),
    );

    const childEnv = { ...process.env };
    for (const name of [
      "FACTORY_TEST_SLOT_HELD",
      "FACTORY_TEST_SLOT_RUNNER",
      "FACTORY_GATE_CPUS",
      "FACTORY_JUNIT_PATH",
      "FACTORY_FLAKE_PATH",
      "BUN_TEST_WORKER_ID",
    ]) {
      delete childEnv[name];
    }
    const code = await new Promise<number>((resolve, reject) => {
      const child = spawn(process.execPath, [RUNNER, innerTest], {
        cwd: PACKAGE_ROOT,
        env: {
          ...childEnv,
          FACTORY_TEST_SLOTS: "1",
          FACTORY_TEST_SLOT_DIR: env.slotDir,
        },
        stdio: "ignore",
      });
      child.on("error", reject);
      child.on("close", (status) => resolve(status ?? -1));
    });
    expect(code).toBe(0);
    expect(JSON.parse(fs.readFileSync(marker, "utf8"))).toEqual({
      held: "1",
    });
    expect(
      fs.readdirSync(env.slotDir).filter((name) => name.startsWith("slot-")),
    ).toEqual([]);
  }, 120_000);

  it("acquires a slot when a runner is spawned under an unslotted process", async () => {
    const env = setup();
    const release = await acquireTestSlot({
      dir: env.slotDir,
      slots: 1,
      hostOs: hostOs(),
    });
    expect(release).toBeDefined();

    const childEnv = runnerEnv(env, { FACTORY_TEST_SLOTS: "1" });
    delete childEnv.FACTORY_TEST_SLOT_RUNNER;
    delete childEnv.BUN_TEST_WORKER_ID;

    const child = spawn(
      process.execPath,
      [
        "-e",
        `const { spawn } = await import("node:child_process");
         const child = spawn(process.execPath, [${JSON.stringify(RUNNER)}, "a.test.ts"], {
           cwd: ${JSON.stringify(env.dir)},
           stdio: "inherit",
         });
         child.on("close", (code) => process.exit(code ?? 1));`,
      ],
      {
        cwd: env.dir,
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    try {
      await new Promise<void>((resolve, reject) => {
        let stderr = "";
        const onData = (chunk: Buffer) => {
          stderr += chunk.toString();
          if (
            stderr.includes("tests gate: waiting for one of 1 host test slots")
          ) {
            child.stderr.off("data", onData);
            child.off("close", onClose);
            resolve();
          }
        };
        const onClose = (code: number | null) => {
          child.stderr.off("data", onData);
          reject(new Error(`runner exited early (${code}): ${stderr}`));
        };
        child.stderr.on("data", onData);
        child.on("close", onClose);
      });
      expect(fs.existsSync(env.log)).toBe(false);
      release?.();
      const code = await new Promise<number>((resolve) => {
        child.on("close", (status) => resolve(status ?? -1));
      });
      expect(code).toBe(0);
      expect(fs.existsSync(env.log)).toBe(true);
    } catch (error) {
      child.kill("SIGKILL");
      throw error;
    } finally {
      release?.();
    }
  }, 60_000);
});
