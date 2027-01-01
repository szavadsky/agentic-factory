import { describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import * as seamProcesses from "../../src/core/seam-processes.js";
import { probeAcpxLeg } from "../../src/harness/acpx/probe.js";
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
      'if (args.includes("show")) { process.stdout.write(JSON.stringify({ acpx: { config_options: [] } })); process.exit(0); }',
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
          probeAcpxLeg(runtime, runtime.acpx, { id }),
        ),
      );

      expect(outcomes.map((outcome) => outcome.status)).toEqual([
        "fulfilled",
        "fulfilled",
        "fulfilled",
      ]);
      expect(outcomes[0]).toMatchObject({
        value: { model: { ok: false }, auth: { ok: false } },
      });
      let open = 0;
      let peak = 0;
      for (const mark of fs.readFileSync(fake.log, "utf8").trim().split("\n")) {
        open += mark === "start" ? 1 : -1;
        peak = Math.max(peak, open);
      }
      expect(peak).toBe(2);
      expect(open).toBe(0);
    } finally {
      removeTreeSync(dir);
    }
  }, 60_000);
});

describe("acpx probe folder cleanup retry", () => {
  it("retries probe cwd removal after reaping so a pass is not turned into a failure", async () => {
    const dir = makeTmp("acpx-probe-retry-");
    const binary = writeStubExecutable(dir, "fake-acpx", "process.exit(0);\n");
    const runtime: AcpxRuntime = {
      id: "agent-a",
      command: { binary, prefix: [] },
      acpx: { agent: "agent-a" },
      retention: "short",
      sessionDir: dir,
    };
    const realRm = fs.promises.rm.bind(fs.promises);
    let attempts = 0;
    const rmSpy = spyOn(fs.promises, "rm").mockImplementation(
      async (target, options) => {
        if (String(target).includes("preflight-acpx-leg-")) {
          attempts += 1;
          if (attempts === 1) {
            const err = Object.assign(new Error("busy"), { code: "EBUSY" });
            throw err;
          }
        }
        return await realRm(target, options);
      },
    );
    const reapSpy = spyOn(seamProcesses, "reapGateProcesses");
    try {
      const outcome = await probeAcpxLeg(runtime, runtime.acpx, {
        id: "model-ok",
      });
      expect(outcome.auth).toEqual({ ok: true, value: { ok: true } });
      expect(attempts).toBe(2);
      expect(reapSpy).toHaveBeenCalled();
    } finally {
      rmSpy.mockRestore();
      reapSpy.mockRestore();
      removeTreeSync(dir);
    }
  });

  it("still throws when probe cwd removal fails after retrying", async () => {
    const dir = makeTmp("acpx-probe-retry-fail-");
    const binary = writeStubExecutable(dir, "fake-acpx", "process.exit(0);\n");
    const runtime: AcpxRuntime = {
      id: "agent-a",
      command: { binary, prefix: [] },
      acpx: { agent: "agent-a" },
      retention: "short",
      sessionDir: dir,
    };
    const realRm = fs.promises.rm.bind(fs.promises);
    let leaked: string | undefined;
    let attempts = 0;
    const rmSpy = spyOn(fs.promises, "rm").mockImplementation(
      async (target, options) => {
        if (String(target).includes("preflight-acpx-leg-")) {
          leaked = String(target);
          attempts += 1;
          throw Object.assign(new Error("still busy"), { code: "EBUSY" });
        }
        return await realRm(target, options);
      },
    );
    try {
      await expect(
        probeAcpxLeg(runtime, runtime.acpx, { id: "model-ok" }),
      ).rejects.toThrow("still busy");
      expect(attempts).toBeGreaterThan(1);
    } finally {
      rmSpy.mockRestore();
      if (leaked) removeTreeSync(leaked);
      removeTreeSync(dir);
    }
  }, 30_000);
});
