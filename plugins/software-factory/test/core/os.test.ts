import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import nodeOs from "node:os";
import path from "node:path";
import { darwinOs } from "../../src/core/os/darwin.js";
import { createOs } from "../../src/core/os/index.js";
import { linuxOs } from "../../src/core/os/linux.js";
import type { OsPrimitives } from "../../src/core/os/types.js";
import { errno, primitives } from "./os-test-helpers.js";

interface SignalCall {
  pid: number;
  signal: NodeJS.Signals | 0;
}

const STAT =
  "1 (init) S 0 1 1 0\n" +
  "42 (gate (x)) S 7 42 42 0\n" +
  "55 (gone) Z 1 55 55 0\n" +
  "77 (other) S 1 77 77 0\n" +
  "99 (hidden) S 7 99 99 0\n";

function linuxWithProc(): OsPrimitives {
  return primitives({
    listDir: (dir) =>
      dir === "/proc" ? ["1", "42", "55", "77", "99", "self", "version"] : [],
    readText: (file) => {
      const pid = /^\/proc\/(\d+)\/stat$/.exec(file)?.[1];
      const line = STAT.split("\n").find((row) => row.startsWith(`${pid} `));
      if (line === undefined) throw errno("ENOENT");
      return line;
    },
    readLink: (file) => {
      if (file === "/proc/1/cwd") return "/";
      if (file === "/proc/42/cwd") return "/work/wt (deleted)";
      if (file === "/proc/77/cwd") return "/elsewhere";
      throw errno("EACCES");
    },
  });
}

describe("Linux OS driver", () => {
  it("reads the process table and cwd links from the injected /proc", () => {
    const processes = linuxOs(linuxWithProc()).processes();
    expect(processes).toEqual([
      { pid: 1, ppid: 0, pgid: 1, cwd: "/" },
      { pid: 42, ppid: 7, pgid: 42, cwd: "/work/wt" },
      { pid: 77, ppid: 1, pgid: 77, cwd: "/elsewhere" },
      { pid: 99, ppid: 7, pgid: 99 },
    ]);
  });

  it("reads the seam marker from /proc environ and leaves unreadable or unmarked processes bare", () => {
    const base = linuxWithProc();
    const processes = linuxOs({
      ...base,
      readText: (file) => {
        if (file === "/proc/42/environ")
          return "PATH=/bin\0FACTORY_SEAM=L1:S1\0";
        if (file === "/proc/77/environ") return "PATH=/bin\0";
        if (file.endsWith("/environ")) throw errno("EACCES");
        return base.readText(file);
      },
    }).processes();
    expect((processes ?? []).map((proc) => proc.seam)).toEqual([
      undefined,
      "L1:S1",
      undefined,
      undefined,
    ]);
  });

  it("reads the start time from field 22 of /proc stat and nothing when unreadable", () => {
    const stat =
      "42 (gate (x)) S 7 42 42 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 987654 0";
    const os = linuxOs(
      primitives({
        readText: (file) => {
          if (file === "/proc/42/stat") return stat;
          throw errno("ENOENT");
        },
      }),
    );
    expect(os.processStartTime(42)).toBe("987654");
    expect(os.processStartTime(43)).toBeUndefined();
  });

  it("reads /proc/sys/kernel/random/boot_id and returns undefined when missing", () => {
    const os = linuxOs(
      primitives({
        readText: (file) => {
          if (file === "/proc/sys/kernel/random/boot_id") return "boot-abc\n";
          throw errno("ENOENT");
        },
      }),
    );
    expect(os.bootId()).toBe("boot-abc");
    expect(linuxOs(primitives()).bootId()).toBeUndefined();
  });

  it("returns undefined, not empty, when /proc itself cannot be read", () => {
    expect(linuxOs(primitives()).processes()).toBeUndefined();
  });

  it("returns an empty array when /proc lists only non-numeric entries", () => {
    expect(
      linuxOs(primitives({ listDir: () => ["self", "version"] })).processes(),
    ).toEqual([]);
  });

  it("treats EPERM as alive and ESRCH as gone for a pid and a group", () => {
    const calls: SignalCall[] = [];
    const os = linuxOs(
      primitives({
        signal: (pid, signal) => {
          calls.push({ pid, signal });
          if (signal !== 0) return;
          if (Math.abs(pid) === 123) throw errno("EPERM");
          if (Math.abs(pid) === 124) throw new Error("probe failed");
          throw errno("ESRCH");
        },
      }),
    );
    expect(os.isProcessAlive(0)).toBe(false);
    expect(os.isProcessAlive(123)).toBe(true);
    expect(os.isProcessAlive(124)).toBe(true);
    expect(os.isProcessAlive(456)).toBe(false);
    expect(os.isGroupAlive(-1)).toBe(false);
    expect(os.isGroupAlive(123)).toBe(true);
    expect(os.isGroupAlive(456)).toBe(false);
    expect(calls).toEqual([
      { pid: 123, signal: 0 },
      { pid: 124, signal: 0 },
      { pid: 456, signal: 0 },
      { pid: -123, signal: 0 },
      { pid: -456, signal: 0 },
    ]);
  });

  it("signals the group first and the leader only when that call fails", () => {
    const calls: SignalCall[] = [];
    let failure = "EPERM";
    const os = linuxOs(
      primitives({
        signal: (pid, signal) => {
          calls.push({ pid, signal });
          if (pid < 0) throw errno(failure);
        },
      }),
    );
    os.killGroup(4242, "SIGTERM");
    expect(calls).toEqual([
      { pid: -4242, signal: "SIGTERM" },
      { pid: 4242, signal: "SIGTERM" },
    ]);
    calls.length = 0;
    failure = "ESRCH";
    os.killGroup(4242, "SIGKILL");
    expect(calls).toEqual([{ pid: -4242, signal: "SIGKILL" }]);
    calls.length = 0;
    os.killGroup(0, "SIGKILL");
    expect(calls).toEqual([]);
  });

  it("names bash and joins repo paths with forward slashes", () => {
    const os = linuxOs(primitives());
    expect(os.shell("echo hi")).toEqual({
      executable: "bash",
      args: ["-c", "echo hi"],
    });
    expect(os.repoPath(path.join("src", "kernel", "a.ts"))).toBe(
      "src/kernel/a.ts",
    );
    expect(os.repoPathParts("src/kernel/a.ts")).toEqual([
      "src",
      "kernel",
      "a.ts",
    ]);
    expect(os.joinRepoPath("src", "", "kernel", "a.ts")).toBe(
      "src/kernel/a.ts",
    );
  });
});

