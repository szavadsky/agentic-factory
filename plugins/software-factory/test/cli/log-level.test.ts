import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { dispatch } from "../../src/cli/dispatch.js";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { setLogLevel } from "../../src/core/logger.js";
import { makeTmp } from "../helpers/tmp.js";

let root = "";

beforeEach(() => {
  root = makeTmp("factory-log-level-");
});

afterEach(() => {
  removeTreeSync(root);
});

async function run(args: string[]): Promise<{
  code: number;
  out: string;
  err: string;
}> {
  const logs: string[] = [];
  const errors: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...parts: unknown[]) => {
    logs.push(parts.map(String).join(" "));
  };
  console.error = (...parts: unknown[]) => {
    errors.push(parts.map(String).join(" "));
  };
  try {
    const code = await dispatch(args);
    return { code, out: logs.join("\n"), err: errors.join("\n") };
  } finally {
    console.log = originalLog;
    console.error = originalError;
    setLogLevel("info");
  }
}

describe("--log-level", () => {
  it("filters the CLI's own output by level", async () => {
    const quiet = path.join(root, "quiet");
    const quietRun = await run([
      "schemas",
      "--out",
      quiet,
      "--log-level",
      "error",
    ]);
    expect(quietRun.code).toBe(0);
    expect(quietRun.err).toBe("");
    expect(quietRun.out).toBe("");
    expect(fs.existsSync(path.join(quiet, "status.schema.json"))).toBe(true);

    const loud = path.join(root, "loud");
    const loudRun = await run(["schemas", "--out", loud]);
    expect(loudRun.code).toBe(0);
    expect(loudRun.out).toContain("schemas:");
  });

  it("rejects an unknown level before running the command", async () => {
    const result = await run([
      "schemas",
      "--out",
      path.join(root, "bad"),
      "--log-level",
      "verbose",
    ]);
    expect(result.code).toBe(1);
    expect(result.err).toContain("--log-level requires one of");
    expect(fs.existsSync(path.join(root, "bad"))).toBe(false);
  });

  it("silences the error line at silent", async () => {
    const result = await run(["nope", "--log-level", "silent"]);
    expect(result.code).toBe(1);
    expect(result.err).toBe("");
  });
});
