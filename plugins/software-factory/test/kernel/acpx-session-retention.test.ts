import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeFileSync } from "../../src/core/fs-retry.js";
import {
  acpxSessionsDir,
  pruneAcpxSessions,
} from "../../src/harness/acpx/retention.js";
import { loadConfigs } from "../../src/kernel/config.js";
import { prepareLaunch } from "../../src/kernel/launch-setup.js";
import { captureConsole } from "../helpers/console-capture.js";
import { testPriceSource } from "../helpers/price-source.js";
import { makeTmp } from "../helpers/tmp.js";
import { cleanup, doneHarness, makeGoal } from "./e2e-helpers.js";

const HOUR_MS = 60 * 60 * 1_000;
const NOW = Date.parse("2026-12-22T12:00:00.000Z");

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function touch(file: string, content: string, mtimeMs: number): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, "utf8");
  const time = new Date(mtimeMs);
  fs.utimesSync(file, time, time);
  return file;
}

function factoryHomesDir(home: string): string {
  return path.join(home, ".local", "share", "factory", "acpx-homes");
}

function recordText(id: string, fields: Record<string, unknown> = {}): string {
  return JSON.stringify(
    {
      schema: "acpx.session.v1",
      acpx_record_id: id,
      acp_session_id: `acp-${id}`,
      agent_command: "fake-agent",
      agent_argv: ["fake-agent"],
      cwd: "/tmp/fake-workspace",
      created_at: iso(NOW - 96 * HOUR_MS),
      last_used_at: iso(NOW - 72 * HOUR_MS),
      last_seq: 1,
      closed: true,
      closed_at: iso(NOW - 72 * HOUR_MS),
      ...fields,
    },
    null,
    2,
  );
}

function writeOldRecord(
  dir: string,
  id: string,
  fields = {},
): { record: string; files: string[] } {
  const oldTime = NOW - 72 * HOUR_MS;
  const record = touch(
    path.join(dir, `${id}.json`),
    recordText(id, fields),
    oldTime,
  );
  const files = [
    record,
    touch(path.join(dir, `${id}.stream.ndjson`), "{}\n", oldTime),
    touch(path.join(dir, `${id}.stream.1.ndjson`), "{}\n", oldTime),
    touch(
      path.join(dir, `${id}.stream.lock`),
      JSON.stringify({ pid: 999_999_999 }),
      oldTime,
    ),
    touch(
      path.join(dir, `${id}.stream.lock.guard`),
      JSON.stringify({ pid: 999_999_999 }),
      oldTime,
    ),
  ];
  return { record, files };
}

describe("acpx session retention config", () => {
  it("defaults sessions.acpxRetentionHours to 48 and accepts an override", () => {
    const root = makeTmp("factory-acpx-config-");
    expect(loadConfigs(root).run.sessions.acpxRetentionHours).toBe(48);

    fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
    const runFile = path.join(root, ".factory/run.yaml");
    fs.writeFileSync(runFile, "sessions: { retention: short }\n");
    expect(loadConfigs(root).run.sessions.acpxRetentionHours).toBe(48);

    fs.writeFileSync(
      runFile,
      "sessions: { retention: long, acpxRetentionHours: 72 }\n",
    );
    expect(loadConfigs(root).run.sessions.acpxRetentionHours).toBe(72);
  });

  it("rejects non-positive and non-numeric acpxRetentionHours", () => {
    for (const value of ["0", "-12", '"48"', "true"]) {
      const root = makeTmp("factory-acpx-config-bad-");
      fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
      fs.writeFileSync(
        path.join(root, ".factory/run.yaml"),
        `sessions: { retention: short, acpxRetentionHours: ${value} }\n`,
      );
      expect(() => loadConfigs(root)).toThrow(/sessions\.acpxRetentionHours/);
    }
  });
});