const PS_TABLE =
  "\n  42     7    42\n  55     1    55 Z+\n  x y z\n  77     1     1\n  -5     1     1\n  99     1    99\n";
const LSOF_TABLE = "p42\nn/Users/x/wt\np99\nn/private/var/folders/t\n";

describe("macOS OS driver", () => {
  it("reads the process table from ps and cwds from lsof", () => {
    const calls: string[][] = [];
    const os = darwinOs(
      primitives({
        exec: (executable, args) => {
          calls.push([executable, ...args]);
          if (executable === "/bin/ps") return PS_TABLE;
          if (executable === "/usr/sbin/lsof") return LSOF_TABLE;
          throw new Error(`unexpected ${executable}`);
        },
      }),
    );
    expect(os.processes()).toEqual([
      { pid: 42, ppid: 7, pgid: 42, cwd: "/Users/x/wt" },
      { pid: 77, ppid: 1, pgid: 1 },
      { pid: 99, ppid: 1, pgid: 99, cwd: "/private/var/folders/t" },
    ]);
    expect(calls).toEqual([
      ["/bin/ps", "-axo", "pid=,ppid=,pgid=,stat="],
      ["/usr/sbin/lsof", "-a", "-d", "cwd", "-Fpn"],
      ["/bin/ps", "eww", "-ax", "-o", "pid=,command="],
    ]);
  });

  it("reads each pid's seam marker from the ps eww environment tail", () => {
    const os = darwinOs(
      primitives({
        exec: (executable, args) => {
          if (executable === "/usr/sbin/lsof") return "";
          if (args[0] === "eww") {
            return [
              "  42 /bin/sleep 30 HOME=/Users/x FACTORY_SEAM=L1:S1 PATH=/bin",
              "  77 /bin/sleep 30 HOME=/Users/x PATH=/bin",
              "  99 /bin/echo NOT_FACTORY_SEAM=L2:S2",
            ].join("\n");
          }
          return PS_TABLE;
        },
      }),
    );
    expect(os.processes()).toEqual([
      { pid: 42, ppid: 7, pgid: 42, seam: "L1:S1" },
      { pid: 77, ppid: 1, pgid: 1 },
      { pid: 99, ppid: 1, pgid: 99 },
    ]);
  });

  it("keeps the process table when lsof cannot read a cwd", () => {
    const os = darwinOs(
      primitives({
        exec: (executable) => {
          if (executable === "/bin/ps") return PS_TABLE;
          throw errno("ENOENT");
        },
      }),
    );
    expect(os.processes()).toEqual([
      { pid: 42, ppid: 7, pgid: 42 },
      { pid: 77, ppid: 1, pgid: 1 },
      { pid: 99, ppid: 1, pgid: 99 },
    ]);
  });

  it("returns undefined, not empty, when ps cannot run", () => {
    const os = darwinOs(
      primitives({
        exec: () => {
          throw errno("ENOENT");
        },
      }),
    );
    expect(os.processes()).toBeUndefined();
  });

  it("returns an empty array when ps reports no processes", () => {
    const os = darwinOs(
      primitives({
        exec: () => "",
      }),
    );
    expect(os.processes()).toEqual([]);
  });

  it("treats only ESRCH and a verified zombie as dead; empty or failed ps stat defers to the signal rule", () => {
    const os = darwinOs(
      primitives({
        exec: (_exe, args) => {
          const pid = args.find((arg) => /^\d+$/.test(arg));
          if (pid === "42") return "Ss\n";
          if (pid === "43") return "Z+\n";
          if (pid === "44") return "";
          throw errno("ENOENT");
        },
        signal: (pid) => {
          if (pid === 46) throw errno("ESRCH");
        },
      }),
    );
    expect(os.isProcessAlive(42)).toBe(true);
    expect(os.isProcessAlive(43)).toBe(false);
    expect(os.isProcessAlive(44)).toBe(true);
    expect(os.isProcessAlive(45)).toBe(true);
    expect(os.isProcessAlive(46)).toBe(false);
    expect(os.isProcessAlive(0)).toBe(false);
  });

  it("names the system bash and shares the signal rules", () => {
    const calls: SignalCall[] = [];
    const os = darwinOs(primitives());
    expect(os.shell("echo hi")).toEqual({
      executable: "/bin/bash",
      args: ["-c", "echo hi"],
    });
    const signalling = createOs(
      "darwin",
      primitives({ signal: (pid, signal) => calls.push({ pid, signal }) }),
    );
    signalling.killGroup(7, "SIGTERM");
    expect(calls).toEqual([{ pid: -7, signal: "SIGTERM" }]);
  });
});

