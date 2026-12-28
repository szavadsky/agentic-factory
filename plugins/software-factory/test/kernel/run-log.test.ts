import { describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { hostOs } from "../../src/core/os/index.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { makeTmp } from "../helpers/tmp.js";
import { spyOnInterval } from "../helpers/timer-spy.js";
import { redPin } from "../helpers/pin-gate.js";
import { DASHBOARD_REL_PATH } from "../../src/kernel/dashboard.js";
import { runGoal } from "../../src/kernel/launch.js";
import {
  installRunLogTee,
  latestRunLog,
  logTurnEnd,
  logTurnStart,
  openRunLog,
  startRunLogHeartbeat,
} from "../../src/kernel/run-log.js";
import { readStatus, writeStatus } from "../../src/kernel/status.js";
import { createFolderStore } from "../../src/kernel/store.js";
import { testPriceSource } from "../helpers/price-source.js";
import { cleanup, doneHarness, makeGoal } from "./e2e-helpers.js";
import { scriptKernelRoleFallbacks } from "./fake-defaults.js";
import { outcome } from "./test-env.js";

const AT = () => new Date("2026-01-02T03:04:05.000Z");
const STAMP = "2026-01-02T03:04:05.000Z";

function goalDir(): string {
  return makeTmp("factory-run-log-");
}

function content(file: string): string {
  return fs.readFileSync(file, "utf8");
}

async function waitFor(
  ready: () => boolean,
  what: string,
  timeoutMs = 5_000,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (ready()) return;
    await Bun.sleep(10);
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe("console tee", () => {
  it("copies every console line, timestamped and flushed before the launch ends", () => {
    const root = goalDir();
    const log = openRunLog(root, "launch-one");
    const seen: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      seen.push(args.join(" "));
    };
    const close = installRunLogTee(log, AT);
    try {
      console.warn("one");
      // Read before close: a kill after this line keeps it.
      expect(content(log.path)).toBe(`${STAMP} one\n`);

      console.warn("two\nthree");
      expect(content(log.path)).toBe(
        `${STAMP} one\n${STAMP} two\n${STAMP} three\n`,
      );
      // The tee delegates: the console still received exactly what was printed.
      expect(seen).toEqual(["one", "two\nthree"]);
    } finally {
      close();
      console.warn = originalWarn;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("adds a file on relaunch and overwrites none", () => {
    const root = goalDir();
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
      const first = openRunLog(root, "launch-one");
      const closeFirst = installRunLogTee(first, AT);
      console.warn("first launch line");
      closeFirst();
      const firstText = content(first.path);

      const second = openRunLog(root, "launch-two");
      const closeSecond = installRunLogTee(second, AT);
      console.warn("second launch line");
      closeSecond();

      expect(first.path).toBe(path.join(root, "logs", "run-launch-one.log"));
      expect(second.path).toBe(path.join(root, "logs", "run-launch-two.log"));
      expect(fs.readdirSync(path.join(root, "logs")).sort()).toEqual([
        "run-launch-one.log",
        "run-launch-two.log",
      ]);
      expect(content(first.path)).toBe(firstText);
      expect(firstText).toBe(`${STAMP} first launch line\n`);
      expect(content(second.path)).toBe(`${STAMP} second launch line\n`);
    } finally {
      console.warn = originalWarn;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("latest launch log", () => {
  it("names the newest file and ignores non-launch files and directories", async () => {
    const root = goalDir();
    try {
      const dir = path.join(root, "logs");
      fs.mkdirSync(dir);
      const older = path.join(dir, "run-older.log");
      const newer = path.join(dir, "run-newer.log");
      fs.writeFileSync(older, "older\n");
      fs.writeFileSync(newer, "newer\n");
      fs.writeFileSync(path.join(dir, "notes.txt"), "not a launch\n");
      fs.mkdirSync(path.join(dir, "run-a-directory.log"));
      fs.utimesSync(older, new Date(1_000_000), new Date(1_000_000));
      fs.utimesSync(newer, new Date(2_000_000), new Date(2_000_000));

      expect(await latestRunLog(root)).toBe(
        path.join(root, "logs", "run-newer.log"),
      );
      fs.utimesSync(newer, new Date(500_000), new Date(500_000));
      expect(await latestRunLog(root)).toBe(
        path.join(root, "logs", "run-older.log"),
      );
      expect(await latestRunLog(path.join(root, "absent"))).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("a killed launch", () => {
  it("keeps its printed lines and leaves a redirected stdout alone", async () => {
    const root = goalDir();
    try {
      const killed = await runUntilKilled(root);
      expect(killed.signal).toBe("SIGKILL");
      expect(content(killed.stdoutFile)).toBe("first line\nsecond line\n");
      const lines = content(killed.logFile).split("\n").filter(Boolean);
      expect(lines).toHaveLength(2);
      expect(lines[0]).toMatch(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z first line$/);
      expect(lines[1]).toMatch(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z second line$/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

interface KilledLaunch {
  logFile: string;
  stdoutFile: string;
  signal: NodeJS.Signals | null;
}

/** Writes two console lines through the tee, then waits to be killed. */
function writeTeeScript(root: string): string {
  const script = path.join(root, "tee.ts");
  const modulePath = path.join(import.meta.dir, "../../src/kernel/run-log.ts");
  fs.writeFileSync(
    script,
    [
      `import { installRunLogTee, openRunLog } from ${JSON.stringify(modulePath)};`,
      "const [goalDir, launchId] = process.argv.slice(2);",
      "installRunLogTee(openRunLog(goalDir, launchId));",
      "console.log('first line');",
      "console.log('second line');",
      "setInterval(() => {}, 1_000);",
      "",
    ].join("\n"),
  );
  return script;
}

async function runUntilKilled(root: string): Promise<KilledLaunch> {
  const stdoutFile = path.join(root, "stdout.txt");
  const stderrFile = path.join(root, "stderr.txt");
  const out = fs.openSync(stdoutFile, "w");
  const err = fs.openSync(stderrFile, "w");
  const child = spawn(
    process.execPath,
    [writeTeeScript(root), root, "killed"],
    { cwd: root, stdio: ["ignore", out, err] },
  );
  fs.closeSync(out);
  fs.closeSync(err);
  const logFile = path.join(root, "logs", "run-killed.log");
  try {
    await waitFor(
      () => fs.existsSync(logFile) && content(logFile).includes("second line"),
      `the log lines (stderr: ${content(stderrFile)})`,
    );
    await waitFor(
      () => content(stdoutFile).includes("second line"),
      "the redirected stdout",
    );
    child.kill("SIGKILL");
    await new Promise<void>((resolve) => child.once("exit", () => resolve()));
    return { logFile, stdoutFile, signal: child.signalCode };
  } finally {
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
  }
}

function launchFiles(recordsDir: string): string[] {
  try {
    return fs.readdirSync(path.join(recordsDir, "logs")).sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

function launchGoal(goal: ReturnType<typeof makeGoal>, pin: string) {
  return runGoal({
    repo: goal.repo.dir,
    goal: "demo",
    iterations: 1,
    pinBuild: pin,
    harnesses: { fake: doneHarness() },
    priceSource: testPriceSource(goal.repo.dir),
  });
}

/** Every line is stamped and each log carries the printed override warning. */
function expectTimestampedLogs(recordsDir: string, names: string[]): void {
  for (const name of names) {
    const lines = content(path.join(recordsDir, "logs", name))
      .split("\n")
      .filter(Boolean);
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines)
      expect(line).toMatch(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z /);
    expect(
      lines.some((line) => line.includes("[factory] preflight warning: pin ")),
    ).toBe(true);
  }
}

async function latestInStatus(
  goal: ReturnType<typeof makeGoal>,
): Promise<string | undefined> {
  const store = createFolderStore(
    goal.goalDir,
    undefined,
    {},
    undefined,
    goal.recordsDir,
  );
  await writeStatus({
    store,
    flows: {},
    priceSource: testPriceSource(goal.repo.dir),
  });
  const status = JSON.parse((await readStatus(store))!) as {
    runLog?: string;
  };
  return status.runLog;
}

describe("launch priority", () => {
  it("lowers priority once at launch start with the configured niceness", async () => {
    const root = makeTmp("factory-run-log-");
    const goal = makeGoal();
    const nices: number[] = [];
    try {
      const result = await runGoal({
        repo: goal.repo.dir,
        goal: "demo",
        iterations: 1,
        pinBuild: redPin(root),
        harnesses: { fake: doneHarness() },
        priceSource: testPriceSource(goal.repo.dir),
        os: { ...hostOs(), lowerPriority: (n) => void nices.push(n) },
        niceness: 12,
      });
      expect(result.stop).toBe("done");
      expect(nices).toEqual([12]);
    } finally {
      cleanup(goal);
    }
  });
});

describe("launch run log", () => {
  it("writes one file per launch and status names the latest after a relaunch", async () => {
    const root = makeTmp("factory-run-log-");
    const goal = makeGoal();
    const pin = redPin(root);
    try {
      expect((await launchGoal(goal, pin)).stop).toBe("done");
      const first = launchFiles(goal.recordsDir);
      expect(first).toHaveLength(1);

      expect((await launchGoal(goal, pin)).stop).toBe("done");
      const both = launchFiles(goal.recordsDir);
      expect(both).toHaveLength(2);
      const second = both.find((name) => !first.includes(name));
      expect(second).toBeDefined();
      expectTimestampedLogs(goal.recordsDir, both);

      const logPath = path.join(goal.recordsDir, "logs", second!);
      expect(await latestInStatus(goal)).toBe(logPath);
      const dashboard = content(path.join(goal.goalDir, DASHBOARD_REL_PATH));
      expect(dashboard).toContain(`<code>${logPath}</code>`);
    } finally {
      cleanup(goal);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("turn boundaries", () => {
  it("writes timestamped start/end lines into every active launch log", () => {
    const root = goalDir();
    const first = openRunLog(root, "launch-one");
    const second = openRunLog(root, "launch-two");
    const closeFirst = installRunLogTee(first, AT);
    const closeSecond = installRunLogTee(second, AT);
    try {
      const turn = {
        iteration: 1,
        slug: "demo",
        step: "implementer",
        round: 0,
      };
      logTurnStart(turn);
      logTurnEnd(turn, "done");
      logTurnStart({ iteration: 0, step: "front", round: 0 });
      const expected =
        `${STAMP} turn start iteration=1 slug=demo step=implementer round=0\n` +
        `${STAMP} turn end iteration=1 slug=demo step=implementer round=0 stop=done\n` +
        `${STAMP} turn start iteration=0 step=front round=0\n`;
      expect(content(first.path)).toBe(expected);
      expect(content(second.path)).toBe(expected);
    } finally {
      closeFirst();
      closeSecond();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("stays silent without an active launch log", () => {
    const turn = { iteration: 0, step: "front", round: 0 };
    logTurnStart(turn);
    logTurnEnd(turn, "error");
  });
});

describe("heartbeat", () => {
  it("appends a line per interval until stopped", async () => {
    const root = goalDir();
    const log = openRunLog(root, "launch-one");
    const stop = startRunLogHeartbeat(log, 10, AT);
    try {
      await waitFor(
        () => content(log.path).split("\n").filter(Boolean).length >= 2,
        "two heartbeat lines",
      );
      const lines = content(log.path).split("\n").filter(Boolean);
      expect(lines.length).toBeGreaterThanOrEqual(2);
      for (const line of lines) expect(line).toBe(`${STAMP} heartbeat`);
    } finally {
      stop();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("writes nothing after it stops", async () => {
    const root = goalDir();
    const log = openRunLog(root, "launch-one");
    const timerSpy = spyOnInterval(10);
    try {
      const stop = startRunLogHeartbeat(log, 10, AT);
      await waitFor(
        () => content(log.path).split("\n").filter(Boolean).length >= 2,
        "two heartbeat lines",
      );
      stop();
      const frozen = content(log.path);
      expect(frozen.length).toBeGreaterThan(0);
      expect(timerSpy.handle()).toBeDefined();
      expect(timerSpy.cleared()).toBe(true);
      expect(content(log.path)).toBe(frozen);
    } finally {
      timerSpy.restore();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses a non-positive interval", () => {
    const root = goalDir();
    const log = openRunLog(root, "launch-one");
    try {
      expect(() => startRunLogHeartbeat(log, 0)).toThrow(RangeError);
      expect(() => startRunLogHeartbeat(log, -5)).toThrow(RangeError);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("launch turn boundaries and heartbeat", () => {
  it("advances the log mtime on turn boundaries and every heartbeat during a long turn", async () => {
    const root = makeTmp("factory-run-log-");
    const goal = makeGoal();
    const pin = redPin(root);
    const mtimes: number[] = [];
    const harness = new FakeHarness({ id: "fake" });
    harness.script(async (req, ctx) => {
      const [name] = launchFiles(goal.recordsDir);
      const logFile = path.join(goal.recordsDir, "logs", name!);
      const mtimeBefore = fs.statSync(logFile).mtimeMs;
      mtimes.push(mtimeBefore);
      await waitFor(
        () =>
          fs.statSync(logFile).mtimeMs > mtimeBefore &&
          content(logFile)
            .split("\n")
            .filter((line) => line.endsWith(" heartbeat")).length >= 2,
        "two heartbeats and mtime advance",
      );
      mtimes.push(fs.statSync(logFile).mtimeMs);
      ctx.writeOutcome(outcome({ summary: "goal met", decision: "done" }));
      return fakeTurnResult(req);
    });
    scriptKernelRoleFallbacks(harness);
    try {
      const result = await runGoal({
        repo: goal.repo.dir,
        goal: "demo",
        iterations: 1,
        pinBuild: pin,
        harnesses: { fake: harness },
        priceSource: testPriceSource(goal.repo.dir),
        runLogHeartbeatMs: 50,
      });
      expect(result.stop).toBe("done");
      const [name] = launchFiles(goal.recordsDir);
      const logFile = path.join(goal.recordsDir, "logs", name!);
      const lines = content(logFile).split("\n").filter(Boolean);
      // The launch prints its own path into the log its tee captures.
      expect(lines.some((line) => line.includes(`run log: ${logFile}`))).toBe(
        true,
      );
      const start = lines.findIndex((line) => line.includes("turn start "));
      const end = lines.findIndex((line) => line.includes("turn end "));
      expect(start).toBeGreaterThanOrEqual(0);
      expect(end).toBeGreaterThan(start);
      expect(
        lines.filter((line) => line.endsWith(" heartbeat")).length,
      ).toBeGreaterThanOrEqual(2);
      // The long turn's mtime advanced under the heartbeat while no turn settled.
      expect(mtimes).toHaveLength(2);
      expect(mtimes[1]! - mtimes[0]!).toBeGreaterThan(0);
    } finally {
      cleanup(goal);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
