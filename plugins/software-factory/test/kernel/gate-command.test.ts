import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { hostOs } from "../../src/core/os/index.js";
import { runProcess } from "../../src/core/proc.js";
import { runGateCommand } from "../../src/kernel/gate-command.js";
import { isInfraCheck, runDeclaredGate } from "../../src/kernel/gates.js";
import { waitDead } from "../helpers/process.js";
import { makeTmp, removeTree } from "../helpers/tmp.js";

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

/**
 * A shell command that backgrounds a holder process in `dir`, waits until the
 * holder has written its own pid to `holder.pid`, proves the holder is alive,
 * then exits with `exitCode` — leaving the holder behind unless the caller
 * walks the process seam.
 */
function holderCommand(exitCode: number): string {
  // Relative `holder.pid`: the holder and shell both run in the gate cwd; an
  // absolute Windows path in `[ -f ... ]` never matches under MSYS, and
  // backslashes are stripped from native-child argv.
  const script = `require("node:fs").writeFileSync("holder.pid", String(process.pid)); setTimeout(() => {}, 60000)`;
  return [
    `${shQuote(process.execPath)} -e ${shQuote(script)} >/dev/null 2>&1 & holder=$!`,
    `for _ in $(seq 1 100); do [ -f holder.pid ] && break; sleep 0.1; done`,
    `[ -f holder.pid ] || exit 99`,
    `kill -0 "$holder" || exit 99`,
    `exit ${exitCode}`,
  ].join("; ");
}

/** The holder's pid, read from the pid file the holder itself wrote in `dir`. */
function holderPid(dir: string): number {
  const pid = Number(fs.readFileSync(path.join(dir, "holder.pid"), "utf8"));
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error(`the holder wrote no usable pid in ${dir}`);
  }
  return pid;
}

/** Whether `pid` is still alive, per the host OS seam. */
async function processAlive(pid: number): Promise<boolean> {
  return hostOs().isProcessAlive(pid);
}

/** A process start token, as reported by the host OS seam. */
type StartToken = string | undefined;

/**
 * Kill the holder `pid` only if it is still the process `token` identifies.
 * No-op when `pid` is undefined, dead, or this process; when no token was
 * recorded, capture a fresh one and throw if the live process's start time is
 * still unreported; skip on token mismatch (the pid was reused). Otherwise
 * send a verified `SIGKILL` and throw if `waitDead` does not confirm death.
 */
async function removeHolder(
  pid: number | undefined,
  token?: StartToken,
): Promise<void> {
  if (pid === undefined || pid === process.pid) {
    return;
  }
  if (!(await processAlive(pid))) {
    return;
  }
  let expected = token;
  if (expected === undefined) {
    expected = await hostOs().processStartTime(pid);
    if (expected === undefined) {
      throw new Error(
        `cannot identify live holder ${pid}: no start time reported`,
      );
    }
  } else {
    const current = await hostOs().processStartTime(pid);
    if (current !== expected) {
      // The pid now belongs to a different process; leave it alone.
      return;
    }
  }
  process.kill(pid, "SIGKILL");
  const remaining = await waitDead([pid], 10_000);
  if (remaining.length > 0) {
    throw new Error(`holder ${pid} survived a verified SIGKILL`);
  }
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

describe.skipIf(process.platform !== "win32")(
  "a gate shell that exits leaving a background holder",
  () => {
    it("reaps the holder when the gate shell exits 0", async () => {
      const root = makeTmp("gate-holder-ok-");
      let pid: number | undefined;
      let token: StartToken | undefined;
      try {
        const run = await runGateCommand(
          root,
          scratchGate,
          holderCommand(0),
          undefined,
          undefined,
          healthy,
        );
        pid = holderPid(root);
        token = await hostOs().processStartTime(pid);
        expect(run.result.code).toBe(0);
        expect(await processAlive(pid)).toBe(false);
      } finally {
        await removeHolder(pid, token);
        removeTree(root);
      }
    }, 60_000);

    it("reaps the holder when the gate shell exits 3, and the next gate still passes", async () => {
      const root = makeTmp("gate-holder-fail-");
      let pid: number | undefined;
      let token: StartToken | undefined;
      try {
        const run = await runGateCommand(
          root,
          scratchGate,
          holderCommand(3),
          undefined,
          undefined,
          healthy,
        );
        pid = holderPid(root);
        token = await hostOs().processStartTime(pid);
        expect(run.result.code).toBe(3);
        expect(await processAlive(pid)).toBe(false);

        const next = await runGateCommand(
          root,
          scratchGate,
          "true",
          undefined,
          undefined,
          healthy,
        );
        expect(next.result.code).toBe(0);
      } finally {
        await removeHolder(pid, token);
        removeTree(root);
      }
    }, 60_000);

    it("control: bare runProcess without the seam walk leaves the holder alive", async () => {
      const root = makeTmp("gate-holder-control-");
      let pid: number | undefined;
      let token: StartToken | undefined;
      try {
        const command = holderCommand(0);
        const result = await runProcess({ cmd: command, cwd: root });
        expect(result.code).toBe(0);

        // The pid is the holder's own, from its pid file, verified alive.
        pid = holderPid(root);
        token = await hostOs().processStartTime(pid);
        if (token === undefined) {
          throw new Error(
            `live holder ${pid} has no recorded start token; cannot verify its identity`,
          );
        }
        expect(await processAlive(pid)).toBe(true);

        await removeHolder(pid, token);
        expect(await processAlive(pid)).toBe(false);

        const next = await runGateCommand(
          root,
          scratchGate,
          "true",
          undefined,
          undefined,
          healthy,
        );
        expect(next.result.code).toBe(0);
      } finally {
        await removeHolder(pid, token);
        removeTree(root);
      }
    }, 60_000);
  },
);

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
