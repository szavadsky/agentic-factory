import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { packageRoot } from "../../src/core/package-root.js";
import { resolveRawAgentArgv } from "../../src/harness/acpx/command.js";
import { AcpxHarness } from "../../src/harness/acpx/harness.js";
import {
  acpxChildEnv,
  acpxOptionProblems,
  appendEnvPath,
  expandAcpxEnv,
} from "../../src/harness/acpx/options.js";
import {
  acpxHomesDir,
  rawAgentHomeKey,
} from "../../src/harness/acpx/raw-route.js";
import { makeTmp } from "../helpers/tmp.js";
import { request } from "./acpx-request.js";
import { createAcpxStub } from "./acpx-stub.js";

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
        kind: "shape",
        message:
          'Invalid "envAppend" option: expected string-to-string-array object, got object with non-string-array values',
      },
    ]);
    expect(acpxOptionProblems({ envAppend: { X: ["ok", 1] } })).toHaveLength(1);
    expect(acpxOptionProblems({ envAppend: { X: ["ok"] } })).toEqual([]);
    expect(acpxOptionProblems({ bogus: "1" })).toEqual([
      expect.objectContaining({ kind: "unknown" }),
    ]);
  });

  it("folds differently cased env names case-insensitively on Windows semantics", () => {
    const cwd = makeTmp("acpx-env-fold-");
    try {
      const added = `${path.resolve(cwd)}/.tools/plugin`;
      const lower = LIST_VAR.toLowerCase();
      expect(
        acpxChildEnv(undefined, { [LIST_VAR]: ["{cwd}/.tools/plugin"] }, cwd, {
          baseEnv: { [lower]: "/inherited/plugins" },
          caseInsensitive: true,
        }),
      ).toEqual({
        [lower]: undefined,
        [LIST_VAR]: ["/inherited/plugins", added].join(path.delimiter),
      });
      expect(
        acpxChildEnv(
          { [LIST_VAR]: "/configured/plugins" },
          { [LIST_VAR]: ["{cwd}/.tools/plugin"] },
          cwd,
          {
            baseEnv: { [lower]: "/inherited/plugins" },
            caseInsensitive: true,
          },
        ),
      ).toEqual({
        [lower]: undefined,
        [LIST_VAR]: ["/configured/plugins", added].join(path.delimiter),
      });
      expect(
        acpxChildEnv(
          { [lower]: "/configured/plugins" },
          { [LIST_VAR]: ["/added"] },
          cwd,
          {
            baseEnv: { [lower]: "/inherited/plugins" },
            caseInsensitive: true,
          },
        ),
      ).toEqual({
        [lower]: ["/configured/plugins", "/added"].join(path.delimiter),
      });
      expect(
        acpxChildEnv(undefined, { [LIST_VAR]: ["/added"] }, cwd, {
          baseEnv: { [lower]: "/inherited/plugins" },
          caseInsensitive: false,
        }),
      ).toEqual({ [LIST_VAR]: "/added" });
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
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

  it.skipIf(process.platform !== "win32")(
    "emits one effective entry for differently cased inherited, explicit and appended Windows env keys",
    async () => {
      const cwd = makeTmp("acpx-env-win-case-");
      const envFile = path.join(cwd, "env.json");
      const stub = createAcpxStub({ envFile });
      const lower = LIST_VAR.toLowerCase();
      const harness = new AcpxHarness({
        retention: "short",
        id: "agent-a",
        binary: stub.binary,
        sessionDir: path.dirname(stub.binary),
        acpx: { agent: "agent-a", compact: true },
        options: {
          env: { [LIST_VAR]: "/configured/plugins" },
          envAppend: { [LIST_VAR]: ["{cwd}/.tools/plugin"] },
        },
      });
      const saved = process.env[LIST_VAR];
      const savedLower = process.env[lower];
      delete process.env[LIST_VAR];
      delete process.env[lower];
      process.env[lower] = "/inherited/plugins";
      try {
        const first = await harness.turn(request(cwd, "first"));
        expect(first.stop).toEqual({ kind: "done" });
        const childEnv = JSON.parse(fs.readFileSync(envFile, "utf8")) as Record<
          string,
          string
        >;
        const matching = Object.entries(childEnv).filter(
          ([key]) => key.toLowerCase() === lower,
        );
        expect(matching).toHaveLength(1);
        expect(matching[0]).toEqual([
          LIST_VAR,
          ["/configured/plugins", `${path.resolve(cwd)}/.tools/plugin`].join(
            path.delimiter,
          ),
        ]);
        const appendOnly = new AcpxHarness({
          retention: "short",
          id: "agent-a",
          binary: stub.binary,
          sessionDir: path.dirname(stub.binary),
          acpx: { agent: "agent-a", compact: true },
          options: { envAppend: { [LIST_VAR]: ["{cwd}/.tools/plugin"] } },
        });
        const second = await appendOnly.turn(request(cwd, "second"));
        expect(second.stop).toEqual({ kind: "done" });
        const secondEnv = JSON.parse(
          fs.readFileSync(envFile, "utf8"),
        ) as Record<string, string>;
        const secondMatching = Object.entries(secondEnv).filter(
          ([key]) => key.toLowerCase() === lower,
        );
        expect(secondMatching).toHaveLength(1);
        expect(secondMatching[0]).toEqual([
          LIST_VAR,
          ["/inherited/plugins", `${path.resolve(cwd)}/.tools/plugin`].join(
            path.delimiter,
          ),
        ]);
      } finally {
        if (saved === undefined) delete process.env[LIST_VAR];
        else process.env[LIST_VAR] = saved;
        if (savedLower === undefined) delete process.env[lower];
        else process.env[lower] = savedLower;
        stub.cleanup();
        fs.rmSync(cwd, { recursive: true, force: true });
      }
    },
  );

  it("appendEnvPath appends to PATH deduped and passes through without a dir", () => {
    expect(appendEnvPath(undefined, "/plugin/bin")).toEqual({
      PATH: ["/plugin/bin"],
    });
    expect(appendEnvPath({ PATH: ["/a"] }, "/plugin/bin")).toEqual({
      PATH: ["/a", "/plugin/bin"],
    });
    expect(
      appendEnvPath({ PATH: ["/a", "/plugin/bin"] }, "/plugin/bin"),
    ).toEqual({ PATH: ["/a", "/plugin/bin"] });
    const existing = { PATH: ["/a"] };
    expect(appendEnvPath(existing, undefined)).toBe(existing);
  });

  it("puts the plugin bin dir on the child PATH", async () => {
    const cwd = makeTmp("acpx-env-path-");
    const envFile = path.join(cwd, "env.json");
    const stub = createAcpxStub({ envFile });
    const harness = new AcpxHarness({
      retention: "short",
      id: "agent-a",
      binary: stub.binary,
      sessionDir: path.dirname(stub.binary),
      acpx: { agent: "agent-a", compact: true },
    });
    try {
      const first = await harness.turn(request(cwd, "first"));
      expect(first.stop).toEqual({ kind: "done" });
      const binDir = path.join(packageRoot, "node_modules", ".bin");
      if (fs.existsSync(binDir)) {
        const childEnv = JSON.parse(fs.readFileSync(envFile, "utf8")) as Record<
          string,
          string
        >;
        const pathValue = Object.entries(childEnv).find(
          ([key]) => key.toLowerCase() === "path",
        )?.[1];
        expect(pathValue?.split(path.delimiter)).toContain(binDir);
      }
    } finally {
      stub.cleanup();
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe.skipIf(process.platform !== "win32")(
  "acpx configured USERPROFILE",
  () => {
    it("expands {cwd} in configured USERPROFILE for a turn and drops it for a probe", async () => {
      const root = makeTmp("acpx-env-profile-");
      const cwd = path.join(root, "work");
      const userDir = path.join(cwd, ".acpx");
      fs.mkdirSync(userDir, { recursive: true });
      fs.writeFileSync(
        path.join(userDir, "config.json"),
        JSON.stringify({ auth: { token: "from-cwd" } }),
        "utf8",
      );
      const envFile = path.join(cwd, "env.json");
      const stub = createAcpxStub({ envFile, usage: AGENT_USAGE });
      const acpx = {
        agent: "agent-a acp",
        raw: true,
        compact: true,
        usage: { cache: true, command: "/session" },
      };
      const harness = new AcpxHarness({
        retention: "short",
        id: "agent-a",
        binary: stub.binary,
        sessionDir: path.dirname(stub.binary),
        acpx,
        options: { env: { USERPROFILE: "{cwd}" } },
      });
      const osHome = os.homedir();
      const homesRoot = acpxHomesDir(osHome);
      const homes: string[] = [];
      try {
        const turned = await harness.turn(request(cwd, "Say [[text:PONG]]"));
        expect(turned.stop).toEqual({ kind: "done" });
        const childEnv = JSON.parse(fs.readFileSync(envFile, "utf8")) as Record<
          string,
          string
        >;
        const turnHome = childEnv.USERPROFILE ?? "";
        expect(turnHome.startsWith(homesRoot)).toBe(true);
        expect(turnHome.startsWith(path.resolve(cwd))).toBe(false);
        homes.push(turnHome);
        const turnConfig = JSON.parse(
          fs.readFileSync(path.join(turnHome, ".acpx", "config.json"), "utf8"),
        ) as { auth?: unknown };
        expect(turnConfig.auth).toEqual({ token: "from-cwd" });

        await harness.probe({ id: "fake-host/lamp-mini-free" });
        const probeHome = path.join(
          homesRoot,
          rawAgentHomeKey(resolveRawAgentArgv(acpx), osHome),
        );
        expect(fs.existsSync(probeHome)).toBe(true);
        homes.push(probeHome);
        const probeConfig = JSON.parse(
          fs.readFileSync(path.join(probeHome, ".acpx", "config.json"), "utf8"),
        ) as { agents?: Record<string, { argv: string[] }> };
        const entries = Object.entries(probeConfig.agents ?? {}).filter(
          ([name]) => name.startsWith("factory-raw-"),
        );
        expect(entries).toHaveLength(1);
        expect(entries[0]?.[1].argv[3]).toBe(osHome);
      } finally {
        stub.cleanup();
        for (const home of homes) {
          fs.rmSync(home, { recursive: true, force: true });
        }
      }
    });
  },
);
