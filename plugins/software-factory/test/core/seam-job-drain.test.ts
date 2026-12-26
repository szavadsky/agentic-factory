import { describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { hostOs } from "../../src/core/os/index.js";
import type { JobContainment } from "../../src/core/os/types.js";
import { newSeamId } from "../../src/core/seam-marker.js";
import { spawnSeamProcess } from "../../src/core/seam-job.js";
import { endSeam, trackSeamGroup } from "../../src/core/seam-processes.js";
import { killPids, waitForCondition } from "../helpers/process.js";
import { makeTmp } from "../helpers/tmp.js";

describe("seam job drain", () => {
  it.skipIf(process.platform !== "win32")(
    "removes a seam member's cwd at once after ending the seam, 20 times",
    async () => {
      const root = makeTmp("seam-job-cwd-");
      let lastPid = 0;
      try {
        for (let iteration = 0; iteration < 20; iteration += 1) {
          const dir = path.join(root, `run-${iteration}`);
          const pidFile = path.join(root, `pid-${iteration}`);
          fs.mkdirSync(dir);
          const seamId = newSeamId();
          const spawnedAt = Date.now();
          const script = `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`;
          const child = spawnSeamProcess(seamId, {
            executable: process.execPath,
            args: ["-e", script],
            cwd: dir,
            env: process.env,
            detached: true,
          });
          const pid = child.pid ?? 0;
          expect(pid).toBeGreaterThan(0);
          lastPid = pid;
          const release = trackSeamGroup(dir, pid, seamId);
          await waitForCondition(
            () => fs.existsSync(pidFile),
            `seam member ${iteration}`,
          );
          await endSeam({
            seamId,
            pid,
            roots: [{ pid, spawnedAt, endedAt: Date.now() }],
            abnormal: false,
            release,
          });
          expect(() =>
            fs.rmSync(dir, { recursive: true, force: true }),
          ).not.toThrow();
        }
      } finally {
        killPids([lastPid]);
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform !== "win32")(
    "lists and drains a job with more than 16 members",
    async () => {
      const dir = makeTmp("seam-job-many-");
      const seamId = newSeamId();
      const originalCreate = hostOs().createJobContainment.bind(hostOs());
      let job: JobContainment | undefined;
      const spy = spyOn(hostOs(), "createJobContainment").mockImplementation(
        () => {
          const created = originalCreate();
          job = created;
          return created;
        },
      );
      const pids: number[] = [];
      try {
        const spawnedAt = Date.now();
        let release: (() => void) | undefined;
        for (let index = 0; index < 20; index += 1) {
          const child = spawnSeamProcess(seamId, {
            executable: process.execPath,
            args: ["-e", "setInterval(() => {}, 1000)"],
            cwd: dir,
            env: process.env,
            detached: true,
          });
          const pid = child.pid ?? 0;
          expect(pid).toBeGreaterThan(0);
          pids.push(pid);
          if (release === undefined) {
            release = trackSeamGroup(dir, pid, seamId);
          }
        }
        const target = job;
        if (target === undefined) throw new Error("job was not created");
        await waitForCondition(() => {
          const active = target.activeProcesses() ?? [];
          return pids.every((pid) => active.includes(pid));
        }, "all 20 job members listed");
        const active = target.activeProcesses() ?? [];
        expect(active.length).toBeGreaterThan(16);
        expect(new Set(active).size).toBe(active.length);
        expect(pids.filter((pid) => !active.includes(pid))).toEqual([]);
        await endSeam({
          seamId,
          pid: pids[0],
          roots: pids.map((pid) => ({
            pid,
            spawnedAt,
            endedAt: Date.now(),
          })),
          abnormal: true,
          release,
        });
        expect(pids.filter((pid) => hostOs().isProcessAlive(pid))).toEqual([]);
      } finally {
        spy.mockRestore();
        killPids(pids);
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