describe("lowerPriority", () => {
  it.each(["linux", "darwin"] as const)(
    "%s sets the niceness once through the primitive",
    (platform) => {
      const nices: number[] = [];
      const os = createOs(
        platform,
        primitives({ setPriority: (niceness) => void nices.push(niceness) }),
      );
      os.lowerPriority(7);
      expect(nices).toEqual([7]);
    },
  );

  it("logs a refusal as a warning instead of throwing", () => {
    const warnings: unknown[][] = [];
    const original = console.warn;
    console.warn = (...args: unknown[]) => void warnings.push(args);
    try {
      expect(() => linuxOs(primitives()).lowerPriority(5)).not.toThrow();
    } finally {
      console.warn = original;
    }
    expect(warnings).toHaveLength(1);
    expect(String(warnings[0]![0])).toContain("nice 5");
  });

  it.skipIf(process.platform !== "linux")(
    "a spawned child reads the lowered nice in /proc/<pid>/stat",
    () => {
      const script = `
        import { hostOs } from ${JSON.stringify(path.join(PACKAGE_ROOT, "src/core/os/index.ts"))};
        import { spawnSync } from "node:child_process";
        hostOs().lowerPriority(5);
        const r = spawnSync("bash", ["-c", "cat /proc/$$/stat"], { encoding: "utf8" });
        const fields = r.stdout.slice(r.stdout.lastIndexOf(")") + 2).split(" ");
        console.log(fields[16]);
      `;
      const result = Bun.spawnSync([process.execPath, "-e", script]);
      // An unprivileged process cannot lower its nice, so the child reads the
      // higher of the parent's current nice and the requested one.
      const parentNice = nodeOs.getPriority();
      expect(result.stdout.toString().trim()).toBe(
        String(Math.max(parentNice, 5)),
      );
    },
  );
});

describe("host driver selection", () => {
  it("builds the driver from the platform and refuses other systems", () => {
    const probe = primitives({ exec: () => "  1     0     1\n" });
    expect(createOs("linux", probe).shell("x").executable).toBe("bash");
    expect(createOs("darwin", probe).shell("x").executable).toBe("/bin/bash");
    const savedPath = process.env.PATH ?? "";
    process.env.PATH = "";
    const fallback = createOs("win32", probe).shell("x");
    try {
      expect(fallback).toEqual({ executable: "sh", args: ["-c", "x"] });
    } finally {
      process.env.PATH = savedPath;
    }
    expect(() => createOs("sunos", probe)).toThrow(/Linux, macOS and Windows/);
  });
});

