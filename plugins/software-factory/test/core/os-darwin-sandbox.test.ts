import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import nodeOs from "node:os";
import path from "node:path";
import { darwinOs } from "../../src/core/os/darwin.js";
import { linuxOs } from "../../src/core/os/linux.js";
import { sandboxFindings } from "../../src/kernel/preflight.js";
import type { ConfigBundle } from "../../src/kernel/types.js";
import { primitives } from "./os-test-helpers.js";

const SANDBOX_EXEC = Bun.which("sandbox-exec");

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
  for (const line of profile.split("\n")) {
    const match = /^\((?:allow|deny)\s+([^()]+)/.exec(line.trim());
    if (!match?.[1]) continue;
    for (const op of match[1].trim().split(/\s+/)) {
      if (op !== "") ops.push(op);
    }
  }
  return ops;
}

function expectSeatbeltProfile(profile: string): void {
  for (const op of profileOperations(profile)) {
    expect(SEATBELT_OPERATIONS).toContain(op);
  }
}

function bundleWithSandbox(
  binary: string,
  args: readonly string[],
): ConfigBundle {
  return { run: { sandbox: { binary, args } } } as unknown as ConfigBundle;
}

describe("macOS sandbox wrapper", () => {
  it("checks every operation of a multi-op rule", () => {
    expect(
      profileOperations(
        '(allow file-read* file-write* (subpath "/records/L1"))',
      ),
    ).toEqual(["file-read*", "file-write*"]);
    expect(() =>
      expectSeatbeltProfile('(allow file-read* bogus-op (subpath "/x"))'),
    ).toThrow();
  });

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
    ]) {
      expect(profile).toContain(`(allow file-write* (subpath "${dir}"))`);
    }
    expect(profile).toContain(
      `(allow file-write* (subpath "${nodeOs.tmpdir().replace(/\\/g, "\\\\")}"))`,
    );
    // Both the read deny and write deny precede the outcome dir re-allow.
    const readDeny = profile.indexOf('(deny file-read* (subpath "/records"))');
    const writeDeny = profile.indexOf(
      '(deny file-write* (subpath "/records"))',
    );
    const outcomeAllow = profile.indexOf(
      '(allow file-read* file-write* (subpath "/records/L1"))',
    );
    expect(readDeny).toBeGreaterThan(-1);
    expect(writeDeny).toBeGreaterThan(-1);
    expect(outcomeAllow).toBeGreaterThan(readDeny);
    expect(outcomeAllow).toBeGreaterThan(writeDeny);
    expectSeatbeltProfile(profile);
    expect(mac.sandboxedSpec("/bin/echo", ["hi"], sandboxed)).toEqual({
      executable: "/usr/bin/sandbox-exec",
      args: ["-p", profile, "--", "/bin/echo", "hi"],
    });
  });

  it("leaves a granted records root readable and re-allows an outcome dir inside it", () => {
    const mac = darwinOs(primitives());
    const turn = {
      cwd: "/tmp/wt",
      outcomeDir: "/records/L1",
      sessionDir: "",
      extraRw: [],
      records: { root: "/records", grant: true },
    };
    const profile = mac.turnSandbox({ binary: "", args: [] }, turn).args[1]!;
    expect(profile).not.toContain('(deny file-read* (subpath "/records"))');
    const writeDeny = profile.indexOf(
      '(deny file-write* (subpath "/records"))',
    );
    const outcomeAllow = profile.indexOf(
      '(allow file-read* file-write* (subpath "/records/L1"))',
    );
    expect(writeDeny).toBeGreaterThan(-1);
    expect(outcomeAllow).toBeGreaterThan(writeDeny);
    expectSeatbeltProfile(profile);
  });

  it("forwards non-empty base.args ahead of the -p profile for a configured sandbox-exec", () => {
    const mac = darwinOs(primitives());
    const turn = {
      cwd: "/tmp/wt",
      outcomeDir: "",
      sessionDir: "",
      extraRw: [],
      records: { root: "", grant: false },
    };
    const sandboxed = mac.turnSandbox(
      { binary: "/opt/local/bin/sandbox-exec", args: ["-D", "FOO=bar"] },
      turn,
    );
    expect(sandboxed.binary).toBe("/opt/local/bin/sandbox-exec");
    expect(sandboxed.args.slice(0, 3)).toEqual(["-D", "FOO=bar", "-p"]);
    expect(sandboxed.args).toHaveLength(4);
    expectSeatbeltProfile(sandboxed.args[3]!);
    expect(mac.sandboxedSpec("/bin/echo", ["hi"], sandboxed)).toEqual({
      executable: "/opt/local/bin/sandbox-exec",
      args: [
        "-D",
        "FOO=bar",
        "-p",
        sandboxed.args[3]!,
        "--",
        "/bin/echo",
        "hi",
      ],
    });
  });

  it("refuses srt and sandbox-runtime on darwin because denyWrite overrides allowWrite", () => {
    const mac = darwinOs(primitives());
    const linux = linuxOs(primitives());
    const turn = {
      cwd: "/tmp/wt",
      outcomeDir: "/records/L1",
      sessionDir: "/tmp/session",
      extraRw: [],
      records: { root: "/records", grant: false },
    };
    for (const binary of [
      "srt",
      "/usr/local/bin/srt",
      "/usr/local/bin/sandbox-runtime",
    ]) {
      const problems = mac.sandboxBaseProblems({ binary, args: [] });
      expect(problems).toHaveLength(1);
      expect(problems[0]).toMatch(/denyWrite.*allowWrite|re-allow writes/);
      expect(() => mac.turnSandbox({ binary, args: [] }, turn)).toThrow(
        /denyWrite.*allowWrite|re-allow writes/,
      );
      expect(linux.sandboxBaseProblems({ binary, args: [] })).toEqual([]);
    }
  });

  it("refuses bases carrying -p/-f/--settings or an unknown basename in preflight and turnSandbox", () => {
    const mac = darwinOs(primitives());
    const dir = fs.mkdtempSync(path.join(nodeOs.tmpdir(), "os-darwin-pf-"));
    try {
      const makeExe = (name: string): string => {
        const file = path.join(dir, name);
        fs.writeFileSync(file, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        return file;
      };
      const sandboxExec = makeExe("sandbox-exec");
      const srt = makeExe("srt");
      const unknown = makeExe("custom-wrapper");
      const turn = {
        cwd: "/tmp/wt",
        outcomeDir: "",
        sessionDir: "",
        extraRw: [],
        records: { root: "", grant: false },
      };

      expect(
        sandboxFindings(
          bundleWithSandbox(sandboxExec, ["-D", "OK=1"]),
          "run.yaml",
          mac,
        ),
      ).toEqual([]);

      const withP = sandboxFindings(
        bundleWithSandbox(sandboxExec, ["-p", "(version 1)"]),
        "run.yaml",
        mac,
      );
      expect(withP).toEqual([
        expect.objectContaining({
          file: "run.yaml",
          key: "sandbox.args",
          message: expect.stringContaining('"-p"'),
        }),
      ]);
      expect(() =>
        mac.turnSandbox(
          { binary: sandboxExec, args: ["-p", "(version 1)"] },
          turn,
        ),
      ).toThrow(/"-p"/);

      const withSettings = sandboxFindings(
        bundleWithSandbox(srt, ["--settings", "/tmp/srt.json"]),
        "run.yaml",
        mac,
      );
      expect(withSettings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            file: "run.yaml",
            key: "sandbox.binary",
            message: expect.stringMatching(
              /denyWrite.*allowWrite|re-allow writes/,
            ),
          }),
          expect.objectContaining({
            file: "run.yaml",
            key: "sandbox.args",
            message: expect.stringContaining('"--settings"'),
          }),
        ]),
      );
      expect(() =>
        mac.turnSandbox(
          { binary: srt, args: ["--settings", "/tmp/srt.json"] },
          turn,
        ),
      ).toThrow(/--settings/);

      const withUnknown = sandboxFindings(
        bundleWithSandbox(unknown, []),
        "run.yaml",
        mac,
      );
      expect(withUnknown).toEqual([
        expect.objectContaining({
          file: "run.yaml",
          key: "sandbox.binary",
          message: expect.stringContaining('"custom-wrapper"'),
        }),
      ]);
      expect(() =>
        mac.turnSandbox({ binary: unknown, args: [] }, turn),
      ).toThrow(/"custom-wrapper"/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(!SANDBOX_EXEC)(
    "sandbox-exec allows writes inside rw dirs and outcome dir, and refuses writes under records root",
    () => {
      const mac = darwinOs(primitives());
      const root = fs.mkdtempSync(path.join(nodeOs.tmpdir(), "darwin-smoke-"));
      try {
        const rwDir = path.join(root, "rw");
        const recordsRoot = path.join(root, "records");
        const outcomeDir = path.join(recordsRoot, "L1");
        const seeded = path.join(recordsRoot, "seeded.txt");
        fs.mkdirSync(rwDir, { recursive: true });
        fs.mkdirSync(outcomeDir, { recursive: true });
        fs.writeFileSync(seeded, "secret\n");

        const sandboxed = mac.turnSandbox(
          { binary: SANDBOX_EXEC!, args: [] },
          {
            cwd: rwDir,
            outcomeDir,
            sessionDir: "",
            extraRw: [],
            records: { root: recordsRoot, grant: false },
          },
        );

        const allowSpec = mac.sandboxedSpec(
          "/bin/sh",
          [
            "-c",
            'printf ok > "$1/ok.txt" && printf out > "$2/outcome.txt"',
            "_",
            rwDir,
            outcomeDir,
          ],
          sandboxed,
        );
        const allowRes = spawnSync(allowSpec.executable, allowSpec.args, {
          encoding: "utf8",
        });
        expect(allowRes.status).toBe(0);
        expect(fs.readFileSync(path.join(rwDir, "ok.txt"), "utf8")).toBe("ok");
        expect(
          fs.readFileSync(path.join(outcomeDir, "outcome.txt"), "utf8"),
        ).toBe("out");

        const breachPath = path.join(recordsRoot, "breach.txt");
        const denyWriteSpec = mac.sandboxedSpec(
          "/bin/sh",
          ["-c", 'printf breach > "$1"', "_", breachPath],
          sandboxed,
        );
        const denyWriteRes = spawnSync(
          denyWriteSpec.executable,
          denyWriteSpec.args,
          { encoding: "utf8" },
        );
        expect(denyWriteRes.status).not.toBe(0);
        expect(fs.existsSync(breachPath)).toBe(false);

        const denyReadSpec = mac.sandboxedSpec("/bin/cat", [seeded], sandboxed);
        const denyReadRes = spawnSync(
          denyReadSpec.executable,
          denyReadSpec.args,
          {
            encoding: "utf8",
          },
        );
        expect(denyReadRes.status).not.toBe(0);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("creates the sandbox state dirs", () => {
    const mac = darwinOs(primitives());
    const base = fs.mkdtempSync(path.join(nodeOs.tmpdir(), "os-darwin-"));
    const dir = path.join(base, "state");
    try {
      expect(mac.ensureSandboxDirs([dir])).toEqual([dir]);
      expect(fs.statSync(dir).isDirectory()).toBe(true);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("passes commands through without a sandbox", () => {
    const mac = darwinOs(primitives());
    expect(mac.sandboxedSpec("echo", ["hi"])).toEqual({
      executable: "echo",
      args: ["hi"],
    });
  });
});
