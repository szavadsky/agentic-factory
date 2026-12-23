import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import yaml from "yaml";
import { writePinGate } from "../../src/cli/commands/promote.js";
import { statusGoal } from "../../src/cli/commands/goal.js";
import { runGoal } from "../../src/kernel/launch.js";
import { pinsRoot } from "../../src/kernel/pins-root.js";
import {
  PIN_GATE_FILE,
  pinBuildOf,
  pinGateSchema,
  pinFinding,
} from "../../src/kernel/preflight/pin.js";
import type { PinGate } from "../../src/kernel/preflight/types.js";
import { createFolderStore } from "../../src/kernel/store.js";
import type { StepRecord } from "../../src/kernel/types.js";
import { linkDir } from "../helpers/dir-link.js";
import { testPriceSource } from "../helpers/price-source.js";
import { makeTmp } from "../helpers/tmp.js";
import { cleanup, doneHarness, type E2EGoal, makeGoal } from "./e2e-helpers.js";

const PACKAGE_ROOT = path.resolve(import.meta.dir, "../..");
const GREEN_AT = "2026-11-23T00:00:00.000Z";
const REV = "0123456789ab";

function tmpDir(prefix: string): string {
  return makeTmp(prefix);
}

function writeGate(build: string, gate: Partial<PinGate>): void {
  const record: PinGate = {
    rev: path.basename(build),
    typecheck: "pass",
    tests: "pass",
    at: GREEN_AT,
    ...gate,
  };
  fs.writeFileSync(path.join(build, PIN_GATE_FILE), JSON.stringify(record));
}

/** A pin build dir named by its rev, with the given gate record. */
function pinDir(
  root: string,
  rev = REV,
  gate: Partial<PinGate> | null = {},
): string {
  const build = path.join(root, "pins", rev);
  fs.mkdirSync(build, { recursive: true });
  if (gate !== null) writeGate(build, gate);
  return build;
}

function recordsIn(recordsDir: string): Promise<StepRecord[]> {
  return createFolderStore(
    path.dirname(recordsDir),
    undefined,
    {},
    undefined,
    recordsDir,
  ).listRecords();
}

/** A real pin copy: the spawned CLI resolves its package root inside it. */
function fakePin(pins: string, rev: string): string {
  const pin = path.join(pins, rev);
  fs.mkdirSync(pin, { recursive: true });
  for (const entry of [
    "bin",
    "src",
    "config",
    "prompts",
    "schemas",
    "package.json",
  ]) {
    fs.cpSync(path.join(PACKAGE_ROOT, entry), path.join(pin, entry), {
      recursive: true,
    });
  }
  linkDir(
    path.join(PACKAGE_ROOT, "node_modules"),
    path.join(pin, "node_modules"),
  );
  return pin;
}

function writePin(
  build: string,
  typecheck: PinGate["typecheck"],
  tests: PinGate["tests"],
): void {
  writePinGate(build, REV, {
    typecheck,
    tests,
    format: "pass",
    lint: "pass",
    schemaValidation: "pass",
  });
}

function runPin(
  pin: string,
  goal: E2EGoal,
  args: string[] = [],
): { code: number | null; err: string } {
  const result = spawnSync(
    process.execPath,
    [
      "--preload",
      path.join(PACKAGE_ROOT, "test/setup/hermetic/tmp-space.ts"),
      path.join(pin, "bin/factory.ts"),
      "run",
      "--repo",
      goal.repo.dir,
      "--goal",
      "demo",
      "--iterations",
      "1",
      ...args,
    ],
    {
      env: { ...process.env, FACTORY_PIN_ROOT: path.dirname(pin) },
      encoding: "utf8",
    },
  );
  return { code: result.status, err: result.stderr };
}

