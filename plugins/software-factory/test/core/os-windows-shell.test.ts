import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { resolveWindowsShell, windowsOs } from "../../src/core/os/windows.js";
import { makeTmp } from "../helpers/tmp.js";
import { primitives } from "./os-test-helpers.js";

describe("Windows shell resolution", () => {
  it.skipIf(process.platform !== "win32")(
    "runs shell commands through Git sh and refuses every sandbox",
    () => {
      const savedPath = process.env.PATH;
      try {
        const gitRoot = path.win32.join(makeTmp("win-shell-git-"), "Git");
        const binDir = path.win32.join(gitRoot, "bin");
        const usrBinDir = path.win32.join(gitRoot, "usr", "bin");
        const ucrt64BinDir = path.win32.join(gitRoot, "ucrt64", "bin");
        const stubPath = path.win32.join(
          makeTmp("win-shell-stub-"),
          "stub-bin",
        );
        fs.mkdirSync(binDir, { recursive: true });
        fs.mkdirSync(usrBinDir, { recursive: true });
        fs.mkdirSync(ucrt64BinDir, { recursive: true });
        fs.mkdirSync(stubPath, { recursive: true });
        fs.writeFileSync(path.win32.join(binDir, "sh.exe"), "");
        fs.writeFileSync(path.win32.join(usrBinDir, "sh.exe"), "");
        process.env.PATH = `${binDir};${stubPath}`;
        const os = windowsOs(primitives());
        expect(os.shell("echo hi")).toEqual({
          executable: path.win32.join(usrBinDir, "sh.exe"),
          args: ["-c", "echo hi"],
          env: {
            PATH: `${ucrt64BinDir};${usrBinDir};${binDir};${stubPath}`,
          },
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
        const bogusPath = path.win32.join(gitRoot, "bogus-bin");
        process.env.PATH = bogusPath;
        expect(windowsOs(primitives()).shell("echo hi")).toEqual({
          executable: "sh",
          args: ["-c", "echo hi"],
        });
      } finally {
        if (savedPath === undefined) {
          delete process.env.PATH;
        } else {
          process.env.PATH = savedPath;
        }
      }
    },
  );
});

describe("resolveWindowsShell", () => {
  const gitRoot = "C:\\Program Files\\Git";
  const binDir = `${gitRoot}\\bin`;
  const usrBinDir = `${gitRoot}\\usr\\bin`;
  const ucrt64BinDir = `${gitRoot}\\ucrt64\\bin`;
  const mingw64BinDir = `${gitRoot}\\mingw64\\bin`;
  const systemPath = "C:\\Windows\\System32";

  /** A fake `exists` backed by an exact set of paths. */
  function fakeExists(
    existing: readonly string[],
  ): (candidate: string) => boolean {
    const set = new Set(existing);
    return (candidate) => set.has(candidate);
  }

  it("resolves the real shell behind a bin launcher, with ucrt64/usr additions", () => {
    const resolved = resolveWindowsShell(
      `${binDir};${systemPath}`,
      fakeExists([`${binDir}\\sh.exe`, `${usrBinDir}\\sh.exe`, ucrt64BinDir]),
    );

    expect(resolved).toEqual({
      executable: `${usrBinDir}\\sh.exe`,
      pathAdditions: [ucrt64BinDir, usrBinDir],
    });
  });

  it("resolves a direct usr/bin shell with only usr additions", () => {
    const resolved = resolveWindowsShell(
      `${usrBinDir};${systemPath}`,
      fakeExists([`${usrBinDir}\\sh.exe`]),
    );

    expect(resolved).toEqual({
      executable: `${usrBinDir}\\sh.exe`,
      pathAdditions: [usrBinDir],
    });
  });

  it("prepends mingw64 for a mingw64-only layout", () => {
    const resolved = resolveWindowsShell(
      `${binDir};${systemPath}`,
      fakeExists([`${binDir}\\sh.exe`, `${usrBinDir}\\sh.exe`, mingw64BinDir]),
    );

    expect(resolved).toEqual({
      executable: `${usrBinDir}\\sh.exe`,
      pathAdditions: [mingw64BinDir, usrBinDir],
    });
  });

  it("returns undefined for a lone non-Git sh.exe", () => {
    const resolved = resolveWindowsShell(
      `C:\\tools;${systemPath}`,
      fakeExists(["C:\\tools\\sh.exe"]),
    );

    expect(resolved).toBeUndefined();
  });

  it("returns undefined for a launcher with no real shell", () => {
    const resolved = resolveWindowsShell(
      `${binDir};${systemPath}`,
      fakeExists([`${binDir}\\sh.exe`]),
    );

    expect(resolved).toBeUndefined();
  });

  it("returns undefined for an undefined PATH", () => {
    expect(resolveWindowsShell(undefined, () => true)).toBeUndefined();
  });
});
