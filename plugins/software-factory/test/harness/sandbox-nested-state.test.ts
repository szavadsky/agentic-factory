import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeTmp } from "../helpers/tmp.js";
import type { RouteSpec, ScenarioResult } from "./nested-state-scenario.js";
import { acpxTurnSandbox } from "../../src/harness/acpx/sandbox.js";
import type { AcpxRuntime } from "../../src/harness/acpx/turn/types.js";

const BWRAP = Bun.which("bwrap");
const SCENARIO = path.join(import.meta.dir, "nested-state-scenario.ts");

/**
 * Runs the scenario in a child whose HOME is a scratch dir, so the harness
 * entry's stateDirs expand into it instead of touching the operator's
 * directories; TMPDIR is a scratch root outside that home, so the home is
 * read-only unless the entry's stateDirs admit the dir.
 */
function spawnScenario(root: string, specs: RouteSpec[]) {
  const home = path.join(root, "home");
  const tmpRoot = path.join(root, "tmp");
  fs.mkdirSync(tmpRoot, { recursive: true });
  const specsPath = path.join(root, "specs.json");
  const resultPath = path.join(root, "result.json");
  fs.writeFileSync(specsPath, JSON.stringify(specs));
  const env = {
    ...process.env,
    HOME: home,
    TMPDIR: tmpRoot,
    TMP: tmpRoot,
    TEMP: tmpRoot,
  };
  const child = Bun.spawnSync(
    [process.execPath, SCENARIO, root, specsPath, resultPath],
    { env, stdout: "pipe", stderr: "pipe" },
  );
  return { child, tmpRoot, resultPath };
}

function runScenario(root: string, specs: RouteSpec[]): ScenarioResult {
  const { child, tmpRoot, resultPath } = spawnScenario(root, specs);
  if (child.exitCode !== 0) {
    throw new Error(
      `nested-state scenario failed (${child.exitCode}):\n${child.stderr.toString()}\n${child.stdout.toString()}`,
    );
  }
  // The scenario removes the tmp dirs it created, so TMPDIR is left empty.
  expect(fs.readdirSync(tmpRoot)).toEqual([]);
  return JSON.parse(fs.readFileSync(resultPath, "utf8")) as ScenarioResult;
}

describe("acpx nested agent state dirs", () => {
  it.skipIf(process.platform !== "linux")(
    "binds configured state dirs in the turn sandbox profile without spawning bwrap",
    () => {
      const root = makeTmp("sandbox-nested-state-profile-");
      try {
        const stateDir = path.join(root, "agent-state");
        const cwd = path.join(root, "cwd");
        fs.mkdirSync(cwd, { recursive: true });
        const runtime = {
          command: { binary: "acpx", prefix: [] },
          sandbox: { binary: "bwrap", args: [] },
          sessionDir: path.join(root, "session"),
        } as unknown as AcpxRuntime;
        const profile = acpxTurnSandbox(
          runtime,
          { agent: "agent-a", stateDirs: [stateDir] },
          cwd,
        );
        expect(profile?.binary).toBe("bwrap");
        const binds = new Set<string>();
        const args = profile?.args ?? [];
        for (let i = 0; i < args.length; i++) {
          if (args[i] === "--bind" && i + 1 < args.length) {
            binds.add(args[i + 1]!);
          }
        }
        expect(binds.has(path.resolve(stateDir))).toBe(true);
        expect(binds.has(path.join(os.homedir(), ".acpx"))).toBe(true);
        expect(fs.existsSync(stateDir)).toBe(true);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform !== "linux")(
    "lets an adapter that is not installed write Bun's cache, and no other agent",
    () => {
      const root = makeTmp("sandbox-on-demand-");
      const cache = path.join(root, "bun-cache");
      const before = process.env.BUN_INSTALL_CACHE_DIR;
      process.env.BUN_INSTALL_CACHE_DIR = cache;
      try {
        const runtime = {
          command: { binary: "acpx", prefix: [] },
          sandbox: { binary: "bwrap", args: [] },
          sessionDir: path.join(root, "session"),
        } as unknown as AcpxRuntime;
        const bindsCache = (packages: Record<string, string>) =>
          acpxTurnSandbox(
            runtime,
            { agent: "tool-not-installed acp", raw: true, packages },
            root,
          )?.args.includes(cache);
        expect(bindsCache({ "tool-not-installed": "@scope/tool" })).toBe(true);
        expect(bindsCache({})).toBe(false);
      } finally {
        if (before === undefined) delete process.env.BUN_INSTALL_CACHE_DIR;
        else process.env.BUN_INSTALL_CACHE_DIR = before;
      }
    },
  );

  it.skipIf(!BWRAP)(
    "admits the configured state dirs for positional and raw routes, shares TMPDIR, and adds no bind for an unlisted agent",
    async () => {
      const root = makeTmp("sandbox-nested-state-");
      try {
        const stateDirs = ["~/.fake-agent", "~/.config/fake-agent"];
        const specs: RouteSpec[] = [
          {
            label: "positional",
            agent: "fake-agent",
            raw: false,
            stateDirs,
          },
          {
            label: "raw",
            agent: `${path.join(root, "bin", "fake-agent")} --acp`,
            raw: true,
            stateDirs,
          },
          {
            label: "unlisted",
            agent: "mystery-agent",
            raw: false,
            stateDirs: ["~/.mystery-agent"],
            configStateDirs: [],
          },
        ];
        const result = runScenario(root, specs);
        const turns = new Map(result.turns.map((turn) => [turn.label, turn]));

        for (const label of ["positional", "raw"]) {
          const turn = turns.get(label)!;
          expect(turn.stop).toEqual({ kind: "done" });
          expect(turn.report.state.map((write) => write.result)).toEqual(
            stateDirs.map(() => "ok"),
          );
          for (const write of turn.report.state) {
            expect(
              fs.existsSync(path.join(write.dir, "nested-state.txt")),
            ).toBe(true);
          }
          expect(turn.report.tmp).toBe("ok");
          expect(turn.tmpWritten).toBe(true);
          expect(turn.report.cwdWrite).toBe("ok");
          // The unbound write fails: the nested agent really runs inside bwrap.
          expect(turn.report.outside).toBe("EROFS");
        }

        const unlisted = turns.get("unlisted")!;
        expect(unlisted.stop).toEqual({ kind: "done" });
        expect(unlisted.report.state).toHaveLength(1);
        expect(unlisted.report.state[0]!.result).toBe("EROFS");
        expect(
          fs.existsSync(path.join(unlisted.report.home, ".mystery-agent")),
        ).toBe(false);
        expect(unlisted.report.tmp).toBe("ok");
        expect(unlisted.tmpWritten).toBe(true);
        expect(unlisted.report.outside).toBe("EROFS");

        // The auth probe creates its session and sends no live prompt.
        expect(result.auth.ok).toBe(true);
        expect(result.auth.sessioned).toBe(true);
        expect(result.auth.prompted).toBe(false);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!BWRAP)(
    "removes its tmp dirs when a route's nested agent writes no report",
    () => {
      const root = makeTmp("sandbox-nested-state-fail-");
      try {
        const silent = path.join(root, "bin", "silent-agent");
        fs.mkdirSync(path.dirname(silent), { recursive: true });
        fs.writeFileSync(silent, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        const { child, tmpRoot } = spawnScenario(root, [
          {
            label: "silent",
            agent: "silent-agent",
            raw: false,
            stateDirs: [],
          },
        ]);
        expect(child.exitCode).not.toBe(0);
        expect(child.stderr.toString()).toContain("wrote no report");
        expect(fs.readdirSync(tmpRoot)).toEqual([]);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
