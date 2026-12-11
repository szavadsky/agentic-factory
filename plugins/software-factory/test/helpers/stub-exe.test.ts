import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { runProcess } from "../../src/core/proc.js";
import { writeStubExecutable } from "./stub-exe.js";
import { makeTmp } from "./tmp.js";

const BODY = 'console.log(process.argv.slice(2).join("|"));';

function withBin(bin: string): Record<string, string> {
  return {
    PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
  };
}

/** Spawns through the runner harnesses use, with the stub's bin on PATH. */
function run(command: string[], bin: string, cwd: string) {
  return runProcess({ cmd: command, cwd, env: withBin(bin) });
}

describe("writeStubExecutable", () => {
  it("runs the absolute path a config names, forwarding args, stderr and status", async () => {
    const dir = makeTmp("stub-exe-absolute-");
    const bin = path.join(dir, "with space", "bin");
    const stub = writeStubExecutable(
      bin,
      "crash.js",
      'console.error("err:" + process.argv.slice(2).join(","));\nprocess.exit(3);',
    );

    expect(stub).toBe(
      path.join(bin, process.platform === "win32" ? "crash.exe" : "crash.js"),
    );
    const result = await run([stub, "a b", 'c"d'], bin, dir);
    expect(result.code).toBe(3);
    expect(result.stdout).toBe("");
    expect(result.stderr.trim()).toBe('err:a b,c"d');
  }, 20_000);

  it("runs a bare name found through PATH", async () => {
    const dir = makeTmp("stub-exe-path-");
    const bin = path.join(dir, "with space", "bin");
    writeStubExecutable(bin, "path-tool", BODY);

    const result = await run(["path-tool", "a b", 'c"d'], bin, dir);
    expect(result.code).toBe(0);
    expect(result.stdout.trim()).toBe('a b|c"d');
  }, 20_000);

  it("runs the extensionless node_modules/.bin path a config names", async () => {
    const dir = makeTmp("stub-exe-bin-");
    const bin = path.join(dir, "node_modules", ".bin");
    writeStubExecutable(bin, "tool", BODY);

    const result = await run([path.join(bin, "tool"), "a b", 'c"d'], bin, dir);
    expect(result.code).toBe(0);
    expect(result.stdout.trim()).toBe('a b|c"d');
  }, 20_000);

  it.skipIf(process.platform === "win32")(
    "writes the unchanged shebang script with the executable bit on POSIX",
    () => {
      const dir = makeTmp("stub-exe-posix-");
      const file = writeStubExecutable(dir, "tool.js", BODY);

      expect(file).toBe(path.join(dir, "tool.js"));
      expect(fs.readFileSync(file, "utf8")).toBe(
        `#!/usr/bin/env bun\n${BODY}\n`,
      );
      expect(fs.statSync(file).mode & 0o777).toBe(0o755);
    },
  );
});
