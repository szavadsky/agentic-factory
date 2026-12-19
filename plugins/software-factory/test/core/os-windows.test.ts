import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { hostOs } from "../../src/core/os/index.js";
import type {
  ShellAnchorRequest,
  WindowsProcessRow,
} from "../../src/core/os/types.js";
import { windowsTempRoot } from "../../src/core/os/windows-scratch.js";
import {
  cimStartToken,
  readProcessTable,
  windowsOs,
} from "../../src/core/os/windows.js";
import { makeTmp } from "../helpers/tmp.js";
import { errno, primitives } from "./os-test-helpers.js";

/** 2026-12-07T19:16:53.8984440-05:00 (2026-12-08T00:16:53.898444Z). */
const TICKS_1332 = 134_411_626_138_984_440n;
/** The raw tick CIM floors to the same microsecond. */
const TICKS_1332_RAW = TICKS_1332 + 9n;
const TICKS_BOOT = 134_411_626_000_083_904n;

const ROWS: WindowsProcessRow[] = [
  { pid: 0, ppid: 0, createTicks: TICKS_BOOT },
  { pid: 4, ppid: 0, createTicks: TICKS_BOOT },
  { pid: 1332, ppid: 1852, createTicks: TICKS_1332_RAW },
  { pid: 1333, ppid: 1852, createTicks: TICKS_1332 },
  { pid: 2076, ppid: 1852, createTicks: 0n },
];

/** CIM's own `CreationDate.ToString('o')` token for every live pid. */
function cimTokens(): Map<number, string> {
  const result = spawnSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "Get-CimInstance Win32_Process | Select-Object ProcessId," +
        "@{n='CreationDate';e={if ($_.CreationDate) { $_.CreationDate.ToString('o') } else { '' }}} | " +
        "ConvertTo-Csv -NoTypeInformation",
    ],
    { encoding: "utf8", timeout: 120_000, maxBuffer: 16 * 1024 * 1024 },
  );
  if (result.status !== 0) {
    throw new Error(
      `CIM process query failed: ${result.error?.message ?? result.stderr}`,
    );
  }
  const tokens = new Map<number, string>();
  for (const line of result.stdout.split("\n").slice(1)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('"') || !trimmed.endsWith('"')) continue;
    const fields = trimmed.slice(1, -1).split('","');
    const pid = Number(fields[0]);
    const token = fields[1];
    if (token === undefined || token === "") continue;
    if (!Number.isSafeInteger(pid) || pid <= 0) continue;
    tokens.set(pid, token);
  }
  return tokens;
}

