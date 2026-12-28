import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runProcess } from "../../src/core/proc.js";
import { linuxOs } from "../../src/core/os/linux.js";
import type { SandboxCommand } from "../../src/core/os/index.js";
import { makeTmp } from "../helpers/tmp.js";
import { shellQuote } from "../../src/core/shell-quote.js";

/** The linux driver for pure profile building; `turnSandbox` touches no primitive. */
const SANDBOX_OS = linuxOs({
  signal: () => {},
  readText: () => "",
  readLink: () => "",
  listDir: () => [],
  setPriority: () => {},
  exec: () => "",
});

const BWRAP = Bun.which("bwrap");

/** Base bwrap profile read-only at `/` with no writable binds yet. */
function bwrapBase(): SandboxCommand {
  if (!BWRAP) throw new Error("bwrap is not installed");
  return {
    binary: BWRAP,
    args: [
      "--ro-bind",
      "/",
      "/",
      "--dev",
      "/dev",
      "--proc",
      "/proc",
      "--unshare-all",
      "--share-net",
      "--die-with-parent",
    ],
  };
}

/** Extracts the source path of each mount flag, in argument order. */
function mountSources(args: readonly string[], flag: string): string[] {
  const sources: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === flag && args[i + 1] !== undefined)
      sources.push(args[i + 1]!);
  }
  return sources;
}

describe("turnSandbox profile builder", () => {
  it("masks the records root and keeps the turn's own record dir writable", () => {
    const root = makeTmp("turn-sandbox-");
    try {
      const recordsRoot = path.join(root, "records");
      const outcomeDir = path.join(recordsRoot, "demo", "00001-i1-task");
      const cwd = path.join(root, "wt");
      const sessionDir = path.join(root, "sessions");
      const addDir = path.join(root, "goal");
      const built = SANDBOX_OS.turnSandbox(
        { binary: "/usr/bin/bwrap", args: ["--ro-bind", "/", "/"] },
        {
          cwd,
          outcomeDir,
          sessionDir,
          extraRw: [addDir, cwd, "", "  ", "~/.worker"],
          records: { root: recordsRoot, grant: false },
        },
      );
      expect(built.binary).toBe("/usr/bin/bwrap");
      expect(built.args.slice(0, 3)).toEqual(["--ro-bind", "/", "/"]);
      const bound = mountSources(built.args, "--bind");
      expect(bound).toEqual(
        expect.arrayContaining([
          cwd,
          sessionDir,
          addDir,
          path.join(os.homedir(), ".worker"),
          outcomeDir,
        ]),
      );
      // The outcome dir is the one bind after the mask, so it stays writable.
      expect(bound.at(-1)).toBe(outcomeDir);
      expect(bound.filter((dir) => dir === cwd)).toHaveLength(1);
      expect(bound).not.toContain("");
      expect(bound).not.toContain(recordsRoot);
      expect(mountSources(built.args, "--tmpfs")).toEqual([recordsRoot]);
      expect(built.args.slice(-2)).toEqual(["--remount-ro", recordsRoot]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("grants a named step a read-only records root bind", () => {
    const root = makeTmp("turn-sandbox-");
    try {
      const recordsRoot = path.join(root, "records");
      const outcomeDir = path.join(recordsRoot, "demo", "00001-i1-task");
      const built = SANDBOX_OS.turnSandbox(
        { binary: "/usr/bin/bwrap", args: ["--ro-bind", "/", "/"] },
        {
          cwd: path.join(root, "wt"),
          outcomeDir,
          sessionDir: path.join(root, "sessions"),
          extraRw: [],
          records: { root: recordsRoot, grant: true },
        },
      );
      expect(mountSources(built.args, "--ro-bind")).toEqual(["/", recordsRoot]);
      expect(mountSources(built.args, "--tmpfs")).toEqual([]);
      expect(mountSources(built.args, "--bind")).toContain(outcomeDir);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("records root sandboxing", () => {
  it.skipIf(!BWRAP)(
    "lets a granted step read a record while others see an empty root",
    async () => {
      const root = makeTmp("records-mask-");
      try {
        const recordsRoot = path.join(root, "records");
        const seeded = path.join(recordsRoot, "seeded", "record.yaml");
        const breach = path.join(recordsRoot, "breach.txt");
        const cwd = path.join(root, "cwd");
        fs.mkdirSync(path.dirname(seeded), { recursive: true });
        fs.mkdirSync(cwd, { recursive: true });
        fs.writeFileSync(seeded, "seeded record\n");
        const script = [
          `printf 'listing=<%s>\\n' "$(ls -A ${shellQuote(recordsRoot)} | tr '\\n' ',')"`,
          `cat ${shellQuote(seeded)} 2>/dev/null || printf 'record=unreadable\\n'`,
          `if printf tamper >> ${shellQuote(seeded)} 2>/dev/null; then printf 'tamper=ok\\n'; else printf 'tamper=denied\\n'; fi`,
          `if printf breach > ${shellQuote(breach)} 2>/dev/null; then printf 'write=ok\\n'; else printf 'write=denied\\n'; fi`,
        ].join("; ");
        const sandbox = (grant: boolean) =>
          SANDBOX_OS.turnSandbox(bwrapBase(), {
            cwd,
            outcomeDir: "",
            sessionDir: "",
            extraRw: [],
            records: { root: recordsRoot, grant },
          });
        const ungranted = await runProcess({
          cmd: ["sh", "-c", script],
          cwd,
          sandbox: sandbox(false),
        });
        expect(ungranted.code).toBe(0);
        expect(ungranted.stdout).toContain("listing=<>");
        expect(ungranted.stdout).toContain("record=unreadable");
        expect(ungranted.stdout).toContain("tamper=denied");
        expect(ungranted.stdout).toContain("write=denied");
        const granted = await runProcess({
          cmd: ["sh", "-c", script],
          cwd,
          sandbox: sandbox(true),
        });
        expect(granted.code).toBe(0);
        expect(granted.stdout).toContain("listing=<seeded,>");
        expect(granted.stdout).toContain("seeded record");
        expect(granted.stdout).toContain("tamper=denied");
        expect(granted.stdout).toContain("write=denied");
        expect(fs.existsSync(breach)).toBe(false);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
