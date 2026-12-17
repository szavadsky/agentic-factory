import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { OmpRpc } from "../../src/harness/omp/rpc.js";
import { killPids, waitDead, waitForPid } from "../helpers/process.js";
import { makeTmp } from "../helpers/tmp.js";

describe("omp seam ancestry reap", () => {
  it("reaps a sleeper left behind when the fake exits normally", async () => {
    const dir = makeTmp("omp-seam-reap-");
    const pidFile = path.join(dir, "sleeper.pid");
    const fake = path.join(dir, "fake-omp.js");
    let sleeperPid: number | undefined;
    let rpc: OmpRpc | undefined;
    try {
      fs.writeFileSync(
        fake,
        [
          'const { spawn } = require("node:child_process");',
          'const fs = require("node:fs");',
          'const readline = require("node:readline");',
          'const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "inherit" });',
          `fs.writeFileSync(${JSON.stringify(pidFile)}, String(sleeper.pid));`,
          "sleeper.unref();",
          'process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1 }) + "\\n");',
          "const rl = readline.createInterface({ input: process.stdin });",
          'rl.on("close", () => process.exit(0));',
        ].join("\n"),
      );
      rpc = await OmpRpc.launch(
        { binary: process.execPath, args: [fake], cwd: dir },
        30_000,
      );
      sleeperPid = await waitForPid(pidFile);
      await rpc.close();
      await rpc.exited;

      expect(await waitDead([sleeperPid])).toEqual([]);
    } finally {
      if (sleeperPid !== undefined) killPids([sleeperPid]);
      if (rpc !== undefined) killPids([rpc.pid]);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