describe("Windows OS driver", () => {
  it("maps the native table to pid, ppid, own group and epoch-ms start", () => {
    const os = windowsOs(primitives(), () => ROWS);
    expect(os.processes()).toEqual([
      { pid: 0, ppid: 0, pgid: 0, startedAt: 1_796_689_000_008 },
      { pid: 4, ppid: 0, pgid: 4, startedAt: 1_796_689_000_008 },
      { pid: 1332, ppid: 1852, pgid: 1332, startedAt: 1_796_689_013_898 },
      { pid: 1333, ppid: 1852, pgid: 1333, startedAt: 1_796_689_013_898 },
      { pid: 2076, ppid: 1852, pgid: 2076 },
    ]);
  });

  it("keeps the CIM token: microseconds floored, seven digits, offset at the instant", () => {
    expect(cimStartToken(TICKS_1332_RAW, -300)).toBe(
      "2026-12-07T19:16:53.8984440-05:00",
    );
    expect(cimStartToken(TICKS_1332 + 10n, -300)).toBe(
      "2026-12-07T19:16:53.8984450-05:00",
    );
    expect(cimStartToken(TICKS_1332, 330)).toBe(
      "2026-12-08T05:46:53.8984440+05:30",
    );
  });

  it("serves start times from the native source and misses unknown pids", () => {
    let reads = 0;
    const os = windowsOs(
      primitives(),
      () => {
        reads += 1;
        return ROWS;
      },
      () => -300,
    );
    const token = os.processStartTime(1332);
    expect(token).toBe("2026-12-07T19:16:53.8984440-05:00");
    // CIM floors the raw 100 ns tick to the microsecond.
    expect(os.processStartTime(1333)).toBe(token);
    expect(os.processStartTime(2076)).toBeUndefined();
    expect(os.processStartTime(9999)).toBeUndefined();
    expect(os.processStartTime(0)).toBeUndefined();
    expect(reads).toBe(4);
  });

  it("contains a failed table read and logs it once", () => {
    const warnings: unknown[][] = [];
    const original = console.warn;
    console.warn = (...args: unknown[]) => void warnings.push(args);
    try {
      // 0xC0000001 as the signed i32 ntdll returns it; the driver formats it unsigned.
      const os = windowsOs(primitives(), () =>
        readProcessTable(() => -1073741823),
      );
      expect(os.processes()).toBeUndefined();
      expect(os.processStartTime(4321)).toBeUndefined();
    } finally {
      console.warn = original;
    }
    expect(warnings).toHaveLength(1);
    expect(String(warnings[0]?.[0])).toContain("NTSTATUS 0xC0000001");
  });

  it("returns an empty list for a genuinely empty table", () => {
    expect(windowsOs(primitives(), () => []).processes()).toEqual([]);
  });

  it("throws the production NTSTATUS the native read reports", () => {
    expect(() => readProcessTable(() => -1073741823)).toThrow(
      "NtQuerySystemInformation(SystemProcessInformation) failed with NTSTATUS 0xC0000001",
    );
  });

  it.skipIf(process.platform !== "win32")(
    "matches the CIM start-time token for live pids on this host",
    () => {
      const cim = cimTokens();
      const native = hostOs().processes() ?? [];
      expect(native.length).toBeGreaterThan(0);
      let compared = 0;
      for (const process of native) {
        if (compared >= 100) break;
        const expected = cim.get(process.pid);
        if (process.pid <= 0 || expected === undefined) continue;
        const token = hostOs().processStartTime(process.pid);
        // A pid that exited since the table snapshot has no token to compare.
        if (token === undefined) continue;
        if (token !== expected) {
          throw new Error(
            `pid ${process.pid}: native token ${token} != CIM token ${expected}`,
          );
        }
        compared += 1;
      }
      expect(compared).toBeGreaterThan(50);
    },
    120_000,
  );

  it("reads the boot id once and keeps failures absent", () => {
    const FILETIME_2027 = 134_444_736_000_000_000n; // 2027-01-15T08:00:00Z
    let calls = 0;
    const os = windowsOs(primitives(), undefined, undefined, undefined, () => {
      calls += 1;
      return FILETIME_2027;
    });
    expect(os.bootId()).toBe("2027-01-15T08:00:00.000Z");
    expect(os.bootId()).toBe("2027-01-15T08:00:00.000Z");
    expect(calls).toBe(1);
    expect(
      windowsOs(primitives(), undefined, undefined, undefined, () => {
        throw new Error("boot FILETIME unavailable");
      }).bootId(),
    ).toBeUndefined();
  });

  it("gives one boot id for one boot across separately sampled drivers", () => {
    // Owner stamps are compared across processes by recovery, so separately
    // sampled drivers must agree on one boot id for one boot. The kernel
    // stores one boot FILETIME, and its sub-ms 100ns tail must not split tokens.
    const base = 134_444_736_000_000_000n; // 2027-01-15T08:00:00Z
    const sampled = (filetime: bigint) =>
      windowsOs(primitives(), undefined, undefined, undefined, () => filetime);
    const first = sampled(base).bootId();
    const second = sampled(base + 9_999n).bootId();
    expect(first).toBe("2027-01-15T08:00:00.000Z");
    expect(second).toBe(first);
    const nextDay = sampled(base + 864_000_000_000n).bootId();
    expect(nextDay).toBe("2027-01-16T08:00:00.000Z");
    expect(nextDay).not.toBe(first);
  });

  it("reads group liveness from the leader and kills the tree natively", () => {
    const terminated: number[] = [];
    const terminateProcess = (pid: number) => {
      terminated.push(pid);
      return true;
    };
    const killSymbols = { terminateProcess };
    const treeRows: WindowsProcessRow[] = [
      ...ROWS.filter((row) => row.pid !== 2076).map((row) =>
        row.pid === 1333 ? { ...row, ppid: 1332 } : row,
      ),
      { pid: 1334, ppid: 1332, createTicks: TICKS_1332 },
      { pid: 2076, ppid: 1334, createTicks: 0n },
    ];
    const os = windowsOs(
      primitives({
        signal: (pid) => {
          if (pid !== 1332) throw errno("ESRCH");
        },
      }),
      () => treeRows,
      undefined,
      undefined,
      undefined,
      killSymbols,
    );
    expect(os.isGroupAlive(1332)).toBe(true);
    expect(os.isGroupAlive(9999)).toBe(false);
    expect(os.isGroupAlive(0)).toBe(false);
    os.killGroup(1332, "SIGTERM");
    os.killGroup(1332, "SIGKILL");
    os.killGroup(0, "SIGKILL");
    expect(terminated).toEqual([
      1332, 1333, 1334, 2076, 1332, 1333, 1334, 2076,
    ]);
  });

  it("swallows a failed tree kill like the POSIX group kill", () => {
    const terminateProcess = () => {
      throw new Error("nope");
    };
    const killSymbols = { terminateProcess };
    const os = windowsOs(
      primitives(),
      () => [...ROWS, { pid: 42, ppid: 0, createTicks: 0n }],
      undefined,
      undefined,
      undefined,
      killSymbols,
    );
    expect(() => os.killGroup(42, "SIGKILL")).not.toThrow();
  });

  it("terminates only the root when the process table read fails", () => {
    const terminated: number[] = [];
    const terminateProcess = (pid: number) => {
      terminated.push(pid);
      return true;
    };
    const killSymbols = { terminateProcess };
    const os = windowsOs(
      primitives(),
      () => {
        throw new Error("table gone");
      },
      undefined,
      undefined,
      undefined,
      killSymbols,
    );
    expect(() => os.killGroup(42, "SIGKILL")).not.toThrow();
    expect(terminated).toEqual([42]);
  });

  it("terminates each pid once when the ppid tree has a cycle", () => {
    const terminated: number[] = [];
    const terminateProcess = (pid: number) => {
      terminated.push(pid);
      return true;
    };
    const killSymbols = { terminateProcess };
    const rows: WindowsProcessRow[] = [
      { pid: 10, ppid: 20, createTicks: 0n },
      { pid: 20, ppid: 10, createTicks: 0n },
    ];
    const os = windowsOs(
      primitives(),
      () => rows,
      undefined,
      undefined,
      undefined,
      killSymbols,
    );
    os.killGroup(10, "SIGKILL");
    expect(terminated).toEqual([10, 20]);
  });
});

