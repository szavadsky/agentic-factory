import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { acpxHomesDir } from "../../src/harness/acpx/raw-route.js";
import { pruneAcpxSessions } from "../../src/harness/acpx/retention.js";
import { makeTmp } from "../helpers/tmp.js";

const NOW = Date.parse("2026-12-22T12:00:00.000Z");
const OLD = NOW - 72 * 60 * 60 * 1_000;

function touch(file: string, content: string, time: number): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, "utf8");
  const at = new Date(time);
  fs.utimesSync(file, at, at);
  return file;
}

describe("factory-owned acpx homes root", () => {
  it("uses os.homedir() for cleanup when HOME differs from USERPROFILE", async () => {
    const root = makeTmp("factory-acpx-homes-root-");
    const homeA = path.join(root, "home-a");
    const homeB = path.join(root, "home-b");
    fs.mkdirSync(homeA, { recursive: true });
    fs.mkdirSync(homeB, { recursive: true });
    const saved = {
      HOME: process.env.HOME,
      USERPROFILE: process.env.USERPROFILE,
    };
    process.env.HOME = homeA;
    process.env.USERPROFILE = homeB;
    try {
      const osHome = os.homedir();
      const otherHome =
        path.resolve(osHome) === path.resolve(homeA) ? homeB : homeA;
      const oldHome = path.join(acpxHomesDir(osHome), "old-home");
      touch(path.join(oldHome, ".acpx", "config.json"), "{}", OLD);
      const decoyHome = path.join(acpxHomesDir(otherHome), "decoy-home");
      touch(path.join(decoyHome, ".acpx", "config.json"), "{}", OLD);
      const result = await pruneAcpxSessions({
        sessionsDir: path.join(root, "user-store"),
        retentionHours: 48,
        now: NOW,
        isProcessAlive: () => false,
      });
      expect(fs.existsSync(oldHome)).toBe(false);
      expect(fs.existsSync(decoyHome)).toBe(true);
      expect(result.removedHomes).toBe(1);
    } finally {
      if (saved.HOME === undefined) delete process.env.HOME;
      else process.env.HOME = saved.HOME;
      if (saved.USERPROFILE === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = saved.USERPROFILE;
    }
  });
});
