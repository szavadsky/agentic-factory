import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { SCRATCH_OWNER_FILE } from "../../src/core/scratch-owner.js";
import { waitDead, waitForCondition } from "../helpers/process.js";
import { STUB_OWNERS, type StubOwner } from "../helpers/stub-owner.js";
import { createAcpxStub } from "./acpx-stub.js";

if (process.platform === "win32") setDefaultTimeout(60_000);

/** Ownership records the stub has appended so far. */
function readOwners(file: string): StubOwner[] {
  if (!fs.existsSync(file)) return [];
  const owners: StubOwner[] = [];
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    if (line.trim() === "") continue;
    try {
      const value = JSON.parse(line) as { pid?: unknown; start?: unknown };
      if (typeof value.pid !== "number") continue;
      owners.push(
        typeof value.start === "string"
          ? { pid: value.pid, start: value.start }
          : { pid: value.pid },
      );
    } catch {
      // A torn append names no owner yet; the next poll re-reads.
    }
  }
  return owners;
}

describe("acpx stub cleanup", () => {
  it("removes a stub whose hanging prompt outlived the test", async () => {
    // Force the gap between the invocation log append and the owner record:
    // polling the log alone would land inside it and spare the held stub, and
    // the gap outlasts the liveness check below so a spared stub stays alive.
    const stub = createAcpxStub({ ownerRecordDelayMs: 2_000 });
    const dir = path.dirname(stub.binary);
    const ownersPath = path.join(dir, STUB_OWNERS);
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
        () => readOwners(ownersPath).some((owner) => owner.pid === held.pid),
        "the hanging stub to record its owner",
      );
      await waitForCondition(
        () => stub.records().some((record) => record.args.includes("-s")),
        "the hanging stub to record its invocation",
      );

      stub.cleanup();

      // Shorter than the forced gap: a spared stub is still alive when this
      // times out instead of exiting when its deleted directory breaks the
      // delayed owner write.
      expect(await waitDead([held.pid], 500)).toEqual([]);
      expect(fs.existsSync(dir)).toBe(false);
    } finally {
      stub.cleanup();
    }
  }, 60_000);

  it("stamps the stub dir with the current process pid", () => {
    const stub = createAcpxStub();
    try {
      const dir = path.dirname(stub.binary);
      const stamp = JSON.parse(
        fs.readFileSync(path.join(dir, SCRATCH_OWNER_FILE), "utf8"),
      ) as { pid?: unknown };
      expect(stamp.pid).toBe(process.pid);
    } finally {
      stub.cleanup();
    }
  });
});
