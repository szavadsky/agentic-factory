import { describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import { statusGoal } from "../../src/cli/commands.js";
import { dispatch } from "../../src/cli/dispatch.js";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { runGoal } from "../../src/kernel/launch.js";
import { tmpHeadroom } from "../../src/kernel/preflight.js";
import { testPriceSource } from "../helpers/price-source.js";
import { cleanup, doneHarness, makeGoal } from "./e2e-helpers.js";

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

function statfsOf(freeMiB: number) {
  return (_path: string) =>
    ({ bavail: BigInt(freeMiB), bsize: BigInt(MIB) }) as ReturnType<
      typeof fs.statfsSync
    >;
}

describe("tmpHeadroom", () => {
  it("blocks below the threshold, naming the directory, free bytes, operator action and config key", () => {
    expect(tmpHeadroom("/scratch/tmp", statfsOf(1000), 5 * GIB)).toEqual({
      status: "blocked",
      cause: `temporary directory "/scratch/tmp" has insufficient headroom: ${1000 * MIB} bytes free, need ${5 * GIB} bytes. operator: purge /scratch/tmp or lower limits.minTmpFreeBytes`,
    });
  });

  it("passes at exactly the threshold and above it", () => {
    expect(tmpHeadroom("/scratch/tmp", statfsOf(2048), 2 * GIB)).toEqual({
      status: "fine",
    });
    expect(tmpHeadroom("/scratch/tmp", statfsOf(6000), 5 * GIB)).toEqual({
      status: "fine",
    });
  });

  it("blocks one byte short of the threshold", () => {
    const result = tmpHeadroom("/scratch/tmp", statfsOf(2048), 2 * GIB + 1);
    expect(result.status).toBe("blocked");
  });

  it("reports uncertain when the directory cannot be stat'd, rather than blocking", () => {
    const result = tmpHeadroom(
      "/scratch/tmp",
      () => {
        throw new Error("ENOENT");
      },
      GIB,
    );
    expect(result).toEqual({
      status: "uncertain",
      warning: `failed to stat "/scratch/tmp": ENOENT`,
    });
  });
});

describe("run with a nearly full temp filesystem", () => {
  async function run(freeMiB: number) {
    const goal = makeGoal();
    const statfs = spyOn(fs, "statfsSync").mockImplementation(
      statfsOf(freeMiB) as unknown as typeof fs.statfsSync,
    );
    const errors: string[] = [];
    const realError = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    };
    try {
      const code = await dispatch(
        ["run", "--repo", goal.repo.dir, "--goal", "demo", "--iterations", "1"],
        {
          harnesses: { fake: new FakeHarness({ id: "fake" }) },
          priceSource: testPriceSource(goal.repo.dir),
        },
      );
      return { goal, code, errors };
    } finally {
      console.error = realError;
      statfs.mockRestore();
    }
  }

  it("exits 1 before any session, lock or record exists", async () => {
    const { goal, code, errors } = await run(100);
    try {
      expect(code).toBe(1);
      expect(errors).toEqual([
        `Error: temporary directory "${os.tmpdir()}" has insufficient headroom: ${100 * MIB} bytes free, need ${2 * GIB} bytes. operator: purge ${os.tmpdir()} or lower limits.minTmpFreeBytes`,
      ]);
      expect(fs.readdirSync(goal.goalDir).sort()).toEqual([
        "class.yaml",
        "intent.md",
      ]);
    } finally {
      cleanup(goal);
    }
  });
});

describe("launch headroom probe failure", () => {
  it("launches with a warning, and status shows it, when statfs throws", async () => {
    const goal = makeGoal();
    const statfs = spyOn(fs, "statfsSync").mockImplementation((() => {
      throw new Error("ENOENT");
    }) as unknown as typeof fs.statfsSync);
    try {
      const result = await runGoal({
        repo: goal.repo.dir,
        goal: "demo",
        iterations: 1,
        harnesses: { fake: doneHarness() },
        baseGates: false,
        priceSource: testPriceSource(goal.repo.dir),
      });
      expect(result.stop).toBe("done");
      const status = await statusGoal(goal.repo.dir, "demo");
      expect(status.preflightWarnings).toContainEqual(
        expect.stringContaining(`failed to stat "${os.tmpdir()}": ENOENT`),
      );
    } finally {
      statfs.mockRestore();
      cleanup(goal);
    }
  });
});
