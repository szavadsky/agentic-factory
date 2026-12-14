import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { waitDead, waitForCondition } from "../helpers/process.js";
import { createAcpxStub } from "./acpx-stub.js";

if (process.platform === "win32") setDefaultTimeout(60_000);

describe("acpx stub cleanup", () => {
  it("removes a stub whose hanging prompt outlived the test", async () => {
    const stub = createAcpxStub({});
    const dir = path.dirname(stub.binary);
    try {
      const created = spawnSync(
        stub.binary,
        ["sessions", "new", "--name", "held"],
        { encoding: "utf8", windowsHide: true, timeout: 60_000 },
      );
      expect(created.status).toBe(0);

      const held = Bun.spawn([stub.binary, "-s", "held", "[[mode:hang]]"], {
        stdio: ["ignore", "ignore", "ignore"],
        windowsHide: true,
      });
      await waitForCondition(
        () => stub.records().some((record) => record.args.includes("-s")),
        "the hanging stub to record its invocation",
      );

      stub.cleanup();

      expect(await waitDead([held.pid])).toEqual([]);
      expect(fs.existsSync(dir)).toBe(false);
    } finally {
      stub.cleanup();
    }
  }, 60_000);
});
