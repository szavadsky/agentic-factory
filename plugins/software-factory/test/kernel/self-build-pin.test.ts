import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { statusGoal } from "../../src/cli/commands/goal.js";
import { promotePin } from "../../src/cli/commands/promote.js";
import { runGoal } from "../../src/kernel/launch.js";
import {
  isSelfBuildRepo,
  PIN_GATE_FILE,
  redPromotionWarning,
  unpromotedBuildFinding,
} from "../../src/kernel/preflight/pin.js";
import { linkDir } from "../helpers/dir-link.js";
import { PIN_TEST_REV, pinDir } from "../helpers/pin-gate.js";
import { testPriceSource } from "../helpers/price-source.js";
import { makeTmp } from "../helpers/tmp.js";
import { cleanup, doneHarness, type E2EGoal, makeGoal } from "./e2e-helpers.js";

const PACKAGE_ROOT = path.resolve(import.meta.dir, "../..");
const REV = PIN_TEST_REV;

function writeFakePkgScripts(
  goal: E2EGoal,
  scripts: Partial<Record<string, string>> = {},
): void {
  goal.repo.writeFile(
    "plugins/software-factory/package.json",
    `${JSON.stringify(
      {
        name: "fake-pin",
        private: true,
        type: "module",
        scripts: {
          typecheck: "true",
          "test:gate": "true",
          format: "true",
          lint: "true",
          "schema-validation": "true",
          ...scripts,
        },
      },
      null,
      2,
    )}\n`,
  );
}

function markSelfBuild(goal: E2EGoal): void {
  goal.repo.writeFile("bootstrap/promote.sh", "#!/bin/sh\nexit 0\n");
  writeFakePkgScripts(goal);
  goal.repo.commit("self-build markers");
}

function runCliFrom(
  pkgDir: string,
  pins: string,
  goal: E2EGoal,
  subcommand: "run" | "status",
): { code: number | null; out: string; err: string } {
  const result = spawnSync(
    process.execPath,
    [
      "--preload",
      path.join(PACKAGE_ROOT, "test/setup/hermetic/tmp-space.ts"),
      path.join(pkgDir, "bin/factory.ts"),
      subcommand,
      "--repo",
      goal.repo.dir,
      "--goal",
      "demo",
      ...(subcommand === "run" ? ["--iterations", "1"] : []),
    ],
    {
      env: { ...process.env, FACTORY_PIN_ROOT: pins },
      encoding: "utf8",
    },
  );
  return { code: result.status, out: result.stdout, err: result.stderr };
}

async function withPinRoot<T>(pins: string, fn: () => Promise<T>): Promise<T> {
  const prior = process.env.FACTORY_PIN_ROOT;
  process.env.FACTORY_PIN_ROOT = pins;
  try {
    return await fn();
  } finally {
    if (prior === undefined) delete process.env.FACTORY_PIN_ROOT;
    else process.env.FACTORY_PIN_ROOT = prior;
  }
}

function runQuietPromote(
  repoDir: string,
  pins: string,
): { code: number; stderr: string } {
  const errorLog = console.error;
  const infoLog = console.log;
  const stderr: string[] = [];
  console.error = (...args: unknown[]) =>
    stderr.push(args.map(String).join(" "));
  console.log = () => undefined;
  try {
    const code = promotePin({
      repo: repoDir,
      env: {
        ...process.env,
        FACTORY_PIN_ROOT: pins,
        FACTORY_PINS_KEPT: "5",
      },
    });
    return { code, stderr: stderr.join("\n") };
  } finally {
    console.error = errorLog;
    console.log = infoLog;
  }
}

