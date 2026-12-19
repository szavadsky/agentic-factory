import { describe, expect, it, setDefaultTimeout } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { AcpxHarness } from "../../src/harness/acpx/harness.js";
import { expandAcpxEnv } from "../../src/harness/acpx/options.js";
import { makeTmp } from "../helpers/tmp.js";
import { request } from "./acpx-request.js";
import { createAcpxStub } from "./acpx-stub.js";

if (process.platform === "win32") setDefaultTimeout(60_000);

describe("acpx env cwd expansion", () => {
  it("expands {cwd} tokens in env values to the absolute turn directory", () => {
    const cwd = makeTmp("acpx-env-");
    try {
      const absolute = path.resolve(cwd);
      expect(
        expandAcpxEnv(
          {
            KEEP: "1",
            TOOL_HOME: "{cwd}/.tools/plugin",
            PAIR: "{cwd}:{cwd}",
          },
          cwd,
        ),
      ).toEqual({
        KEEP: "1",
        TOOL_HOME: `${absolute}/.tools/plugin`,
        PAIR: `${absolute}:${absolute}`,
      });
      const unchanged = { KEEP: "1" };
      expect(expandAcpxEnv(unchanged, cwd)).toBe(unchanged);
      expect(expandAcpxEnv(undefined, cwd)).toBeUndefined();
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("expands env values for the acpx child at turn time", async () => {
    const cwd = makeTmp("acpx-env-turn-");
    const envFile = path.join(cwd, "env.json");
    const stub = createAcpxStub({ envFile });
    const harness = new AcpxHarness({
      retention: "short",
      id: "agent-a",
      binary: stub.binary,
      sessionDir: path.dirname(stub.binary),
      acpx: { agent: "agent-a" },
      options: { env: { TOOL_HOME: "{cwd}/.tools", KEEP: "yes" } },
    });
    try {
      const result = await harness.turn(request(cwd, "say ok"));
      expect(result.stop).toEqual({ kind: "done" });
      const childEnv = JSON.parse(fs.readFileSync(envFile, "utf8")) as Record<
        string,
        string
      >;
      expect(childEnv.TOOL_HOME).toBe(`${path.resolve(cwd)}/.tools`);
      expect(childEnv.KEEP).toBe("yes");
    } finally {
      stub.cleanup();
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});