describe("acpx session store cleanup", () => {
  it("defaults the store to ~/.acpx/sessions and resolves a home override", () => {
    const home = makeTmp("factory-acpx-home-");
    expect(acpxSessionsDir({ HOME: home })).toBe(
      path.join(home, ".acpx", "sessions"),
    );
    expect(acpxSessionsDir({}, home)).toBe(
      path.join(home, ".acpx", "sessions"),
    );
  });

  it("removes old records, closed or left open, with companions and stale write temp dirs, keeping recent ones", async () => {
    const home = makeTmp("factory-acpx-home-");
    const dir = path.join(home, ".acpx", "sessions");
    fs.mkdirSync(dir, { recursive: true });

    const oldId = "old-session";
    const oldFiles = writeOldRecord(dir, oldId);
    const tempDir = path.join(dir, "acpx-write-old");
    fs.mkdirSync(tempDir);
    touch(path.join(tempDir, "record.json"), "", NOW - 72 * HOUR_MS);
    const oldTime = new Date(NOW - 72 * HOUR_MS);
    fs.utimesSync(tempDir, oldTime, oldTime);
    const { files: openFiles } = writeOldRecord(dir, "stale-open", {
      closed: false,
      closed_at: null,
    });

    const freshId = "fresh-session";
    const freshTime = NOW - 2 * HOUR_MS;
    const freshRecord = touch(
      path.join(dir, `${freshId}.json`),
      recordText(freshId, {
        last_used_at: iso(freshTime),
        closed: false,
        closed_at: null,
      }),
      freshTime,
    );
    const freshStream = touch(
      path.join(dir, `${freshId}.stream.ndjson`),
      "{}\n",
      freshTime,
    );

    const capture = captureConsole(["log"]);
    try {
      const result = await pruneAcpxSessions({
        homeDir: home,
        retentionHours: 48,
        now: NOW,
        isProcessAlive: () => false,
      });
      expect(result.removedRecords).toBe(2);
      expect(result.removedCompanionFiles).toBe(8);
      expect(result.removedTempEntries).toBe(1);
      for (const file of [...oldFiles.files, ...openFiles])
        expect(fs.existsSync(file)).toBe(false);
      expect(fs.existsSync(tempDir)).toBe(false);
      expect(fs.existsSync(freshRecord)).toBe(true);
      expect(fs.existsSync(freshStream)).toBe(true);
      expect(capture.text("log")).toContain("acpx session cleanup");
      expect(capture.text("log")).toContain("removed 2 record");
      expect(capture.text("log")).toContain("48h");

      const again = await pruneAcpxSessions({
        sessionsDir: dir,
        retentionHours: 48,
        now: NOW,
        isProcessAlive: () => false,
      });
      expect(again.removedRecords).toBe(0);
      expect(again.removedCompanionFiles).toBe(0);
      expect(again.removedTempEntries).toBe(0);
      expect(fs.existsSync(freshRecord)).toBe(true);
      expect(fs.existsSync(freshStream)).toBe(true);
    } finally {
      capture.release();
    }
  });

  it("keeps old records when a stream or lock is recent, or a process is live", async () => {
    const dir = makeTmp("factory-acpx-active-");
    const oldTime = NOW - 72 * HOUR_MS;
    const freshTime = NOW - HOUR_MS;

    const recentStreamId = "recent-stream";
    const { record: recentStreamRecord } = writeOldRecord(dir, recentStreamId);
    const recentStream = touch(
      path.join(dir, `${recentStreamId}.stream.ndjson`),
      "{}\n",
      freshTime,
    );
    // Replace the old lock above so only the stream is recent.
    removeFileSync(path.join(dir, `${recentStreamId}.stream.lock`));
    removeFileSync(path.join(dir, `${recentStreamId}.stream.lock.guard`));

    const recentLockId = "recent-lock";
    const { record: recentLockRecord } = writeOldRecord(dir, recentLockId);
    touch(
      path.join(dir, `${recentLockId}.stream.lock`),
      JSON.stringify({ pid: 999_999_999 }),
      freshTime,
    );

    const liveLockId = "live-lock";
    const { record: liveLockRecord } = writeOldRecord(dir, liveLockId);
    const liveLock = touch(
      path.join(dir, `${liveLockId}.stream.lock`),
      JSON.stringify({ pid: 4242 }),
      oldTime,
    );

    const livePidId = "live-pid";
    const livePidRecord = touch(
      path.join(dir, `${livePidId}.json`),
      recordText(livePidId, {
        closed: false,
        closed_at: null,
        last_used_at: iso(oldTime),
        pid: 4242,
      }),
      oldTime,
    );

    const deadId = "dead";
    const { record: deadRecord } = writeOldRecord(dir, deadId);

    const result = await pruneAcpxSessions({
      sessionsDir: dir,
      retentionHours: 48,
      now: NOW,
      isProcessAlive: (pid) => pid === 4242,
    });
    expect(result.preservedRecentSessions).toBe(2);
    expect(result.preservedActiveSessions).toBe(2);
    expect(result.removedRecords).toBe(1);
    for (const file of [
      recentStreamRecord,
      recentStream,
      recentLockRecord,
      liveLockRecord,
      liveLock,
      livePidRecord,
    ]) {
      expect(fs.existsSync(file)).toBe(true);
    }
    expect(fs.existsSync(deadRecord)).toBe(false);
  });

  it("handles a missing store and malformed or orphan artifacts idempotently", async () => {
    const missingHome = makeTmp("factory-acpx-missing-");
    const missingDir = path.join(missingHome, ".acpx", "sessions");
    const empty = await pruneAcpxSessions({
      sessionsDir: missingDir,
      retentionHours: 48,
      now: NOW,
      isProcessAlive: () => false,
    });
    expect(empty.removedRecords).toBe(0);
    expect(empty.failures).toEqual([]);
    expect(fs.existsSync(missingDir)).toBe(false);

    const dir = makeTmp("factory-acpx-malformed-");
    const oldTime = NOW - 72 * HOUR_MS;
    const freshTime = NOW - HOUR_MS;
    const malformedOld = touch(
      path.join(dir, "malformed-old.json"),
      "{not json",
      oldTime,
    );
    const partialOld = touch(
      path.join(dir, "partial-old.json"),
      JSON.stringify({ acpx_record_id: "partial-old" }),
      oldTime,
    );
    const orphan = touch(
      path.join(dir, "orphan.stream.ndjson"),
      "{}\n",
      oldTime,
    );
    const malformedFresh = touch(
      path.join(dir, "malformed-fresh.json"),
      "{not json",
      freshTime,
    );

    const result = await pruneAcpxSessions({
      sessionsDir: dir,
      retentionHours: 48,
      now: NOW,
      isProcessAlive: () => false,
    });
    expect(result.removedRecords).toBe(2);
    expect(result.removedCompanionFiles).toBe(1);
    expect(result.failures).toEqual([]);
    expect(fs.existsSync(malformedOld)).toBe(false);
    expect(fs.existsSync(partialOld)).toBe(false);
    expect(fs.existsSync(orphan)).toBe(false);
    expect(fs.existsSync(malformedFresh)).toBe(true);

    const again = await pruneAcpxSessions({
      sessionsDir: dir,
      retentionHours: 48,
      now: NOW,
      isProcessAlive: () => false,
    });
    expect(again.removedRecords).toBe(0);
    expect(again.removedCompanionFiles).toBe(0);
    expect(fs.existsSync(malformedFresh)).toBe(true);
  });

  it.skipIf(
    process.platform === "win32" ||
      typeof process.getuid !== "function" ||
      process.getuid() === 0,
  )("warns and continues when deleting an old artifact fails", async () => {
    const dir = makeTmp("factory-acpx-deny-");
    const oldTime = NOW - 72 * HOUR_MS;
    const stuck = touch(
      path.join(dir, "stuck.json"),
      recordText("stuck"),
      oldTime,
    );
    fs.chmodSync(dir, 0o500);
    const capture = captureConsole(["warn"]);
    try {
      const result = await pruneAcpxSessions({
        sessionsDir: dir,
        retentionHours: 48,
        now: NOW,
        isProcessAlive: () => false,
      });
      expect(result.removedRecords).toBe(0);
      expect(result.failures.length).toBeGreaterThan(0);
      expect(fs.existsSync(stuck)).toBe(true);
      expect(capture.text("warn")).toContain("acpx session cleanup");
      expect(capture.text("warn")).toContain("failure");
      expect(capture.text("warn")).toContain(stuck);
    } finally {
      capture.release();
      fs.chmodSync(dir, 0o700);
    }
  });
});

