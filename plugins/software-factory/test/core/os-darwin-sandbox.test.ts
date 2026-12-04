import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import nodeOs from "node:os";
import path from "node:path";
import { darwinOs } from "../../src/core/os/darwin.js";
import { primitives } from "./os-test-helpers.js";

/** Every `(allow|deny)` operation in a rendered profile must be a real
 * Seatbelt operation; anything else makes sandbox-exec fail the profile. */
const SEATBELT_OPERATIONS: readonly string[] = [
  "default", // the `(deny default)` pseudo-operation
  "file-read*",
  "file-write*",
  "file-read-metadata",
  "process*",
  "mach-lookup",
  "network*",
];

function profileOperations(profile: string): string[] {
  const ops: string[] = [];
  for (const match of profile.matchAll(/\((?:allow|deny) ([^ )]+)/g)) {
    const op = match[1];
    if (op !== undefined) ops.push(op);
  }
  return ops;
}

function expectSeatbeltProfile(profile: string): void {
  for (const op of profileOperations(profile)) {
    expect(SEATBELT_OPERATIONS).toContain(op);
  }
}

describe("macOS sandbox wrapper", () => {
  it("renders a sandbox-exec profile with the configured folders and wraps the spawn spec", () => {
    const mac = darwinOs(primitives());
    const sandboxed = mac.turnSandbox(
      { binary: "", args: [] },
      {
        cwd: "/tmp/wt",
        outcomeDir: "/records/L1",
        sessionDir: "/tmp/session",
        extraRw: ["/tmp/extra"],
        records: { root: "/records", grant: false },
      },
    );
    expect(sandboxed.binary).toBe("/usr/bin/sandbox-exec");
    expect(sandboxed.args).toHaveLength(2);
    expect(sandboxed.args[0]).toBe("-p");
    const profile = sandboxed.args[1]!;
    expect(profile).toContain("(version 1)");
    expect(profile).toContain("(deny default)");
    expect(profile).toContain('(allow file-read* (subpath "/"))');
    for (const dir of [
      "/tmp/wt",
      "/records/L1",
      "/tmp/session",
      "/tmp/extra",
      nodeOs.tmpdir(),
    ]) {
      expect(profile).toContain(`(allow file-write* (subpath "${dir}"))`);
    }
    // The records root is masked after the writable allows, and the turn's
    // own outcome dir inside it is re-allowed after the mask.
    expect(profile).toContain('(deny file-read* (subpath "/records"))');
    const recordsDeny = profile.indexOf(
      '(deny file-write* (subpath "/records"))',
    );
    const outcomeAllow = profile.indexOf(
      '(allow file-read* file-write* (subpath "/records/L1"))',
      recordsDeny,
    );
    expect(recordsDeny).toBeGreaterThan(-1);
    expect(outcomeAllow).toBeGreaterThan(recordsDeny);
    expectSeatbeltProfile(profile);
    expect(mac.sandboxedSpec("/bin/echo", ["hi"], sandboxed)).toEqual({
      executable: "/usr/bin/sandbox-exec",
      args: ["-p", profile, "--", "/bin/echo", "hi"],
    });
  });

  it("leaves a granted records root readable but read-only", () => {
    const mac = darwinOs(primitives());
    const turn = {
      cwd: "/tmp/wt",
      outcomeDir: "",
      sessionDir: "",
      extraRw: [],
      records: { root: "/records", grant: true },
    };
    const profile = mac.turnSandbox({ binary: "", args: [] }, turn).args[1]!;
    expect(profile).not.toContain('(deny file-read* (subpath "/records"))');
    expect(profile).toContain('(deny file-write* (subpath "/records"))');
    expectSeatbeltProfile(profile);
  });

  it("uses a configured sandbox-runtime binary", () => {
    const mac = darwinOs(primitives());
    const turn = {
      cwd: "/tmp/wt",
      outcomeDir: "",
      sessionDir: "",
      extraRw: [],
      records: { root: "", grant: false },
    };
    const sandboxed = mac.turnSandbox(
      { binary: "/usr/local/bin/sandbox-runtime", args: [] },
      turn,
    );
    expect(sandboxed.binary).toBe("/usr/local/bin/sandbox-runtime");
    expect(mac.sandboxedSpec("echo", ["hi"], sandboxed).executable).toBe(
      "/usr/local/bin/sandbox-runtime",
    );
  });

  it("creates the sandbox state dirs", () => {
    const mac = darwinOs(primitives());
    const base = fs.mkdtempSync(path.join(nodeOs.tmpdir(), "os-darwin-"));
    const dir = path.join(base, "state");
    expect(mac.ensureSandboxDirs([dir])).toEqual([dir]);
    expect(fs.statSync(dir).isDirectory()).toBe(true);
  });

  it("passes commands through without a sandbox", () => {
    const mac = darwinOs(primitives());
    expect(mac.sandboxedSpec("echo", ["hi"])).toEqual({
      executable: "echo",
      args: ["hi"],
    });
  });
});