describe("sandbox wrapper seam", () => {
  it("wraps a command on linux and leaves it unchanged without a sandbox", () => {
    const linux = linuxOs(primitives());
    expect(linux.sandboxedSpec("/bin/echo", ["hi"])).toEqual({
      executable: "/bin/echo",
      args: ["hi"],
    });
    expect(
      linux.sandboxedSpec("/bin/echo", ["hi"], {
        binary: "/usr/bin/bwrap",
        args: ["--ro-bind", "/", "/"],
      }),
    ).toEqual({
      executable: "/usr/bin/bwrap",
      args: ["--ro-bind", "/", "/", "--", "/bin/echo", "hi"],
    });
  });
});

const PACKAGE_ROOT = path.join(import.meta.dir, "../..");
const OS_DIR = path.join(PACKAGE_ROOT, "src", "core", "os");

/** Host calls no module outside the OS interface may make. */
const FORBIDDEN: { pattern: RegExp; call: string }[] = [
  { pattern: /process\.kill\(/, call: "kill(2)" },
  { pattern: /["'`]\/proc\//, call: "the /proc filesystem" },
  { pattern: /process\.platform/, call: "the platform" },
  { pattern: /\bsetPriority\(/, call: "setpriority(2)" },
  { pattern: /["'`]nice["'`]|\bnice\s+-n\b/, call: "nice(1)" },
  { pattern: /["']bash["'][^\n]{0,40}["']-c["']/, call: "a shell" },
  { pattern: /\bbwrap\b/, call: "bwrap" },
  {
    pattern:
      /--(?:ro-)?bind\b|--tmpfs\b|--remount-ro\b|--unshare\b|--die-with-parent\b/,
    call: "a sandbox profile",
  },
  { pattern: /["'`]sandbox-exec["'`]/, call: "sandbox-exec" },
];

function sourceFiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...sourceFiles(full));
    else if (entry.name.endsWith(".ts")) found.push(full);
  }
  return found;
}

describe("OS interface boundary", () => {
  it("keeps platform and sandbox calls inside src/core/os", () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(path.join(PACKAGE_ROOT, "src"))) {
      if (file.startsWith(`${OS_DIR}${path.sep}`)) continue;
      const lines = fs.readFileSync(file, "utf8").split("\n");
      lines.forEach((line, index) => {
        for (const { pattern, call } of FORBIDDEN) {
          if (!pattern.test(line)) continue;
          const rel = path.relative(PACKAGE_ROOT, file);
          offenders.push(`${rel}:${index + 1} calls ${call}`);
        }
      });
    }
    expect(offenders).toEqual([]);
  });
});

describe("macOS start time", () => {
  it("reads lstart from ps and nothing for a missing process or a failing ps", () => {
    const calls: string[][] = [];
    const os = darwinOs(
      primitives({
        exec: (_exe, args) => {
          calls.push([...args]);
          if (args.at(-1) === "42") return "Thu Dec  3 10:00:01 2026\n";
          if (args.at(-1) === "43") return "";
          throw new Error("ps failed");
        },
      }),
    );
    expect(os.processStartTime(42)).toBe("Thu Dec  3 10:00:01 2026");
    expect(os.processStartTime(43)).toBeUndefined();
    expect(os.processStartTime(44)).toBeUndefined();
    expect(calls[0]?.slice(0, 2)).toEqual(["TZ=UTC", "LC_ALL=C"]);
    expect(calls[0]?.slice(-4)).toEqual(["-o", "lstart=", "-p", "42"]);
  });

  it("reads kern.bootsessionuuid via sysctl and returns undefined on failure", () => {
    const ok = darwinOs(
      primitives({
        exec: (exe, args) => {
          if (
            exe === "/usr/sbin/sysctl" &&
            args[1] === "kern.bootsessionuuid"
          ) {
            return "UUID-1234\n";
          }
          return "";
        },
      }),
    );
    expect(ok.bootId()).toBe("UUID-1234");
    expect(darwinOs(primitives()).bootId()).toBeUndefined();
  });
});

describe("POSIX shell scratch and packageBinary", () => {
  it("resolves the bare binary and spawns nothing for shell scratch", () => {
    const tool = path.join("bin", "tool");
    const forbidden = (): never => {
      throw new Error("must not spawn");
    };
    const prims = primitives({
      exists: (candidate) => candidate === tool,
      exec: forbidden,
      spawnShellAnchor: forbidden,
    });
    for (const os of [linuxOs(prims), darwinOs(prims)]) {
      expect(os.packageBinary("bin", "tool")).toBe(tool);
      expect(os.shellScratchProblems()).toEqual([]);
    }
  });
});