describe("acpx factory-owned home cleanup", () => {
  it("prunes factory-owned raw homes and removes an unused home whose config is old", async () => {
    const home = makeTmp("factory-acpx-homes-");
    const homesDir = factoryHomesDir(home);
    const oldHome = path.join(homesDir, "old-home");
    const oldStore = path.join(oldHome, ".acpx", "sessions");
    const oldRecord = writeOldRecord(oldStore, "stale").record;
    const oldConfig = touch(
      path.join(oldHome, ".acpx", "config.json"),
      "{}",
      NOW - 72 * HOUR_MS,
    );
    const emptyHome = path.join(homesDir, "empty-home");
    const emptyConfig = touch(
      path.join(emptyHome, ".acpx", "config.json"),
      "{}",
      NOW - 72 * HOUR_MS,
    );
    const recentHome = path.join(homesDir, "recent-home");
    const recentConfig = touch(
      path.join(recentHome, ".acpx", "config.json"),
      "{}",
      NOW - HOUR_MS,
    );

    const result = await pruneAcpxSessions({
      homeDir: home,
      retentionHours: 48,
      now: NOW,
      isProcessAlive: () => false,
    });

    expect(fs.existsSync(oldRecord)).toBe(false);
    expect(fs.existsSync(oldHome)).toBe(false);
    expect(fs.existsSync(emptyHome)).toBe(false);
    expect(fs.existsSync(oldConfig)).toBe(false);
    expect(fs.existsSync(emptyConfig)).toBe(false);
    expect(fs.existsSync(recentHome)).toBe(true);
    expect(fs.existsSync(recentConfig)).toBe(true);
    expect(result.removedHomes).toBe(2);
    expect(result.failures).toEqual([]);
  });

  it("never removes a factory home with a live or recent session", async () => {
    const home = makeTmp("factory-acpx-homes-live-");
    const homesDir = factoryHomesDir(home);
    const oldTime = NOW - 72 * HOUR_MS;
    const liveHome = path.join(homesDir, "live-home");
    const liveStore = path.join(liveHome, ".acpx", "sessions");
    const liveRecord = touch(
      path.join(liveStore, "live.json"),
      recordText("live", {
        closed: false,
        closed_at: null,
        last_used_at: iso(oldTime),
        pid: 4242,
      }),
      oldTime,
    );
    touch(path.join(liveHome, ".acpx", "config.json"), "{}", oldTime);

    const recentHome = path.join(homesDir, "recent-home");
    const recentStore = path.join(recentHome, ".acpx", "sessions");
    const recentRecord = touch(
      path.join(recentStore, "recent.json"),
      recordText("recent", {
        closed: false,
        closed_at: null,
        last_used_at: iso(NOW - HOUR_MS),
      }),
      NOW - HOUR_MS,
    );
    touch(path.join(recentHome, ".acpx", "config.json"), "{}", oldTime);

    const result = await pruneAcpxSessions({
      homeDir: home,
      retentionHours: 48,
      now: NOW,
      isProcessAlive: (pid) => pid === 4242,
    });

    expect(fs.existsSync(liveRecord)).toBe(true);
    expect(fs.existsSync(liveHome)).toBe(true);
    expect(fs.existsSync(recentRecord)).toBe(true);
    expect(fs.existsSync(recentHome)).toBe(true);
    expect(result.removedHomes).toBe(0);
    expect(result.preservedActiveSessions).toBeGreaterThanOrEqual(1);
    expect(result.failures).toEqual([]);
  });
});

