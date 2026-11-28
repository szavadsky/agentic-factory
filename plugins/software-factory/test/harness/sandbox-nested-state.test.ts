import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import stateDirsTable from "../../config/acpx-state-dirs.json";
import type { RouteSpec, ScenarioResult } from "./nested-state-scenario.js";

const BWRAP = Bun.which("bwrap");
const SCENARIO = path.join(import.meta.dir, "nested-state-scenario.ts");

/**
 * Runs the scenario in a child whose HOME is a scratch dir, so the static
 * state table expands into it instead of touching the operator's directories;
 * TMPDIR is a scratch root outside that home, so the home is read-only unless
 * the table admits the dir.
 */
function runScenario(root: string, specs: RouteSpec[]): ScenarioResult {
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
  if (child.exitCode !== 0) {
    throw new Error(
      `nested-state scenario failed (${child.exitCode}):\n${child.stderr.toString()}\n${child.stdout.toString()}`,
    );
  }
  return JSON.parse(fs.readFileSync(resultPath, "utf8")) as ScenarioResult;
}

describe("acpx nested agent state dirs", () => {
  it.skipIf(!BWRAP)(
    "admits the table state dir for positional and raw routes, shares TMPDIR, and adds no bind for an unlisted agent",
    async () => {
      const root = fs.mkdtempSync(
        path.join(os.tmpdir(), "sandbox-nested-state-"),
      );
      try {
        const [key, tableDirs] = Object.entries(stateDirsTable)[0]!;
        const specs: RouteSpec[] = [
          {
            label: "positional",
            agent: key,
            raw: false,
            stateDirs: tableDirs,
          },
          {
            label: "raw",
            agent: `${path.join(root, "bin", key)} --acp`,
            raw: true,
            stateDirs: tableDirs,
          },
          {
            label: "unlisted",
            agent: "mystery-agent",
            raw: false,
            stateDirs: ["~/.mystery-agent"],
          },
        ];
        const result = runScenario(root, specs);
        const turns = new Map(result.turns.map((turn) => [turn.label, turn]));

        for (const label of ["positional", "raw"]) {
          const turn = turns.get(label)!;
          expect(turn.stop).toEqual({ kind: "done" });
          expect(turn.report.state.map((write) => write.result)).toEqual(
            tableDirs.map(() => "ok"),
          );
          for (const write of turn.report.state) {
            expect(
              fs.existsSync(path.join(write.dir, "nested-state.txt")),
            ).toBe(true);
          }
          expect(turn.report.tmp).toBe("ok");
          expect(fs.existsSync(path.join(turn.tmpDir, "nested-tmp.txt"))).toBe(
            true,
          );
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
        expect(
          fs.existsSync(path.join(unlisted.tmpDir, "nested-tmp.txt")),
        ).toBe(true);
        expect(unlisted.report.outside).toBe("EROFS");

        // The auth probe's throwaway cwd is parent-created under TMPDIR and
        // must be the same writable dir inside the sandbox.
        expect(result.auth.ok).toBe(true);
        expect(result.auth.report.cwdWrite).toBe("ok");
        expect(
          result.auth.report.state.every((write) => write.result === "ok"),
        ).toBe(true);
        expect(result.auth.report.outside).toBe("EROFS");
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