describe("pin gate record", () => {
  it("passes an all-pass pin and warns with the red gates", () => {
    const root = tmpDir("factory-pin-read-");
    try {
      const build = pinDir(root);
      expect(pinFinding(build)).toBeUndefined();

      writeGate(build, { typecheck: "fail" });
      const typecheckRed = pinFinding(build)!;
      expect(typecheckRed.refuses).toBe(false);
      expect(typecheckRed.message).toContain(
        `pin ${build} gate red: typecheck fail`,
      );
      expect(typecheckRed.message).not.toContain("tests fail");

      writeGate(build, { typecheck: "fail", tests: "fail" });
      expect(pinFinding(build)?.message).toContain(
        "typecheck fail, tests fail",
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses a missing record, including a pin built before it existed", () => {
    const root = tmpDir("factory-pin-missing-");
    try {
      const build = pinDir(root, REV, null);
      const finding = pinFinding(build)!;
      expect(finding.refuses).toBe(true);
      expect(finding.message).toContain(
        `pin ${build} cannot launch: gate.yaml is missing`,
      );
      expect(finding.message).toContain("built before the gate record");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("pin gate record validation", () => {
  it("refuses an unreadable, malformed or copied record instead of trusting it", () => {
    const root = tmpDir("factory-pin-bad-");
    const refused = (problem: string) => ({
      refuses: true,
      message: expect.stringContaining(problem),
    });
    try {
      const build = pinDir(root);
      fs.writeFileSync(path.join(build, PIN_GATE_FILE), "{not: yaml", "utf8");
      expect(pinFinding(build)).toEqual(refused("gate.yaml is invalid"));

      writeGate(build, { typecheck: "maybe" as PinGate["typecheck"] });
      expect(pinFinding(build)).toEqual(refused("gate.yaml is invalid"));

      writeGate(build, { rev: "deadbeefcafe" });
      expect(pinFinding(build)).toEqual(
        refused(`records rev deadbeefcafe, not this build ${REV}`),
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("writes the shape promote records and rejects a bad verdict", () => {
    const root = tmpDir("factory-pin-write-");
    const build = path.join(root, REV);
    try {
      fs.mkdirSync(build, { recursive: true });
      writePin(build, "pass", "fail");
      const gate = pinGateSchema.parse(
        yaml.parse(fs.readFileSync(path.join(build, PIN_GATE_FILE), "utf8")),
      );
      expect(gate).toMatchObject({
        rev: REV,
        typecheck: "pass",
        tests: "fail",
      });
      expect(Date.parse(gate.at)).toBeGreaterThan(Date.now() - 60_000);
      expect(pinFinding(build)?.message).toContain("gate red: tests fail");

      expect(() =>
        writePin(build, "maybe" as PinGate["typecheck"], "pass"),
      ).toThrow("typecheck must be pass or fail");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("pins root", () => {
  it("defaults to the shared pins dir and keeps explicit values literal", () => {
    const home = path.join(os.homedir(), ".local/share/factory/pins");
    const explicit = path.resolve("srv", "factory", "pins");
    expect(pinsRoot({})).toBe(home);
    expect(pinsRoot({ FACTORY_PIN_ROOT: "" })).toBe(home);
    expect(pinsRoot({ FACTORY_PIN_ROOT: "  " })).toBe(path.resolve("  "));
    expect(pinsRoot({ FACTORY_PIN_ROOT: explicit })).toBe(explicit);
  });
});

describe("pin build detection", () => {
  it("recognises a build only in the pins root or beside current", () => {
    const root = tmpDir("factory-pin-detect-");
    try {
      const build = pinDir(root);
      const pins = path.join(root, "pins");
      expect(pinBuildOf(build, pins)).toBe(build);
      expect(
        pinBuildOf(
          path.join(root, "checkout", "plugins/software-factory"),
          pins,
        ),
      ).toBeUndefined();

      const relocated = path.join(root, "relocated");
      const moved = path.join(relocated, REV);
      fs.mkdirSync(moved, { recursive: true });
      linkDir(moved, path.join(relocated, "current"));
      expect(pinBuildOf(moved, path.join(root, "other-pins"))).toBe(moved);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("factory run under a pin gate", () => {
  it("runs a green pin", async () => {
    const root = tmpDir("factory-pin-run-");
    const goal = makeGoal();
    try {
      const result = await runGoal({
        repo: goal.repo.dir,
        goal: "demo",
        iterations: 1,
        pinBuild: pinDir(root),
        harnesses: { fake: doneHarness() },
        priceSource: testPriceSource(goal.repo.dir),
      });
      expect(result.stop).toBe("done");
    } finally {
      cleanup(goal);
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  it("refuses a pin with no gate record before it writes any goal artifact", async () => {
    const root = tmpDir("factory-pin-refuse-");
    const goal = makeGoal();
    try {
      await expect(
        runGoal({
          repo: goal.repo.dir,
          goal: "demo",
          iterations: 1,
          pinBuild: pinDir(root, REV, null),
          harnesses: { fake: doneHarness() },
          priceSource: testPriceSource(goal.repo.dir),
        }),
      ).rejects.toThrow(/gate\.yaml is missing/);
      expect(fs.existsSync(path.join(goal.goalDir, "records"))).toBe(false);
    } finally {
      cleanup(goal);
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  it("launches a red pin and shows the red gate as a status warning", async () => {
    const root = tmpDir("factory-pin-red-");
    const goal = makeGoal();
    const priceSource = testPriceSource(goal.repo.dir);
    try {
      const build = pinDir(root, REV, { typecheck: "fail" });
      const result = await runGoal({
        repo: goal.repo.dir,
        goal: "demo",
        iterations: 1,
        pinBuild: build,
        harnesses: { fake: doneHarness() },
        priceSource,
      });
      expect(result.stop).toBe("done");
      const status = await statusGoal(goal.repo.dir, "demo", { priceSource });
      expect(status.preflightWarnings).toEqual([
        expect.stringContaining(`pin ${build} gate red: typecheck fail`),
      ]);
      const records = await recordsIn(goal.recordsDir);
      expect(records.some((record) => record.actor === "agent")).toBe(true);
    } finally {
      cleanup(goal);
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("factory run, the binary", () => {
  it.skipIf(process.platform === "win32")(
    "exits non-zero before any goal write when its pin has no gate",
    () => {
      const root = tmpDir("factory-pin-cli-");
      const goal = makeGoal();
      try {
        const pin = fakePin(path.join(root, "pins"), REV);
        const { code, err } = runPin(pin, goal);
        expect(code).toBe(1);
        expect(err).toContain(`pin ${pin} cannot launch: gate.yaml is missing`);
        expect(fs.existsSync(path.join(goal.goalDir, "records"))).toBe(false);
      } finally {
        cleanup(goal);
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
    60_000,
  );

  it.skipIf(process.platform === "win32")(
    "warns with the red gates and goes on to pre-flight when its pin is recorded red",
    () => {
      const root = tmpDir("factory-pin-cli-red-");
      const goal = makeGoal();
      try {
        const pin = fakePin(path.join(root, "pins"), REV);
        writeGate(pin, { typecheck: "pass", tests: "fail" });
        const { code, err } = runPin(pin, goal);
        expect(err).toContain("preflight warning: pin");
        expect(err).toContain("gate red: tests fail");
        // The fake harness is not registered in a real launch: pre-flight,
        // which runs after the pin check, is what stops it.
        expect(code).toBe(1);
        expect(err).toContain("pre-flight refused");
      } finally {
        cleanup(goal);
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
    60_000,
  );
});
