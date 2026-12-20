import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { headlessSpawnOptions } from "../../src/core/os/headless-spawn.js";
import { runProcess } from "../../src/core/proc.js";
import { makeTmp } from "../helpers/tmp.js";

/**
 * A child reporting its console without touching any desktop: a hidden
 * console has no window handle, and a grandchild spawned with plain defaults
 * shares the parent's console instead of allocating a visible one.
 */
const PROBE_SCRIPT = `
import { spawnSync } from "node:child_process";
import { dlopen, FFIType } from "bun:ffi";

const kernel32 = dlopen("kernel32.dll", {
  GetConsoleWindow: { args: [], returns: FFIType.ptr },
  GetConsoleProcessList: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.u32 },
}).symbols;

function consoleState() {
  const hwnd = kernel32.GetConsoleWindow();
  const list = new Uint32Array(8);
  const count = kernel32.GetConsoleProcessList(list, 8);
  return {
    pid: process.pid,
    hwnd: hwnd === null || hwnd === 0n ? null : hwnd.toString(16),
    procs: Array.from(list.slice(0, count)),
  };
}

const self = consoleState();
let child = null;
if (process.argv[2] === "parent" && self.procs.length > 0) {
  const spawned = spawnSync(process.execPath, [import.meta.path, "report"], {
    encoding: "utf8",
  });
  child = JSON.parse(spawned.stdout);
}
console.log(JSON.stringify({ self, child }));
`;

describe("headless spawn options", () => {
  it("keeps detached process groups on POSIX", () => {
    expect(headlessSpawnOptions(true, "linux")).toEqual({
      detached: true,
      windowsHide: true,
    });
    expect(headlessSpawnOptions(false, "darwin")).toEqual({
      detached: false,
      windowsHide: true,
    });
  });

  it("never detaches a Windows child from its hidden console", () => {
    expect(headlessSpawnOptions(true, "windows")).toEqual({
      detached: false,
      windowsHide: true,
    });
    expect(headlessSpawnOptions(false, "windows")).toEqual({
      detached: false,
      windowsHide: true,
    });
  });
});

describe("runProcess keeps a hidden console for descendants (Windows)", () => {
  it.skipIf(process.platform !== "win32")(
    "spawns a console child into a hidden console its descendants inherit",
    async () => {
      const dir = makeTmp("headless-spawn-");
      const script = path.join(dir, "probe.ts");
      fs.writeFileSync(script, PROBE_SCRIPT, "utf8");
      const result = await runProcess({
        cmd: [process.execPath, script, "parent"],
        cwd: dir,
      });

      expect(result.code).toBe(0);
      const report = JSON.parse(result.stdout) as {
        self: { pid: number; hwnd: string | null; procs: number[] };
        child: {
          self: { pid: number; hwnd: string | null; procs: number[] };
          child: null;
        } | null;
      };
      // windowsHide gives the direct child its own hidden console. Detached
      // would strip it (procs []), letting an ordinary descendant allocate a
      // visible console instead of inheriting this one.
      expect(report.self.procs).toEqual([report.self.pid]);
      expect(report.self.hwnd).toBeNull();
      expect(report.child).not.toBeNull();
      expect(report.child?.self.hwnd).toBeNull();
      expect(report.child?.self.procs).toContain(report.self.pid);
      expect(report.child?.self.procs).toContain(report.child?.self.pid);
    },
    60_000,
  );
});
