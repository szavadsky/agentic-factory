import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { runProcess } from "../../src/core/proc.js";
import { runInSandbox } from "../../src/core/sandbox.js";
import type { SandboxCommand } from "../../src/core/os/index.js";
import { AcpxHarness } from "../../src/harness/acpx/harness.js";
import { makeTmp } from "../helpers/tmp.js";
import { createAcpxStub } from "./acpx-stub.js";
import { BWRAP, bwrapBase, recordingWrapper } from "./sandbox-helpers.js";

/** A bwrap wrapper with explicit writable binds. */
function bwrapProfile(writable: readonly string[]): SandboxCommand {
  const base = bwrapBase();
  return {
    binary: base.binary,
    args: [...base.args, ...writable.flatMap((dir) => ["--bind", dir, dir])],
  };
}

/** Runs `fn` with `TMPDIR` pointed at an isolated scratch dir. */
async function withScopedTmp<T>(
  root: string,
  fn: (tmpDir: string) => Promise<T>,
): Promise<T> {
  const prev = {
    TMPDIR: process.env.TMPDIR,
    TMP: process.env.TMP,
    TEMP: process.env.TEMP,
  };
  const tmpDir = path.join(root, "tmp");
  fs.mkdirSync(tmpDir, { recursive: true });
  process.env.TMPDIR = tmpDir;
  process.env.TMP = tmpDir;
  process.env.TEMP = tmpDir;
  try {
    return await fn(tmpDir);
  } finally {
    for (const key of ["TMPDIR", "TMP", "TEMP"] as const) {
      if (prev[key] === undefined) delete process.env[key];
      else process.env[key] = prev[key];
    }
  }
}

/** Writes `inside` under the bound dir and `outside` under an unbound one. */
function writeAcrossBinds(allowed: string, outside: string): string {
  return [
    `printf inside > ${JSON.stringify(path.join(allowed, "inside.txt"))}`,
    `printf outside > ${JSON.stringify(path.join(outside, "outside.txt"))}`,
  ].join("; ");
}

describe("run-wide sandbox wrapper", () => {
  it.skipIf(!BWRAP)(
    "refuses writes outside its binds for every child of the run",
    async () => {
      const allowed = makeTmp("sandbox-allowed-");
      const outside = makeTmp("sandbox-outside-");
      try {
        const result = await runInSandbox(bwrapProfile([allowed]), () =>
          runProcess({
            cmd: writeAcrossBinds(allowed, outside),
            cwd: allowed,
          }),
        );
        expect(fs.readFileSync(path.join(allowed, "inside.txt"), "utf8")).toBe(
          "inside",
        );
        expect(result.code).not.toBe(0);
        expect(fs.existsSync(path.join(outside, "outside.txt"))).toBe(false);
      } finally {
        fs.rmSync(allowed, { recursive: true, force: true });
        fs.rmSync(outside, { recursive: true, force: true });
      }
    },
  );

  it("leaves the same child unwrapped outside a sandbox context", async () => {
    const allowed = makeTmp("sandbox-allowed-");
    const outside = makeTmp("sandbox-outside-");
    try {
      const result = await runProcess({
        cmd: writeAcrossBinds(allowed, outside),
        cwd: allowed,
      });
      expect(result.code).toBe(0);
      expect(fs.existsSync(path.join(outside, "outside.txt"))).toBe(true);
    } finally {
      fs.rmSync(allowed, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("wrapper around harness spawns", () => {
  it.skipIf(!BWRAP)(
    "wraps acpx setup, prompt, usage and probes with the operator's args verbatim",
    async () => {
      const root = makeTmp("sandbox-acpx-");
      try {
        await withScopedTmp(root, async () => {
          const cwd = path.join(root, "cwd");
          const sessionDir = path.join(root, "sessions");
          fs.mkdirSync(cwd, { recursive: true });
          fs.mkdirSync(sessionDir, { recursive: true });
          const agent = "fake-agent";
          const stub = createAcpxStub({
            envFile: path.join(cwd, "acpx-env.json"),
            sessionUsage: { input: 10, output: 5 },
          });
          try {
            const base = bwrapProfile([root, path.dirname(stub.binary)]);
            const log = path.join(root, "wrapper.log");
            const args = [
              ...base.args,
              "--setenv",
              "FACTORY_SANDBOX_MARKER",
              "wrapped",
            ];
            const sandbox: SandboxCommand = {
              binary: recordingWrapper(root, log),
              args,
            };
            const harness = new AcpxHarness({
              id: "fake-agent",
              binary: stub.binary,
              sessionDir,
              retention: "short",
              acpx: {
                agent,
                usage: { command: "/session" },
              },
            });
            const turned = await runInSandbox(sandbox, () =>
              harness.turn({
                model: { id: "fake-host/m1" },
                cwd,
                prompt: "Say [[text:PONG]]",
                outcomePath: path.join(root, "outcome.yaml"),
                timeouts: {
                  responseMs: 0,
                  noProgressMs: 10_000,
                  abortMs: 30_000,
                },
              }),
            );
            expect(turned.stop).toEqual({ kind: "done" });
            expect(
              JSON.parse(
                fs.readFileSync(path.join(cwd, "acpx-env.json"), "utf8"),
              ).FACTORY_SANDBOX_MARKER,
            ).toBe("wrapped");
            await runInSandbox(sandbox, () =>
              harness.probe({ id: "fake-host/m1" }),
            );
            await runInSandbox(sandbox, () =>
              harness.auth({ id: "fake-host/m1" }),
            );
            const lines = fs.readFileSync(log, "utf8").trim().split("\n");
            const prefix = args.join(" ");
            // Every acpx child the stub saw went through the wrapper with the
            // operator's args passed verbatim before `--`.
            expect(lines.length).toBe(stub.invocations().length);
            expect(
              lines.every((line) =>
                line.startsWith(`${prefix} -- ${stub.binary}`),
              ),
            ).toBe(true);
            expect(
              stub.records().some((record) => record.prompt === "/session"),
            ).toBe(true);
            expect(lines.some((line) => line.includes("preflight"))).toBe(true);
          } finally {
            stub.cleanup();
          }
        });
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
