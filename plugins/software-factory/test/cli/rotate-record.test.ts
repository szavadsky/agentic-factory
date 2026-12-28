import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { scriptMeta } from "../../src/kernel/record.js";
import {
  parseRotationEntries,
  readRotationJournal,
} from "../../src/kernel/rotation-journal.js";
import { withTmp } from "../helpers/validate.js";
import {
  captureDispatch,
  fakeUsage,
  makeOutcome,
  seedLaunchOne,
  seedLaunchTwo,
  setupRepoFixture,
  stampRecordTimes,
  writeRunLog,
  writeYamlFile,
} from "./rotate-record-helpers.js";

function registerWindowAndDeltaTests(): void {
  it(
    "counts only the target launch's window, weights relativeCost by alias, parses back as RotationEntry, and prints delta",
    withTmp(async (root) => {
      const fx = setupRepoFixture(root);
      await seedLaunchOne(fx);
      await seedLaunchTwo(fx);
      fs.writeFileSync(
        fx.journalPath,
        "# Rotation Log\n\nInitial operator note.\n",
        "utf8",
      );

      const res1 = await captureDispatch([
        "rotate",
        "record",
        "--policy",
        fx.policyPath,
        "--repo",
        fx.repoDir,
        "--goal",
        "demo",
        "--launch",
        "launch-1",
        "--journal",
        fx.journalPath,
        "--run-config",
        fx.runConfigPath,
      ]);
      expect(res1.err).toBe("");
      expect(res1.code).toBe(0);
      expect(res1.out).toContain("Baseline (no previous rotation entry):");

      const runConfigB = writeYamlFile(root, "run-b.yaml", {
        extends: "./run-a.yaml",
        aliases: {
          implementer: { harness: "fake-b", model: "fake/m2" },
        },
      });
      const res2 = await captureDispatch([
        "rotate",
        "record",
        "--policy",
        fx.policyPath,
        "--repo",
        fx.repoDir,
        "--goal",
        "demo",
        "--launch",
        "launch-2",
        "--journal",
        fx.journalPath,
        "--run-config",
        runConfigB,
      ]);
      expect(res2.err).toBe("");
      expect(res2.code).toBe(0);
      expect(res2.out).toContain("changed: impl-harness");
      expect(res2.out).toContain("Delta vs launch-1:");
      expect(res2.out).toContain("mergedTasks:       2 (delta +1; prev 1)");
      expect(res2.out).toContain(
        "relCostPerMerged:  3.00 (delta -52.00; prev 55.00)",
      );

      const journalText = fs.readFileSync(fx.journalPath, "utf8");
      expect(journalText).toContain(
        "# Rotation Log\n\nInitial operator note.\n",
      );

      const entries = readRotationJournal(fx.journalPath);
      expect(entries).toHaveLength(2);
      const [first, second] = entries;
      expect(first!.launch).toBe("launch-1");
      expect(first!.changed).toBeNull();
      expect(first!.values).toEqual({
        "impl-harness": "fake-a",
        "slow-fast-gate": "off",
      });
      expect(first!.yardsticks).toEqual({
        mergedTasks: 1,
        relCostPerMerged: 55,
        tokensPerMerged: 2200,
        wallSecPerMerged: 60,
        wastedTurnShare: 0.25,
      });

      expect(second!.launch).toBe("launch-2");
      expect(second!.runConfig).toBe(path.resolve(runConfigB));
      expect(second!.changed).toBe("impl-harness");
      expect(second!.values).toEqual({
        "impl-harness": "fake-b",
        "slow-fast-gate": "steer",
      });
      expect(second!.yardsticks).toEqual({
        mergedTasks: 2,
        relCostPerMerged: 3,
        tokensPerMerged: 600,
        wallSecPerMerged: 45,
        wastedTurnShare: 0,
      });
    }),
  );
}

function registerZeroMergeTests(): void {
  it(
    "records null per-merged-task yardsticks at zero merges and formats delta n/a",
    withTmp(async (root) => {
      const fx = setupRepoFixture(root);
      writeRunLog(fx.recordsDir, "launch-prev", [
        { stamp: "2026-01-01T09:00:00.000Z", text: "start" },
        { stamp: "2026-01-01T09:01:00.000Z", text: "end" },
      ]);
      const prevImpl = await fx.store.appendRecord(
        {
          iteration: 1,
          slug: "a1",
          step: "implement",
          round: 1,
          actor: "agent",
          alias: "implementer",
          model: { id: "fake/m1" },
        },
        {
          usage: fakeUsage(100, 50),
          edits: { files: 1, added: 1, removed: 0 },
          outcome: makeOutcome({
            ending: { ending: "integrate" },
            summary: "ok",
          }),
        },
      );
      stampRecordTimes(
        fx.recordsDir,
        prevImpl,
        "2026-01-01T09:00:10.000Z",
        "2026-01-01T09:00:20.000Z",
      );
      const prevMerge = await fx.store.appendRecord(
        scriptMeta(1, "merge", { slug: "a1" }),
        { ok: true },
      );
      stampRecordTimes(
        fx.recordsDir,
        prevMerge,
        "2026-01-01T09:00:30.000Z",
        "2026-01-01T09:00:31.000Z",
      );

      writeRunLog(fx.recordsDir, "launch-zero", [
        { stamp: "2026-01-01T12:00:00.000Z", text: "start" },
        { stamp: "2026-01-01T12:00:40.000Z", text: "end" },
      ]);
      const failImpl = await fx.store.appendRecord(
        {
          iteration: 2,
          slug: "b1",
          step: "implement",
          round: 1,
          actor: "agent",
          alias: "implementer",
          model: { id: "fake/m1" },
        },
        {
          usage: fakeUsage(200, 100),
          outcome: makeOutcome({ status: "failed", summary: "failed" }),
        },
      );
      stampRecordTimes(
        fx.recordsDir,
        failImpl,
        "2026-01-01T12:00:10.000Z",
        "2026-01-01T12:00:20.000Z",
      );

      const r1 = await captureDispatch([
        "rotate",
        "record",
        "--policy",
        fx.policyPath,
        "--repo",
        fx.repoDir,
        "--goal",
        "demo",
        "--launch",
        "launch-prev",
        "--journal",
        fx.journalPath,
        "--run-config",
        fx.runConfigPath,
      ]);
      expect(r1.code).toBe(0);

      const r2 = await captureDispatch([
        "rotate",
        "record",
        "--policy",
        fx.policyPath,
        "--repo",
        fx.repoDir,
        "--goal",
        "demo",
        "--launch",
        "launch-zero",
        "--journal",
        fx.journalPath,
        "--run-config",
        fx.runConfigPath,
      ]);
      expect(r2.err).toBe("");
      expect(r2.code).toBe(0);
      expect(r2.out).toContain(
        "relCostPerMerged:  null (delta n/a; prev 2.00)",
      );
      expect(r2.out).toContain("tokensPerMerged:   null (delta n/a; prev 150)");
      expect(r2.out).toContain(
        "wallSecPerMerged:  null (delta n/a; prev 60.0s)",
      );

      const entries = readRotationJournal(fx.journalPath);
      expect(entries).toHaveLength(2);
      expect(entries[1]!.changed).toBeNull();
      expect(entries[1]!.yardsticks).toEqual({
        mergedTasks: 0,
        relCostPerMerged: null,
        tokensPerMerged: null,
        wallSecPerMerged: null,
        wastedTurnShare: 1,
      });
    }),
  );
}

