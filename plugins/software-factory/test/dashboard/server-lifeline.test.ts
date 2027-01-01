import { describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { scaledWaitMs } from "../helpers/host-latency.js";
import { makeTmp } from "../helpers/tmp.js";
import { freePortRange } from "./helpers.js";

describe("dashboard server stdin lifeline", () => {
  it("exits when stdin closes, so a dead parent never orphans the server", async () => {
    const root = makeTmp("dashboard-lifeline-");
    const goalDir = path.join(root, "artifacts", "lifeline");
    const recordsDir = path.join(root, "records", "lifeline");
    fs.mkdirSync(goalDir, { recursive: true });
    fs.mkdirSync(recordsDir, { recursive: true });
    const range = await freePortRange(2);
    const serverEntry = path.resolve(
      import.meta.dir,
      "../../src/dashboard/server-entry.ts",
    );
    const child = spawn(
      process.execPath,
      [
        serverEntry,
        "--goal",
        "lifeline",
        "--goal-dir",
        goalDir,
        "--records-dir",
        recordsDir,
        "--host",
        "127.0.0.1",
        "--port-min",
        String(range.portMin),
        "--port-max",
        String(range.portMax),
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    try {
      const ready = new Promise<string>((resolveReady, rejectReady) => {
        let buffered = "";
        const timer = setTimeout(
          () => rejectReady(new Error("dashboard server did not report ready")),
          scaledWaitMs(10_000),
        );
        child.stdout?.on("data", (chunk: Buffer) => {
          buffered += chunk.toString("utf8");
          if (buffered.includes("\n")) {
            clearTimeout(timer);
            resolveReady(buffered);
          }
        });
        child.once("error", (error) => {
          clearTimeout(timer);
          rejectReady(error);
        });
      });
      child.stdin!.write("test-token\n");
      expect(await ready).toContain('"ready"');
      const exited = new Promise<number | null>((resolveExit) => {
        child.once("exit", (code) => resolveExit(code));
      });
      const timedOut = new Promise<never>((_resolve, rejectTimeout) => {
        setTimeout(
          () =>
            rejectTimeout(new Error("dashboard server ignored stdin close")),
          scaledWaitMs(10_000),
        );
      });
      child.stdin!.end();
      expect(await Promise.race([exited, timedOut])).toBe(0);
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
    }
  });
});