describe("Windows shell scratch", () => {
  /** A driver whose `sh` probe answers the configured `/tmp` target. */
  function probeOs(output: string) {
    return windowsOs(primitives({ exec: () => output }));
  }

  /** A fake MSYS anchor: records spawns; a handle's `alive` flips by test. */
  function fakeAnchor() {
    const requests: ShellAnchorRequest[] = [];
    const handles: { alive: boolean }[] = [];
    return {
      requests,
      handles,
      spawn: (request: ShellAnchorRequest) => {
        requests.push(request);
        const handle = { alive: true };
        handles.push(handle);
        return { isAlive: () => handle.alive };
      },
    };
  }

  it("passes a healthy target outside every checkout and names the user temp", () => {
    const target = makeTmp("win-shell-scratch-");
    const os = probeOs(`${target}\n`);

    expect(os.shellScratchProblems()).toEqual([]);
    expect(os.nativeTempRoot()).toBe(windowsTempRoot());
  });

  it("refuses a present sibling checkout target without writing there", () => {
    const root = makeTmp("win-shell-scratch-sibling-");
    fs.writeFileSync(path.join(root, ".git"), "gitdir: elsewhere\n");
    const target = path.join(root, ".cache", "gate");
    fs.mkdirSync(target, { recursive: true });
    const sentinel = path.join(target, "sibling.txt");
    fs.writeFileSync(sentinel, "sibling scratch\n");
    const before = fs.readdirSync(target).sort();

    const problems = probeOs(`${target}\n`).shellScratchProblems();

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(`resolves to ${target}`);
    expect(problems[0]).toContain(`inside the checkout ${root}`);
    expect(problems[0]).toContain(windowsTempRoot());
    expect(fs.readdirSync(target).sort()).toEqual(before);
    expect(fs.readFileSync(sentinel, "utf8")).toBe("sibling scratch\n");
  });

  it("refuses a missing target without creating it, naming target and remedy", () => {
    const target = path.join(makeTmp("win-shell-scratch-missing-"), "absent");
    const problems = probeOs(`${target}\n`).shellScratchProblems();

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(`resolves to ${target}`);
    expect(problems[0]).toContain("missing");
    expect(problems[0]).toContain(windowsTempRoot());
    expect(fs.existsSync(target)).toBe(false);
  });

  it("refuses a target the shell could not resolve", () => {
    const problems = probeOs("").shellScratchProblems();

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("did not resolve");
  });

  it("reports an unusable shell probe instead of throwing", () => {
    const os = windowsOs(
      primitives({
        exec: () => {
          throw new Error("spawn sh ENOENT");
        },
      }),
    );

    const problems = os.shellScratchProblems();

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("cannot be probed");
    expect(problems[0]).toContain("spawn sh ENOENT");
  });

  it("starts the anchor once and caches a clean verdict", () => {
    const target = makeTmp("win-shell-scratch-anchor-");
    const anchor = fakeAnchor();
    let probes = 0;
    let nowMs = 1_000;
    const os = windowsOs(
      primitives({
        exec: () => {
          probes += 1;
          return `${target}\n`;
        },
        spawnShellAnchor: anchor.spawn,
        now: () => nowMs,
      }),
    );
    expect(os.shellScratchProblems()).toEqual([]);
    nowMs += 3_600_000;
    expect(os.shellScratchProblems()).toEqual([]);
    expect(os.shellScratchProblems()).toEqual([]);
    expect(anchor.requests).toHaveLength(1);
    expect(probes).toBe(1);
    const [request] = anchor.requests;
    expect(request?.executable).toBe("sh");
    expect(request?.args).toEqual(["-c", "read _"]);
    expect(request?.env.TMP).toBe(windowsTempRoot());
    expect(request?.env.TEMP).toBe(windowsTempRoot());
    expect(request?.env.TMPDIR).toBeUndefined();
    expect("TMPDIR" in (request?.env ?? {})).toBe(false);
  });

  it("restarts a dead anchor and re-probes on the next call", () => {
    const target = makeTmp("win-shell-scratch-restart-");
    const anchor = fakeAnchor();
    let probes = 0;
    const os = windowsOs(
      primitives({
        exec: () => {
          probes += 1;
          return `${target}\n`;
        },
        spawnShellAnchor: anchor.spawn,
      }),
    );
    expect(os.shellScratchProblems()).toEqual([]);
    const first = anchor.handles[0];
    if (first === undefined) throw new Error("anchor was not started");
    first.alive = false;
    expect(os.shellScratchProblems()).toEqual([]);
    expect(anchor.requests).toHaveLength(2);
    expect(probes).toBe(2);
    expect(os.shellScratchProblems()).toEqual([]);
    expect(anchor.requests).toHaveLength(2);
    expect(probes).toBe(2);
  });

  it("refuses a healthy target removed under a live anchor, without recreating it", () => {
    const target = makeTmp("win-shell-scratch-removed-");
    const anchor = fakeAnchor();
    let probes = 0;
    const os = windowsOs(
      primitives({
        exec: () => {
          probes += 1;
          return `${target}\n`;
        },
        spawnShellAnchor: anchor.spawn,
      }),
    );
    expect(os.shellScratchProblems()).toEqual([]);
    expect(os.shellScratchProblems()).toEqual([]);
    expect(probes).toBe(1);
    expect(anchor.requests).toHaveLength(1);
    fs.rmSync(target, { recursive: true, force: true });
    const problems = os.shellScratchProblems();
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(`resolves to ${target}`);
    expect(problems[0]).toContain("missing");
    expect(problems[0]).toContain(windowsTempRoot());
    expect(fs.existsSync(target)).toBe(false);
  });

  it("refuses a healthy target taken over by a checkout under a live anchor, without writing there", () => {
    const root = makeTmp("win-shell-scratch-takeover-");
    const target = path.join(root, "scratch");
    fs.mkdirSync(target);
    const sentinel = path.join(target, "sibling.txt");
    fs.writeFileSync(sentinel, "sibling scratch\n");
    const os = windowsOs(
      primitives({
        exec: () => `${target}\n`,
        spawnShellAnchor: fakeAnchor().spawn,
      }),
    );
    expect(os.shellScratchProblems()).toEqual([]);
    fs.writeFileSync(path.join(root, ".git"), "gitdir: elsewhere\n");
    const before = fs.readdirSync(target).sort();
    const problems = os.shellScratchProblems();
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(`resolves to ${target}`);
    expect(problems[0]).toContain(`inside the checkout ${root}`);
    expect(problems[0]).toContain(windowsTempRoot());
    expect(fs.readdirSync(target).sort()).toEqual(before);
    expect(fs.readFileSync(sentinel, "utf8")).toBe("sibling scratch\n");
  });

  it("refuses a healthy target replaced by a junction into a checkout subdirectory, without writing there", () => {
    const checkout = makeTmp("win-shell-scratch-junction-checkout-");
    fs.writeFileSync(path.join(checkout, ".git"), "gitdir: elsewhere\n");
    const subdir = path.join(checkout, "nested", "scratch");
    fs.mkdirSync(subdir, { recursive: true });
    const sentinel = path.join(subdir, "sibling.txt");
    fs.writeFileSync(sentinel, "sibling scratch\n");
    const target = makeTmp("win-shell-scratch-junction-");
    const os = windowsOs(
      primitives({
        exec: () => `${target}\n`,
        spawnShellAnchor: fakeAnchor().spawn,
      }),
    );
    expect(os.shellScratchProblems()).toEqual([]);
    fs.rmSync(target, { recursive: true, force: true });
    fs.symlinkSync(subdir, target, "junction");
    const before = fs.readdirSync(subdir).sort();
    const problems = os.shellScratchProblems();
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(`resolves to ${target}`);
    expect(problems[0]).toContain(`inside the checkout ${checkout}`);
    expect(problems[0]).toContain(windowsTempRoot());
    expect(fs.readdirSync(subdir).sort()).toEqual(before);
    expect(fs.readFileSync(sentinel, "utf8")).toBe("sibling scratch\n");
  });

  it("refuses a healthy target replaced by a file under a live anchor, without writing there", () => {
    const target = makeTmp("win-shell-scratch-file-");
    const os = windowsOs(
      primitives({
        exec: () => `${target}\n`,
        spawnShellAnchor: fakeAnchor().spawn,
      }),
    );
    expect(os.shellScratchProblems()).toEqual([]);
    fs.rmSync(target, { recursive: true, force: true });
    fs.writeFileSync(target, "taken over\n");
    const problems = os.shellScratchProblems();
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(`resolves to ${target}`);
    expect(problems[0]).toContain("not a directory");
    expect(problems[0]).toContain(windowsTempRoot());
    expect(fs.readFileSync(target, "utf8")).toBe("taken over\n");
  });

  it("caches problems for 60 s, then re-probes when healed", () => {
    const missing = path.join(makeTmp("win-shell-scratch-heal-"), "absent");
    const healthy = makeTmp("win-shell-scratch-healed-");
    let target = missing;
    let probes = 0;
    let nowMs = 0;
    const os = windowsOs(
      primitives({
        exec: () => {
          probes += 1;
          return `${target}\n`;
        },
        spawnShellAnchor: fakeAnchor().spawn,
        now: () => nowMs,
      }),
    );
    const problems = os.shellScratchProblems();
    expect(problems).toHaveLength(1);
    nowMs = 59_999;
    expect(os.shellScratchProblems()).toEqual(problems);
    expect(probes).toBe(1);
    target = healthy;
    nowMs = 60_000;
    expect(os.shellScratchProblems()).toEqual([]);
    expect(probes).toBe(2);
  });

  it("names the prior MSYS pin despite the anchor", () => {
    const missing = path.join(makeTmp("win-shell-scratch-pinned-"), "absent");
    const anchor = fakeAnchor();
    const os = windowsOs(
      primitives({
        exec: () => `${missing}\n`,
        spawnShellAnchor: anchor.spawn,
      }),
    );
    const [problem] = os.shellScratchProblems();
    expect(problem).toContain("missing");
    expect(problem).toContain(windowsTempRoot());
    expect(problem).toContain(
      "pinned by an MSYS process started before the factory",
    );
    expect(problem).toContain("ending all Git-for-Windows sh/bash processes");
    expect(problem).toContain("restarting the factory after they exit");
    expect(anchor.requests).toHaveLength(1);
  });

  it("retries a timed-out probe once with a 30 s timeout", () => {
    const target = makeTmp("win-shell-scratch-timeout-");
    const timeouts: (number | undefined)[] = [];
    let attempts = 0;
    const os = windowsOs(
      primitives({
        exec: (_executable, _args, options) => {
          attempts += 1;
          timeouts.push(options?.timeoutMs);
          if (attempts === 1) throw errno("ETIMEDOUT");
          return `${target}\n`;
        },
        spawnShellAnchor: fakeAnchor().spawn,
      }),
    );
    expect(os.shellScratchProblems()).toEqual([]);
    expect(attempts).toBe(2);
    expect(timeouts).toEqual([30_000, 30_000]);
  });

  it("reports a probe that times out twice", () => {
    let attempts = 0;
    const os = windowsOs(
      primitives({
        exec: () => {
          attempts += 1;
          throw errno("ETIMEDOUT");
        },
        spawnShellAnchor: fakeAnchor().spawn,
      }),
    );
    const problems = os.shellScratchProblems();
    expect(attempts).toBe(2);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("cannot be probed");
    expect(problems[0]).toContain("ETIMEDOUT");
  });
});

describe("Windows packageBinary", () => {
  it("prefers .exe, then .cmd, then .bat, then bare; never .bunx", () => {
    const binDir = path.join(makeTmp("win-package-bin-"), "bin");
    const present = new Set<string>();
    const os = windowsOs(
      primitives({ exists: (candidate) => present.has(candidate) }),
    );
    const candidate = (name: string): string => path.join(binDir, name);
    present.add(candidate("turbo.bunx"));
    expect(os.packageBinary(binDir, "turbo")).toBeUndefined();
    present.add(candidate("turbo"));
    expect(os.packageBinary(binDir, "turbo")).toBe(candidate("turbo"));
    present.add(candidate("turbo.bat"));
    expect(os.packageBinary(binDir, "turbo")).toBe(candidate("turbo.bat"));
    present.add(candidate("turbo.cmd"));
    expect(os.packageBinary(binDir, "turbo")).toBe(candidate("turbo.cmd"));
    present.add(candidate("turbo.exe"));
    expect(os.packageBinary(binDir, "turbo")).toBe(candidate("turbo.exe"));
    expect(os.packageBinary(binDir, "missing")).toBeUndefined();
  });
});
