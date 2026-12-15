import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { hostOs } from "../../src/core/os/index.js";
import { runGateCommand } from "../../src/kernel/gate-command.js";
import { isInfraCheck, runDeclaredGate } from "../../src/kernel/gates.js";
import { makeTmp } from "../helpers/tmp.js";

/** A gate scratch declaration; the test runs its command in each root. */
const scratchGate = {
  id: "scratch",
  command: "true",
  env: { TMPDIR: ".cache/gate" },
};

const healthy = { shellScratchProblems: () => [] };

/** Single-quote `value` for `sh`, keeping spaces and backslashes literal. */
function shQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * A shell that prints the directory `mktemp -d` chose, then the directory a
 * native Bun child chose through `os.tmpdir()`: one root's shell and native
 * scratch, both derived from that root's exported TMPDIR. Bare `mktemp -d`
 * honors TMPDIR on GNU but creates in the cwd on BSD/macOS, so the template
 * names $TMPDIR explicitly.
 */
const SCRATCH_CMD = [
  'shell=$(mktemp -d "${TMPDIR:-/tmp}/shell-XXXXXXXXXX")',
  'printf "shell=%s\\n" "$shell"',
  `${shQuote(process.execPath)} -e 'const fs = require("node:fs"); const os = require("node:os"); const path = require("node:path"); console.log("native=" + fs.mkdtempSync(path.join(os.tmpdir(), "native-")))'`,
].join("; ");

/** One run's shell and native scratch paths, read from its stdout. */
function scratchPaths(stdout: string): { shell: string; native: string } {
  const shell = /^shell=(.+)$/m.exec(stdout)?.[1];
  const native = /^native=(.+)$/m.exec(stdout)?.[1];
  if (shell === undefined || native === undefined) {
    throw new Error(`the probe printed no scratch paths:\n${stdout}`);
  }
  return { shell, native };
}

describe("runGateCommand scratch preflight", () => {
  it("refuses a reported shell-scratch fault without running the command or creating its env dirs", async () => {
    const root = makeTmp("gate-command-refuse-");
    const message =
      "Git shell /tmp resolves to C:\\sibling\\.cache\\gate, inside the checkout C:\\sibling; operator: restore Git for Windows /tmp to C:\\Users\\op\\Temp and re-run";

    const run = await runGateCommand(
      root,
      scratchGate,
      "printf ran > marker.txt",
      undefined,
      undefined,
      { shellScratchProblems: () => [message] },
    );

    expect(run.result.code).toBe(126);
    expect(run.result.stderr).toBe(message);
    expect(run.roots).toEqual([root, path.join(root, ".cache", "gate")]);
    expect(fs.existsSync(path.join(root, "marker.txt"))).toBe(false);
    expect(fs.existsSync(path.join(root, ".cache", "gate"))).toBe(false);
  });

  it("runs the command when the shell scratch is usable", async () => {
    const root = makeTmp("gate-command-usable-");

    const run = await runGateCommand(
      root,
      scratchGate,
      "printf ran > marker.txt",
      undefined,
      undefined,
      healthy,
    );

    expect(run.result.code).toBe(0);
    expect(run.roots).toEqual([root, path.join(root, ".cache", "gate")]);
    expect(fs.readFileSync(path.join(root, "marker.txt"), "utf8")).toBe("ran");
  });

  it("keeps two simultaneous roots' shell and native scratch separate without adding stderr", async () => {
    const roots = [makeTmp("gate-scratch-a-"), makeTmp("gate-scratch-b-")];
    const gates = roots.map((root) => path.join(root, ".cache", "gate"));
    const runs = await Promise.all(
      roots.map((root) =>
        runGateCommand(
          root,
          scratchGate,
          SCRATCH_CMD,
          undefined,
          undefined,
          healthy,
        ),
      ),
    );
    for (const [index, run] of runs.entries()) {
      const ownGate = gates[index]!;
      expect(run.result.code).toBe(0);
      const paths = scratchPaths(run.result.stdout);
      // Shell `mktemp` names the dir in the shell's own path form; the native
      // child prints the host form. Both must land under this root's scratch.
      expect(path.dirname(paths.native)).toBe(ownGate);
      expect(
        fs.existsSync(path.join(ownGate, path.basename(paths.shell))),
      ).toBe(true);
      const otherGate = gates[index === 0 ? 1 : 0]!;
      expect(
        fs.existsSync(path.join(otherGate, path.basename(paths.shell))),
      ).toBe(false);
      // A healthy preflight reports nothing. The host may still print its own
      // Git-sh missing-/tmp warning (the tracked Windows red, gone once the
      // mount is restored); the gate wrapper must add no other line.
      expect(
        run.result.stderr
          .split(/\r?\n/)
          .filter(
            (line) => line !== "" && !line.includes("could not find /tmp"),
          ),
      ).toEqual([]);
    }
    expect(gates[0]).not.toBe(gates[1]);
    // The host's own temp is never where gate scratch lands while TMPDIR is exported.
    expect(scratchPaths(runs[0]!.result.stdout).native).not.toBe(
      hostOs().nativeTempRoot(),
    );
  }, 30_000);
});

describe("a gate refused by the shell-scratch preflight", () => {
  it("records the preflight target and remedy as infra without running the command", async () => {
    const root = makeTmp("gate-scratch-");
    const message =
      "Git shell /tmp resolves to C:\\sibling\\.cache\\gate, which is missing; operator: restore Git for Windows /tmp (usertemp) to C:\\Users\\op\\Temp and re-run";
    try {
      const gate = { id: "scratch", command: "printf ran > marker.txt" };
      const { check: run } = await runDeclaredGate(
        root,
        gate,
        undefined,
        undefined,
        undefined,
        { shellScratchProblems: () => [message] },
      );

      expect(run.ok).toBe(false);
      expect(run.summary).toBe("exit 126");
      expect(isInfraCheck(run)).toBe(true);
      expect(run.details).toMatchObject({ kind: "infra", cause: message });
      expect(run.output).toContain(
        "Git shell /tmp resolves to C:\\sibling\\.cache\\gate, which is missing; operator: restore Git for Windows /tmp (usertemp) to C:\\Users\\op\\Temp and re-run",
      );

      expect(fs.existsSync(path.join(root, "marker.txt"))).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
