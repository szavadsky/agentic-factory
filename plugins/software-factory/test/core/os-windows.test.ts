import { describe, expect, it } from "bun:test";
import { windowsOs } from "../../src/core/os/windows.js";
import { errno, primitives } from "./os-test-helpers.js";

const TABLE =
  '"ProcessId","ParentProcessId","CreationDate"\n' +
  '"0","0","2026-12-07T19:16:40.0083900-05:00"\n' +
  '"4","0","2026-12-07T19:16:40.0083900-05:00"\n' +
  '"1332","1852","2026-12-07T19:16:53.1234567-05:00"\n' +
  '"2076","1852",""\n' +
  "not a row\n" +
  '"xx","1","2026-12-07T19:16:53.1234567-05:00"\n';

describe("Windows OS driver", () => {
  it("parses the CIM table with each process as its own group", () => {
    const calls: Array<{ executable: string; args: readonly string[] }> = [];
    const os = windowsOs(
      primitives({
        exec: (executable, args) => {
          calls.push({ executable, args });
          return TABLE;
        },
      }),
    );
    expect(os.processes()).toEqual([
      { pid: 0, ppid: 0, pgid: 0 },
      { pid: 4, ppid: 0, pgid: 4 },
      { pid: 1332, ppid: 1852, pgid: 1332 },
      { pid: 2076, ppid: 1852, pgid: 2076 },
    ]);
    expect(calls[0]?.executable).toBe("powershell.exe");
    expect(calls[0]?.args.slice(0, 3)).toEqual([
      "-NoProfile",
      "-NonInteractive",
      "-Command",
    ]);
    expect(calls[0]?.args[3]).toContain("Win32_Process");
  });

  it("reads an empty table when the query cannot run", () => {
    const os = windowsOs(primitives());
    expect(os.processes()).toEqual([]);
  });

  it("serves start times from one table and misses unknown pids", () => {
    let queries = 0;
    const os = windowsOs(
      primitives({
        exec: () => {
          queries += 1;
          return TABLE;
        },
      }),
    );
    expect(os.processStartTime(1332)).toBe("2026-12-07T19:16:53.1234567-05:00");
    expect(os.processStartTime(2076)).toBeUndefined();
    expect(os.processStartTime(9999)).toBeUndefined();
    expect(os.processStartTime(0)).toBeUndefined();
    expect(queries).toBe(1);
  });

  it("reads the boot id once and keeps failures absent", () => {
    let queries = 0;
    const os = windowsOs(
      primitives({
        exec: (executable, args) => {
          queries += 1;
          expect(executable).toBe("powershell.exe");
          expect(args[3]).toContain("Win32_OperatingSystem");
          return "2026-12-07T19:16:33.5000000-05:00\n";
        },
      }),
    );
    expect(os.bootId()).toBe("2026-12-07T19:16:33.5000000-05:00");
    expect(os.bootId()).toBe("2026-12-07T19:16:33.5000000-05:00");
    expect(queries).toBe(1);
    expect(windowsOs(primitives()).bootId()).toBeUndefined();
  });

  it("reads group liveness from the leader and kills the tree with taskkill", () => {
    const execCalls: string[][] = [];
    const os = windowsOs(
      primitives({
        signal: (pid) => {
          if (pid !== 1332) throw errno("ESRCH");
        },
        exec: (executable, args) => {
          execCalls.push([executable, ...args]);
          return "";
        },
      }),
    );
    expect(os.isGroupAlive(1332)).toBe(true);
    expect(os.isGroupAlive(9999)).toBe(false);
    expect(os.isGroupAlive(0)).toBe(false);
    os.killGroup(1332, "SIGTERM");
    os.killGroup(1332, "SIGKILL");
    os.killGroup(0, "SIGKILL");
    expect(execCalls).toEqual([
      ["taskkill", "/PID", "1332", "/T"],
      ["taskkill", "/PID", "1332", "/T", "/F"],
    ]);
  });

  it("swallows a failed tree kill like the POSIX group kill", () => {
    const os = windowsOs(
      primitives({
        exec: () => {
          throw new Error("nope");
        },
      }),
    );
    expect(() => os.killGroup(42, "SIGKILL")).not.toThrow();
  });

  it("runs shell commands through Git sh and refuses every sandbox", () => {
    const os = windowsOs(primitives());
    expect(os.shell("echo hi")).toEqual({
      executable: "sh",
      args: ["-c", "echo hi"],
    });
    expect(os.sandboxBaseProblems({ binary: "bwrap", args: [] })).toEqual([
      'sandbox binary "bwrap" is not supported on Windows: run without a sandbox',
    ]);
    expect(() =>
      os.turnSandbox(
        { binary: "bwrap", args: [] },
        {
          cwd: "c",
          outcomeDir: "o",
          sessionDir: "s",
          extraRw: [],
          records: { root: "r", grant: false },
        },
      ),
    ).toThrow(/not supported on Windows/);
    expect(os.sandboxedSpec("/bin/echo", ["hi"])).toEqual({
      executable: "/bin/echo",
      args: ["hi"],
    });
  });
});
