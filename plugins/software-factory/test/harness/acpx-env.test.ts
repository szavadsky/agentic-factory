import { describe, expect, it, setDefaultTimeout } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { AcpxHarness } from "../../src/harness/acpx/harness.js";
import {
  acpxChildEnv,
  acpxOptionProblems,
  expandAcpxEnv,
} from "../../src/harness/acpx/options.js";
import { makeTmp } from "../helpers/tmp.js";
import { request } from "./acpx-request.js";
import { createAcpxStub } from "./acpx-stub.js";

if (process.platform === "win32") setDefaultTimeout(60_000);

const LIST_VAR = "FACTORY_TEST_PLUGIN_DIRS";
const AGENT_USAGE = { totalTokens: 120, inputTokens: 100, outputTokens: 20 };

describe("acpx env expansion", () => {
  it("expands {cwd} in env values to the absolute turn directory", () => {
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

  it("appends envAppend entries to the inherited list with the platform delimiter", () => {
    const cwd = makeTmp("acpx-env-list-");
    try {
      const inherited = ["/inherited/a", "/inherited/b"].join(path.delimiter);
      const plugin = `${path.resolve(cwd)}/.tools/plugin`;
      expect(
        acpxChildEnv(
          undefined,
          { [LIST_VAR]: ["{cwd}/.tools/plugin", plugin, `${plugin}/`] },
          cwd,
          { baseEnv: { [LIST_VAR]: inherited } },
        ),
      ).toEqual({
        [LIST_VAR]: ["/inherited/a", "/inherited/b", plugin, `${plugin}/`].join(
          path.delimiter,
        ),
      });
      // An explicit env value wins over the inherited one before appending.
      expect(
        acpxChildEnv(
          { [LIST_VAR]: "/configured" },
          { [LIST_VAR]: ["/added"] },
          cwd,
          { baseEnv: { [LIST_VAR]: inherited } },
        ),
      ).toEqual({ [LIST_VAR]: ["/configured", "/added"].join(path.delimiter) });
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("refuses an appended path containing the platform list delimiter", () => {
    const delimiter = path.delimiter;
    const cwd = `C:/tmp/a${delimiter}b`;
    expect(() =>
      acpxChildEnv(undefined, { [LIST_VAR]: ["{cwd}/plugin"] }, cwd, {
        baseEnv: {},
      }),
    ).toThrow(/path-list delimiter/);
    expect(() =>
      acpxChildEnv(undefined, { [LIST_VAR]: [`/a${delimiter}b`] }, cwd, {
        baseEnv: {},
      }),
    ).toThrow(/path-list delimiter/);
  });

  it("drops {cwd} entries for scratch probes while keeping literal entries", () => {
    const probeCwd = "/scratch/probe";
    expect(
      acpxChildEnv(
        { TURN_ONLY: "{cwd}/turn", KEEP: "1" },
        { [LIST_VAR]: ["{cwd}/plugin", "/fixed"] },
        probeCwd,
        { probe: true, baseEnv: { [LIST_VAR]: "/inherited" } },
      ),
    ).toEqual({
      KEEP: "1",
      [LIST_VAR]: ["/inherited", "/fixed"].join(path.delimiter),
    });
  });

  it("validates envAppend shapes before pre-flight", () => {
    expect(acpxOptionProblems({ envAppend: { X: "not-array" } })).toEqual([
      {
        key: "envAppend",
        message:
          'Invalid "envAppend" option: expected string-to-string-array object, got object with non-string-array values',
      },
    ]);
    expect(acpxOptionProblems({ envAppend: { X: ["ok", 1] } })).toHaveLength(1);
    expect(acpxOptionProblems({ envAppend: { X: ["ok"] } })).toEqual([]);
  });

  it("expands per child cwd, preserving inherited lists across turns and compaction", async () => {
    const cwdA = makeTmp("acpx-env-a-");
    const cwdB = makeTmp("acpx-env-b-");
    const envFile = path.join(cwdA, "env.json");
    const stub = createAcpxStub({ envFile, usage: AGENT_USAGE });
    const harness = new AcpxHarness({
      retention: "short",
      id: "agent-a",
      binary: stub.binary,
      sessionDir: path.dirname(stub.binary),
      acpx: {
        agent: "agent-a",
        compact: true,
        usage: { cache: true, command: "/session" },
      },
      options: { envAppend: { [LIST_VAR]: ["{cwd}/.tools/plugin"] } },
    });
    const saved = process.env[LIST_VAR];
    process.env[LIST_VAR] = "/inherited/session-plugins";
    const childEnv = (): Record<string, string> =>
      JSON.parse(fs.readFileSync(envFile, "utf8")) as Record<string, string>;
    const expected = (cwd: string): string =>
      ["/inherited/session-plugins", `${path.resolve(cwd)}/.tools/plugin`].join(
        path.delimiter,
      );
    try {
      const first = await harness.turn(request(cwdA, "first"));
      expect(first.stop).toEqual({ kind: "done" });
      expect(childEnv()[LIST_VAR]).toBe(expected(cwdA));

      const second = await harness.turn(request(cwdB, "second"));
      expect(second.stop).toEqual({ kind: "done" });
      expect(childEnv()[LIST_VAR]).toBe(expected(cwdB));

      const compacted = await harness.compact(second.session!);
      expect(compacted.session.compacted).toBe(true);
      expect(childEnv()[LIST_VAR]).toBe(expected(cwdB));
    } finally {
      if (saved === undefined) delete process.env[LIST_VAR];
      else process.env[LIST_VAR] = saved;
      stub.cleanup();
      fs.rmSync(cwdA, { recursive: true, force: true });
      fs.rmSync(cwdB, { recursive: true, force: true });
    }
  });

  it("expands templates when a reconnected harness resumes a persisted session", async () => {
    const cwd = makeTmp("acpx-env-reconnect-");
    const envFile = path.join(cwd, "env.json");
    const stub = createAcpxStub({ envFile, usage: AGENT_USAGE });
    const makeHarness = (): AcpxHarness =>
      new AcpxHarness({
        retention: "short",
        id: "agent-a",
        binary: stub.binary,
        sessionDir: path.dirname(stub.binary),
        acpx: {
          agent: "agent-a",
          compact: true,
          usage: { cache: true, command: "/session" },
        },
        options: { envAppend: { [LIST_VAR]: ["{cwd}/.tools/plugin"] } },
      });
    const saved = process.env[LIST_VAR];
    process.env[LIST_VAR] = "/inherited/session-plugins";
    const childEnv = (): Record<string, string> =>
      JSON.parse(fs.readFileSync(envFile, "utf8")) as Record<string, string>;
    const expected = [
      "/inherited/session-plugins",
      `${path.resolve(cwd)}/.tools/plugin`,
    ].join(path.delimiter);
    try {
      const first = await makeHarness().turn(request(cwd, "first"));
      expect(first.stop).toEqual({ kind: "done" });
      expect(childEnv()[LIST_VAR]).toBe(expected);
      const session = first.session;
      if (!session) throw new Error("expected a persisted session");

      const reconnected = makeHarness();
      const again = await reconnected.turn(request(cwd, "again", { session }));
      expect(again.stop).toEqual({ kind: "done" });
      expect(childEnv()[LIST_VAR]).toBe(expected);
    } finally {
      if (saved === undefined) delete process.env[LIST_VAR];
      else process.env[LIST_VAR] = saved;
      stub.cleanup();
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});
