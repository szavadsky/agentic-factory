import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { OmpHarness } from "../../src/harness/omp/index.js";
import { writeStubExecutable } from "../helpers/stub-exe.js";
import { makeTmp } from "../helpers/tmp.js";

/** A stand-in binary that answers the two probes `caps` makes. */
function ompBinary(sessionDir: string, version: string): string {
  const dir = path.join(sessionDir, "bin");
  return writeStubExecutable(
    dir,
    "omp",
    [
      "const argv = process.argv.slice(2);",
      `if (argv[0] === "--version") { process.stdout.write("omp/${version}\\n"); process.exit(0); }`,
      `if (argv[0] === "models") { process.stdout.write('{"models":[]}\\n'); process.exit(0); }`,
      "process.exit(1);",
    ].join("\n"),
  );
}

describe("omp caps", () => {
  it("advertises steer only on the binary that has the subagent RPC commands", async () => {
    const sessionDir = makeTmp("factory-omp-");
    try {
      const modern = new OmpHarness({
        retention: "short",
        binary: ompBinary(sessionDir, "18.22.2"),
        sessionDir,
      });
      expect((await modern.caps({ id: "fake-host/test" })).subagents).toBe(
        "steer",
      );
      const older = new OmpHarness({
        retention: "short",
        binary: ompBinary(sessionDir, "18.20.0"),
        sessionDir,
      });
      expect((await older.caps({ id: "fake-host/test" })).subagents).toBe(
        "spawn",
      );
    } finally {
      fs.rmSync(sessionDir, { recursive: true, force: true });
    }
  });
});