describe("acpx session cleanup launch hook", () => {
  it("prunes old acpx artifacts when a launch starts", async () => {
    const goal = makeGoal();
    const acpxDir = makeTmp("factory-acpx-launch-");
    const oldTime = Date.now() - 72 * HOUR_MS;
    const oldId = "launch-old";
    const oldFiles = [
      touch(
        path.join(acpxDir, `${oldId}.json`),
        recordText(oldId, {
          created_at: iso(oldTime),
          last_used_at: iso(oldTime),
          closed_at: iso(oldTime),
        }),
        oldTime,
      ),
      touch(path.join(acpxDir, `${oldId}.stream.ndjson`), "{}\n", oldTime),
    ];
    const freshTime = Date.now() - HOUR_MS;
    const freshId = "launch-fresh";
    const freshFile = touch(
      path.join(acpxDir, `${freshId}.json`),
      recordText(freshId, {
        created_at: iso(freshTime),
        last_used_at: iso(freshTime),
        closed: false,
        closed_at: null,
      }),
      freshTime,
    );
    let prepared: Awaited<ReturnType<typeof prepareLaunch>> | undefined;
    try {
      prepared = await prepareLaunch({
        repo: goal.repo.dir,
        goal: "demo",
        iterations: 1,
        harnesses: { fake: doneHarness() },
        baseGates: false,
        priceSource: testPriceSource(goal.repo.dir),
        acpxSessionsDir: acpxDir,
      });
      for (const file of oldFiles) expect(fs.existsSync(file)).toBe(false);
      expect(fs.existsSync(freshFile)).toBe(true);
    } finally {
      await prepared?.finish();
      cleanup(goal);
    }
  });
});
