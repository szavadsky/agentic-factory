import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  dispatchAssignment,
  dispatchTimeout,
  logsDir,
  slotDir,
} from "../../src/cli/commands/bootstrap-dispatch.js";

describe("dispatch shell defaults", () => {
  it("defaults the logs dir when FACTORY_BOOTSTRAP_RUNS is empty", () => {
    const fallback = logsDir({});
    expect(logsDir({ FACTORY_BOOTSTRAP_RUNS: "" })).toBe(fallback);
    expect(logsDir({ FACTORY_BOOTSTRAP_RUNS: "   " })).toBe(
      path.resolve("   "),
    );
    expect(logsDir({ FACTORY_BOOTSTRAP_RUNS: "/tmp/runs" })).toBe("/tmp/runs");
  });

  it("defaults the slot dir when FACTORY_SLOT_DIR is empty", () => {
    const fallback = slotDir({});
    expect(slotDir({ FACTORY_SLOT_DIR: "" })).toBe(fallback);
    expect(slotDir({ FACTORY_SLOT_DIR: "   " })).toBe(path.resolve("   "));
    expect(slotDir({ FACTORY_SLOT_DIR: "/tmp/slots" })).toBe("/tmp/slots");
  });

  it("defaults the dispatch timeout when FACTORY_DISPATCH_TIMEOUT is empty", () => {
    const fallback = dispatchTimeout({});
    expect(dispatchTimeout({ FACTORY_DISPATCH_TIMEOUT: "" })).toBe(fallback);
    expect(dispatchTimeout({ FACTORY_DISPATCH_TIMEOUT: "   " })).toBe("   ");
    expect(dispatchTimeout({ FACTORY_DISPATCH_TIMEOUT: "30s" })).toBe("30s");
  });
});

describe("dispatch settings treat empty as unset", () => {
  it("refuses an empty required executable or model", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "factory-dispatch-"));
    try {
      await expect(
        dispatchAssignment({
          root,
          name: "n",
          model: "fake/model",
          env: { FACTORY_DISPATCH_BIN: "" },
        }),
      ).rejects.toThrow("FACTORY_DISPATCH_BIN is not set");
      await expect(
        dispatchAssignment({
          root,
          name: "n",
          env: {
            FACTORY_DISPATCH_BIN: "fake-harness",
            FACTORY_DISPATCH_MODEL: "",
          },
        }),
      ).rejects.toThrow("FACTORY_DISPATCH_MODEL is not set");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