function registerErrorAndDefaultConfigTests(): void {
  it(
    "exits non-zero on missing or timestamp-less run logs, missing flags, and malformed journal blocks",
    withTmp(async (root) => {
      const fx = setupRepoFixture(root);

      const missingLog = await captureDispatch([
        "rotate",
        "record",
        "--policy",
        fx.policyPath,
        "--repo",
        fx.repoDir,
        "--goal",
        "demo",
        "--launch",
        "does-not-exist",
        "--journal",
        fx.journalPath,
        "--run-config",
        fx.runConfigPath,
      ]);
      expect(missingLog.code).toBe(1);
      expect(missingLog.err).toContain(
        'run log for launch "does-not-exist" not found',
      );
      expect(fs.existsSync(fx.journalPath)).toBe(false);

      const emptyLogPath = path.join(
        fx.recordsDir,
        "logs",
        "run-empty-log.log",
      );
      fs.mkdirSync(path.dirname(emptyLogPath), { recursive: true });
      fs.writeFileSync(emptyLogPath, "no timestamp here\n", "utf8");
      const noTimestamps = await captureDispatch([
        "rotate",
        "record",
        "--policy",
        fx.policyPath,
        "--repo",
        fx.repoDir,
        "--goal",
        "demo",
        "--launch",
        "empty-log",
        "--journal",
        fx.journalPath,
        "--run-config",
        fx.runConfigPath,
      ]);
      expect(noTimestamps.code).toBe(1);
      expect(noTimestamps.err).toContain("run log has no timestamps");
      expect(fs.existsSync(fx.journalPath)).toBe(false);

      const badLaunch = await captureDispatch([
        "rotate",
        "record",
        "--policy",
        fx.policyPath,
        "--repo",
        fx.repoDir,
        "--goal",
        "demo",
        "--launch",
        "../escape",
        "--journal",
        fx.journalPath,
        "--run-config",
        fx.runConfigPath,
      ]);
      expect(badLaunch.code).toBe(1);
      expect(badLaunch.err).toContain("invalid launch id");

      const missingFlag = await captureDispatch([
        "rotate",
        "record",
        "--policy",
        fx.policyPath,
        "--repo",
        fx.repoDir,
        "--goal",
        "demo",
        "--launch",
        "launch-1",
      ]);
      expect(missingFlag.code).toBe(1);
      expect(missingFlag.err).toContain("rotate record requires --journal");

      expect(() =>
        parseRotationEntries("```rotation\nlaunch: only-launch\n```\n"),
      ).toThrow(/invalid rotation entry #1/);
      expect(() =>
        parseRotationEntries("```rotation\nlaunch: unclosed\n"),
      ).toThrow(/unclosed rotation block/);

      fs.copyFileSync(
        fx.runConfigPath,
        path.join(fx.repoDir, ".factory/run.yaml"),
      );
      writeRunLog(fx.recordsDir, "default-cfg", [
        { stamp: "2026-01-01T13:00:00.000Z", text: "start" },
        { stamp: "2026-01-01T13:00:10.000Z", text: "end" },
      ]);
      const noRunConfig = await captureDispatch([
        "rotate",
        "record",
        "--policy",
        fx.policyPath,
        "--repo",
        fx.repoDir,
        "--goal",
        "demo",
        "--launch",
        "default-cfg",
        "--journal",
        fx.journalPath,
      ]);
      expect(noRunConfig.code).toBe(1);
      expect(noRunConfig.err).toContain("rotate record requires --run-config");
      expect(fs.existsSync(fx.journalPath)).toBe(false);

      const help = await captureDispatch(["rotate", "record", "--help"]);
      expect(help.code).toBe(0);
      expect(help.out).toContain("--run-config");
      expect(help.out).toContain(
        "Rendered child run config the launch ran with",
      );
      expect(help.out).not.toContain("defaults to .factory/run.yaml");
    }),
  );
}

describe("factory rotate record", () => {
  registerWindowAndDeltaTests();
  registerZeroMergeTests();
  registerErrorAndDefaultConfigTests();
});