describe("self-build launch checks its own build", () => {
  it("recognises a self-build checkout only when promote.sh and the package manifest exist", () => {
    const goal = makeGoal();
    try {
      expect(isSelfBuildRepo(goal.repo.dir)).toBe(false);
      goal.repo.writeFile("bootstrap/promote.sh", "#!/bin/sh\n");
      expect(isSelfBuildRepo(goal.repo.dir)).toBe(false);
      goal.repo.writeFile("plugins/software-factory/package.json", "{}\n");
      expect(isSelfBuildRepo(goal.repo.dir)).toBe(true);
    } finally {
      cleanup(goal);
    }
  });

  it("refuses an unpromoted self-build tree with no pin and beside an installed green pin", async () => {
    const root = makeTmp("factory-self-unpromoted-");
    const pins = path.join(root, "pins");
    const goal = makeGoal();
    try {
      markSelfBuild(goal);
      await withPinRoot(pins, async () => {
        await expect(
          runGoal({
            repo: goal.repo.dir,
            goal: "demo",
            iterations: 1,
            harnesses: { fake: doneHarness() },
            priceSource: testPriceSource(goal.repo.dir),
          }),
        ).rejects.toThrow(/bootstrap\/promote\.sh/);
        expect(unpromotedBuildFinding(PACKAGE_ROOT, pins).message).toContain(
          "no promoted build installed",
        );
        expect(fs.existsSync(path.join(goal.goalDir, "records"))).toBe(false);

        const green = pinDir(root);
        linkDir(green, path.join(pins, "current"));
        const beside = unpromotedBuildFinding(PACKAGE_ROOT, pins);
        expect(beside.refuses).toBe(true);
        expect(beside.message).toContain("bootstrap/promote.sh");
        expect(beside.message).toContain(
          `promoted build installed at ${fs.realpathSync(green)}`,
        );
        await expect(
          runGoal({
            repo: goal.repo.dir,
            goal: "demo",
            iterations: 1,
            harnesses: { fake: doneHarness() },
            priceSource: testPriceSource(goal.repo.dir),
          }),
        ).rejects.toThrow(/promoted build installed/);
        expect(fs.existsSync(path.join(goal.goalDir, "records"))).toBe(false);
      });
    } finally {
      cleanup(goal);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("launches a self-build from a green pin without warnings and warns on a red pin", async () => {
    const root = makeTmp("factory-self-pins-");
    const pins = path.join(root, "pins");
    const goal = makeGoal();
    const priceSource = testPriceSource(goal.repo.dir);
    try {
      markSelfBuild(goal);
      await withPinRoot(pins, async () => {
        const green = pinDir(root, "111111111111");
        linkDir(green, path.join(pins, "current"));
        const greenResult = await runGoal({
          repo: goal.repo.dir,
          goal: "demo",
          iterations: 1,
          pinBuild: green,
          harnesses: { fake: doneHarness() },
          priceSource,
        });
        expect(greenResult.stop).toBe("done");
        const greenStatus = await statusGoal(goal.repo.dir, "demo", {
          priceSource,
        });
        expect(greenStatus.preflightWarnings).toEqual([]);
        expect(greenStatus.pinWarnings).toEqual([]);

        const red = pinDir(root, "222222222222", {
          format: "fail",
          at: "2026-11-23T00:01:00.000Z",
        });
        const redResult = await runGoal({
          repo: goal.repo.dir,
          goal: "demo",
          iterations: 1,
          pinBuild: red,
          harnesses: { fake: doneHarness() },
          priceSource,
        });
        expect(redResult.stop).toBe("done");
        const redStatus = await statusGoal(goal.repo.dir, "demo", {
          priceSource,
        });
        expect(redStatus.preflightWarnings).toEqual([
          expect.stringContaining(
            `pin ${red} gate red: format fail (recorded 2026-11-23T00:01:00.000Z, rev 222222222222). Repair or steer, then promote again (bootstrap/promote.sh).`,
          ),
        ]);
      });
    } finally {
      cleanup(goal);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps the last good build current after a red promotion and warns in status until promoted green", async () => {
    const root = makeTmp("factory-self-red-promote-");
    const pins = path.join(root, "pins");
    const goal = makeGoal();
    const priceSource = testPriceSource(goal.repo.dir);
    try {
      markSelfBuild(goal);
      const greenRev = goal.repo
        .git(["rev-parse", "--short=12", "HEAD"])
        .stdout.trim();
      expect(runQuietPromote(goal.repo.dir, pins).code).toBe(0);
      const green = path.join(pins, greenRev);
      expect(fs.realpathSync(path.join(pins, "current"))).toBe(
        fs.realpathSync(green),
      );

      // Corrupt sibling record must be skipped rather than breaking status.
      const corrupt = path.join(pins, "deadbeefcafe");
      fs.mkdirSync(corrupt, { recursive: true });
      fs.writeFileSync(path.join(corrupt, PIN_GATE_FILE), "{broken", "utf8");

      writeFakePkgScripts(goal, { format: "false" });
      const redRev = goal.repo.commit("break format gate").slice(0, 12);
      const redPromote = runQuietPromote(goal.repo.dir, pins);
      expect(redPromote.code).toBe(1);
      expect(redPromote.stderr).toContain("not linked as current");
      expect(redPromote.stderr).toContain(
        "repair or steer, then promote again",
      );
      expect(fs.realpathSync(path.join(pins, "current"))).toBe(
        fs.realpathSync(green),
      );

      await withPinRoot(pins, async () => {
        const status = await statusGoal(goal.repo.dir, "demo", { priceSource });
        expect(status.pinWarnings).toHaveLength(1);
        expect(status.pinWarnings[0]).toContain(
          `last promotion ${path.join(pins, redRev)} gate red: format fail`,
        );
        expect(status.pinWarnings[0]).toContain(
          `current stays on ${fs.realpathSync(green)}`,
        );
        expect(status.pinWarnings[0]).toContain(
          "Repair or steer, then promote again (bootstrap/promote.sh).",
        );
      });

      const cliStatus = runCliFrom(PACKAGE_ROOT, pins, goal, "status");
      expect(cliStatus.code).toBe(0);
      expect(cliStatus.err).toContain("pin warning:");
      expect(cliStatus.err).toContain("format fail");
      expect(cliStatus.err).toContain(
        "Repair or steer, then promote again (bootstrap/promote.sh).",
      );

      writeFakePkgScripts(goal, { format: "true" });
      const fixedRev = goal.repo.commit("fix format gate").slice(0, 12);
      expect(runQuietPromote(goal.repo.dir, pins).code).toBe(0);
      expect(fs.realpathSync(path.join(pins, "current"))).toBe(
        fs.realpathSync(path.join(pins, fixedRev)),
      );
      await withPinRoot(pins, async () => {
        const cleared = await statusGoal(goal.repo.dir, "demo", {
          priceSource,
        });
        expect(cleared.pinWarnings).toEqual([]);
      });
    } finally {
      cleanup(goal);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("handles a red promotion with no current link or re-promoting the current pin red", () => {
    const root = makeTmp("factory-self-red-variants-");
    const pins = path.join(root, "pins");
    try {
      expect(redPromotionWarning(pins)).toBeUndefined();
      const red = pinDir(root, "333333333333", {
        lint: "fail",
        at: "2026-11-23T01:00:00.000Z",
      });
      const unlinked = redPromotionWarning(pins);
      expect(unlinked).toContain("lint fail");
      expect(unlinked).toContain("no current build is linked");
      expect(unlinked).toContain(
        "Repair or steer, then promote again (bootstrap/promote.sh).",
      );

      linkDir(red, path.join(pins, "current"));
      const sameCurrent = redPromotionWarning(pins);
      expect(sameCurrent).toContain(
        `current still points at ${fs.realpathSync(red)}`,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("leaves launches and status on other repositories unaffected", async () => {
    const root = makeTmp("factory-other-repo-");
    const pins = path.join(root, "pins");
    const goal = makeGoal();
    const priceSource = testPriceSource(goal.repo.dir);
    try {
      pinDir(root, "444444444444", {
        tests: "fail",
        at: "2026-11-23T02:00:00.000Z",
      });
      await withPinRoot(pins, async () => {
        const result = await runGoal({
          repo: goal.repo.dir,
          goal: "demo",
          iterations: 1,
          harnesses: { fake: doneHarness() },
          priceSource,
        });
        expect(result.stop).toBe("done");
        const status = await statusGoal(goal.repo.dir, "demo", { priceSource });
        expect(status.preflightWarnings).toEqual([]);
        expect(status.pinWarnings).toEqual([]);
      });
    } finally {
      cleanup(goal);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "exits non-zero before any goal write when running a self-build from an unpromoted tree beside a green pin",
    () => {
      const root = makeTmp("factory-self-cli-unpromoted-");
      const pins = path.join(root, "pins");
      const goal = makeGoal();
      try {
        markSelfBuild(goal);
        const green = pinDir(root, REV);
        linkDir(green, path.join(pins, "current"));
        const { code, err } = runCliFrom(PACKAGE_ROOT, pins, goal, "run");
        expect(code).toBe(1);
        expect(err).toContain("self-build cannot launch from unpromoted tree");
        expect(err).toContain("bootstrap/promote.sh");
        expect(err).toContain(
          `promoted build installed at ${fs.realpathSync(green)}`,
        );
        expect(fs.existsSync(path.join(goal.goalDir, "records"))).toBe(false);
      } finally {
        cleanup(goal);
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
