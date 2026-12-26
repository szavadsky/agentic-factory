import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { probeAcpxAuth } from "../../src/harness/acpx/probe.js";
import type { AcpxRuntime } from "../../src/harness/acpx/turn/types.js";
import { writeStubExecutable } from "../helpers/stub-exe.js";
import { makeTmp } from "../helpers/tmp.js";

/** A fake acpx logging when each probe opens and ends; the "bad" model fails. */
function createSlowFake(dir: string): { binary: string; log: string } {
  const log = path.join(dir, "probes.log");
  const binary = writeStubExecutable(
    dir,
    "fake-acpx",
    [
      'import fs from "node:fs";',
      "const args = process.argv.slice(2);",
      `const note = (mark) => fs.appendFileSync(${JSON.stringify(log)}, mark + "\\n");`,
      'if (args.includes("close")) { note("end"); process.exit(0); }',
      'note("start");',
      "await new Promise((resolve) => setTimeout(resolve, 1_500));",
      'if (args.includes("bad")) { note("end"); fs.writeSync(2, "boom\\n"); process.exit(1); }',
      "process.exit(0);",
    ].join("\n"),
  );
  return { binary, log };
}

describe.skipIf(process.platform !== "win32")("acpx probe slots", () => {
  it("runs at most two probes at once and frees a failed probe's place", async () => {
    const dir = makeTmp("acpx-probe-slots-");
    try {
      const fake = createSlowFake(dir);
      const runtime: AcpxRuntime = {
        id: "agent-a",
        command: { binary: fake.binary, prefix: [] },
        acpx: { agent: "agent-a" },
        retention: "short",
        sessionDir: dir,
      };

      const outcomes = await Promise.allSettled(
        ["bad", "model-b", "model-c"].map((id) =>
          probeAcpxAuth(runtime, runtime.acpx, { id }),
        ),
      );

      expect(outcomes.map((outcome) => outcome.status)).toEqual([
        "rejected",
        "fulfilled",
        "fulfilled",
      ]);
      let open = 0;
      let peak = 0;
      for (const mark of fs.readFileSync(fake.log, "utf8").trim().split("\n")) {
        open += mark === "start" ? 1 : -1;
        peak = Math.max(peak, open);
      }
      expect(peak).toBe(2);
      expect(open).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
